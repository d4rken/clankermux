/**
 * GPT-Live on a ChatGPT subscription: the call-create POST and the control
 * WebSocket (`/v1/live/<call_id>`). The access token is read again before
 * every connect and never cached; a 401 gets one refresh, and a retry only
 * when the token changed.
 */
import { Logger } from "@clankermux/logger";
import { codexRealtimeHeaders } from "@clankermux/providers/codex";
import { ABORTED, sleep, untilAborted } from "../../abort";
import type {
	AttachInput,
	AttachResult,
	BackendHandlers,
	CreateCallInput,
	CreateCallResult,
	VoiceBackend,
	VoiceUpstream,
} from "../../backend";
import { type Clock, systemClock } from "../../clock";
import type {
	VoiceCallCreateObserver,
	VoiceCallCreateResponse,
	VoiceLog,
	VoiceQuotaSink,
	VoiceTokenSource,
} from "../../deps";
import {
	GPT_LIVE_BACKEND,
	GPT_LIVE_CAPABILITIES,
	GPT_LIVE_LIMITS,
	type SpeakMode,
} from "../../protocol";
import { redactForLog } from "../../redact";
import {
	delegationContextAppendEvents,
	inputAudioEvent,
	SESSION_CLOSE_EVENT,
	sessionContextAppendEvents,
	translateGptLiveEvent,
} from "./translate";
import {
	callCreateBody,
	callCreateUrl,
	callIdFromLocation,
	errorEvidence,
	GPT_LIVE_CALLS_BASE_URL,
	GPT_LIVE_SIDEBAND_BASE_URL,
	SIDEBAND_404_RETRY_DELAYS_MS,
	sidebandUrl,
	upstreamFailure,
} from "./wire";

/** The fetch the backend uses; the server passes one that keeps ChatGPT's Cloudflare cookies. */
export type VoiceFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GptLiveBackendOptions {
	tokens: VoiceTokenSource;
	quota?: VoiceQuotaSink;
	fetch?: VoiceFetch;
	/** `https://chatgpt.com/backend-api/codex` unless a test points it at loopback. */
	callsBaseUrl?: string;
	/** `wss://api.openai.com/v1/live` unless a test points it at loopback. */
	sidebandBaseUrl?: string;
	clock?: Clock;
	log?: VoiceLog;
	/** How long a control-socket handshake may take. */
	joinTimeoutMs?: number;
}

const DEFAULT_JOIN_TIMEOUT_MS = 15_000;

/** Audio mirror frames: skipped before JSON parsing, never forwarded. */
const AUDIO_FRAME =
	/^\{"type":"session\.(?:input_audio\.append|output_audio\.delta)"/;

const CANCELLED = { ok: false, kind: "cancelled" } as const;

type Handshake =
	| { ok: true; socket: WebSocket }
	| { ok: false; status: number | null; message: string };

type BunWebSocketConstructor = new (
	url: string,
	options: Bun.WebSocketOptions,
) => WebSocket;

function settled<T>(
	promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
}

function isSdp(text: string): boolean {
	return text.trim().startsWith("v=");
}

export class GptLiveBackend implements VoiceBackend {
	readonly name = GPT_LIVE_BACKEND;
	readonly capabilities = GPT_LIVE_CAPABILITIES;
	readonly limits = GPT_LIVE_LIMITS;
	private readonly tokens: VoiceTokenSource;
	private readonly quota: VoiceQuotaSink | undefined;
	private readonly fetchImpl: VoiceFetch;
	private readonly callsBaseUrl: string;
	private readonly sidebandBaseUrl: string;
	private readonly clock: Clock;
	private readonly log: VoiceLog;
	private readonly joinTimeoutMs: number;

	constructor(options: GptLiveBackendOptions) {
		this.tokens = options.tokens;
		this.quota = options.quota;
		this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
		this.callsBaseUrl = options.callsBaseUrl ?? GPT_LIVE_CALLS_BASE_URL;
		this.sidebandBaseUrl =
			options.sidebandBaseUrl ?? GPT_LIVE_SIDEBAND_BASE_URL;
		this.clock = options.clock ?? systemClock;
		this.log = options.log ?? new Logger("VoiceGptLive");
		this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
	}

	/**
	 * 2xx with an SDP answer and a call id is a call. 400/422 refuse the
	 * offer, 429 is quota, 403 and a 401 that a refresh did not cure refuse
	 * the account; everything else, a local token failure included, is
	 * `unavailable`.
	 */
	async createCall(input: CreateCallInput): Promise<CreateCallResult> {
		const { signal } = input;
		const read = await untilAborted(
			settled(this.tokens.getAccessToken(input.accountId)),
			signal,
		);
		if (read === ABORTED) return CANCELLED;
		if (!read.ok) {
			return {
				ok: false,
				kind: "unavailable",
				status: null,
				message: `no usable access token: ${redactForLog(read.error)}`,
			};
		}
		let token = read.value;
		const body = JSON.stringify(callCreateBody(input.sdp, input.config));
		for (let attempt = 0; ; attempt++) {
			if (signal?.aborted) return CANCELLED;
			const remainingMs = input.deadlineAt - this.clock.now();
			if (remainingMs <= 0) {
				return {
					ok: false,
					kind: "unavailable",
					status: null,
					message: "the setup deadline passed",
				};
			}
			const observe = this.beginObservation(input.accountId);
			const timeout = AbortSignal.timeout(remainingMs);
			let response: Response;
			try {
				response = await this.fetchImpl(callCreateUrl(this.callsBaseUrl), {
					method: "POST",
					headers: codexRealtimeHeaders({
						...input.ids,
						accessToken: token,
						leg: "call-create",
					}),
					body,
					redirect: "manual",
					signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
				});
			} catch (error) {
				if (signal?.aborted) return CANCELLED;
				return {
					ok: false,
					kind: "unavailable",
					status: null,
					message: redactForLog(error),
				};
			}
			const { status } = response;
			const success = status >= 200 && status < 300;
			// Read before the body: a call exists once there is a Location.
			const callId = success
				? callIdFromLocation(response.headers.get("location"))
				: null;
			const text = await settled(response.text());
			const replyText = text.ok ? text.value : "";
			const failure = upstreamFailure(replyText);
			this.observe(observe, {
				status,
				headers: response.headers,
				error: success
					? null
					: errorEvidence(replyText, response.headers.get("content-type")),
			});
			if (status === 401 && attempt === 0) {
				const fresh = await untilAborted(
					this.tokens.refreshAfter401(input.accountId, token).catch(() => null),
					signal,
				);
				if (fresh === ABORTED) return CANCELLED;
				if (fresh && fresh !== token) {
					token = fresh;
					continue;
				}
			}
			if (success) {
				if (!callId) {
					return {
						ok: false,
						kind: "unavailable",
						status,
						message: "the answer carried no call id in Location",
					};
				}
				if (!text.ok || !isSdp(text.value)) {
					return {
						ok: false,
						kind: "unavailable",
						status,
						message: text.ok
							? "the answer is not an SDP answer"
							: "the answer body could not be read",
						orphanCallId: callId,
					};
				}
				return { ok: true, answerSdp: text.value, callId };
			}
			const { code, message } = failure;
			if (status === 401 || status === 403) {
				return { ok: false, kind: "rejected", status, code, message };
			}
			if (status === 400 || status === 422) {
				return { ok: false, kind: "invalid_offer", status, code, message };
			}
			if (status === 429) {
				return { ok: false, kind: "quota", status, code, message };
			}
			return {
				ok: false,
				kind: "unavailable",
				status,
				message: `HTTP ${status}: ${message}`,
			};
		}
	}

	async attach(
		input: AttachInput,
		handlers: BackendHandlers,
	): Promise<AttachResult> {
		const { signal } = input;
		const cancelled = { ok: false as const, message: "join cancelled" };
		const read = await untilAborted(
			settled(this.tokens.getAccessToken(input.accountId)),
			signal,
		);
		if (read === ABORTED) return cancelled;
		if (!read.ok) {
			return {
				ok: false,
				message: `no usable access token: ${redactForLog(read.error)}`,
			};
		}
		let token = read.value;
		const url = sidebandUrl(this.sidebandBaseUrl, input.callId);
		let refreshed = false;
		let notFound = 0;
		for (;;) {
			if (signal?.aborted) return cancelled;
			const headers = codexRealtimeHeaders({
				...input.ids,
				accessToken: token,
				leg: "sideband",
				callId: input.callId,
			});
			const handshake = await this.open(url, headers, signal);
			if (handshake.ok) {
				return {
					ok: true,
					upstream: new GptLiveUpstream(handshake.socket, handlers, this.log),
				};
			}
			if (signal?.aborted) return cancelled;
			if (handshake.status === 401 && !refreshed) {
				refreshed = true;
				const fresh = await untilAborted(
					this.tokens.refreshAfter401(input.accountId, token).catch(() => null),
					signal,
				);
				if (fresh === ABORTED) return cancelled;
				if (fresh && fresh !== token) {
					token = fresh;
					continue;
				}
			}
			const delay = SIDEBAND_404_RETRY_DELAYS_MS[notFound];
			if (handshake.status === 404 && delay !== undefined) {
				notFound++;
				if (!(await sleep(this.clock, delay, signal))) return cancelled;
				continue;
			}
			return { ok: false, message: handshake.message };
		}
	}

	private beginObservation(accountId: string): VoiceCallCreateObserver | null {
		try {
			return this.quota?.beginCallCreate(accountId) ?? null;
		} catch (error) {
			this.log.warn("voice quota observation failed", redactForLog(error));
			return null;
		}
	}

	private observe(
		observer: VoiceCallCreateObserver | null,
		response: VoiceCallCreateResponse,
	): void {
		try {
			observer?.(response);
		} catch (error) {
			this.log.warn("voice quota observation failed", redactForLog(error));
		}
	}

	private open(
		url: string,
		headers: Headers,
		signal: AbortSignal | undefined,
	): Promise<Handshake> {
		return new Promise((resolve) => {
			let done = false;
			let errorText = "";
			const Socket = WebSocket as unknown as BunWebSocketConstructor;
			const socket = new Socket(url, {
				headers: Object.fromEntries(headers),
				perMessageDeflate: false,
			});
			const abandon = (message: string) => {
				try {
					socket.close();
				} catch {}
				settle({ ok: false, status: null, message });
			};
			const onAbort = () => abandon("join cancelled");
			const timer = this.clock.setTimeout(
				() => abandon("control socket handshake timed out"),
				this.joinTimeoutMs,
			);
			const settle = (result: Handshake) => {
				if (done) return;
				done = true;
				this.clock.clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(result);
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			socket.addEventListener("open", () => settle({ ok: true, socket }));
			socket.addEventListener("error", (event) => {
				errorText = String((event as ErrorEvent).message ?? "websocket error");
			});
			socket.addEventListener("close", (event) => {
				// Bun reports a refused upgrade as "Expected 101 status code: 404".
				const status = /Expected 101 status code: (\d{3})/.exec(errorText);
				settle({
					ok: false,
					status: status ? Number(status[1]) : null,
					message: `${errorText || "closed before open"} (close ${event.code})`,
				});
			});
			if (signal?.aborted) onAbort();
		});
	}
}

class GptLiveUpstream implements VoiceUpstream {
	constructor(
		private readonly socket: WebSocket,
		handlers: BackendHandlers,
		private readonly log: VoiceLog,
	) {
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string" || AUDIO_FRAME.test(event.data))
				return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(event.data);
			} catch {
				this.log.debug("voice upstream sent a non-JSON frame");
				return;
			}
			const signal = translateGptLiveEvent(parsed);
			if (signal) handlers.onSignal(signal);
		});
		socket.addEventListener("close", (event) =>
			handlers.onDisconnect({ code: event.code, reason: event.reason }),
		);
	}

	appendSessionContext(text: string, mode: SpeakMode): void {
		for (const event of sessionContextAppendEvents(text, mode))
			this.send(event);
	}

	appendDelegationContext(
		backendDelegationId: string,
		text: string,
		mode: SpeakMode,
	): void {
		for (const event of delegationContextAppendEvents(
			backendDelegationId,
			text,
			mode,
		)) {
			this.send(event);
		}
	}

	setInputMuted(muted: boolean): void {
		this.send(inputAudioEvent(muted));
	}

	requestClose(): void {
		this.send(SESSION_CLOSE_EVENT);
	}

	disconnect(): void {
		try {
			this.socket.close(1000, "session closed");
		} catch {}
	}

	private send(event: object): void {
		if (this.socket.readyState !== WebSocket.OPEN) return;
		this.socket.send(JSON.stringify(event));
	}
}
