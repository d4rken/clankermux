/**
 * GPT-Live on a ChatGPT subscription: the call-create POST and the control
 * WebSocket (`/v1/live/<call_id>`). The access token is read again before
 * every connect and never cached; a 401 gets one refresh, and a retry only
 * when the token changed.
 */
import { Logger } from "@clankermux/logger";
import { codexRealtimeHeaders } from "@clankermux/providers/codex";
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
/** The floor of a call-create attempt's timeout, however little setup time is left. */
const MIN_CREATE_TIMEOUT_MS = 1_000;

/** Audio mirror frames: skipped before JSON parsing, never forwarded. */
const AUDIO_FRAME =
	/^\{"type":"session\.(?:input_audio\.append|output_audio\.delta)"/;

type Handshake =
	| { ok: true; socket: WebSocket }
	| { ok: false; status: number | null; message: string };

type BunWebSocketConstructor = new (
	url: string,
	options: Bun.WebSocketOptions,
) => WebSocket;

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

	async createCall(input: CreateCallInput): Promise<CreateCallResult> {
		let token: string;
		try {
			token = await this.tokens.getAccessToken(input.accountId);
		} catch (error) {
			return {
				ok: false,
				kind: "rejected",
				status: 401,
				code: "no_access_token",
				message: `no usable access token: ${String(error)}`,
			};
		}
		const body = JSON.stringify(callCreateBody(input.sdp, input.config));
		for (let attempt = 0; ; attempt++) {
			const observe = this.beginObservation(input.accountId);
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
					signal: AbortSignal.timeout(
						Math.max(
							MIN_CREATE_TIMEOUT_MS,
							input.deadlineAt - this.clock.now(),
						),
					),
				});
			} catch (error) {
				return {
					ok: false,
					kind: "unavailable",
					status: null,
					message: String(error),
				};
			}
			this.observe(observe, response);
			const text = await response.text().catch(() => "");
			if (response.status === 401 && attempt === 0) {
				const fresh = await this.tokens
					.refreshAfter401(input.accountId, token)
					.catch(() => null);
				if (fresh && fresh !== token) {
					token = fresh;
					continue;
				}
			}
			if (response.status >= 200 && response.status < 300) {
				const callId = callIdFromLocation(response.headers.get("location"));
				if (!callId) {
					return {
						ok: false,
						kind: "unavailable",
						status: response.status,
						message: "the answer carried no call id in Location",
					};
				}
				return { ok: true, answerSdp: text, callId };
			}
			const failure = upstreamFailure(text);
			if (response.status >= 400 && response.status < 500) {
				return {
					ok: false,
					kind: "rejected",
					status: response.status,
					...failure,
				};
			}
			return {
				ok: false,
				kind: "unavailable",
				status: response.status,
				message: `HTTP ${response.status}: ${failure.message}`,
			};
		}
	}

	async attach(
		input: AttachInput,
		handlers: BackendHandlers,
	): Promise<AttachResult> {
		let token: string;
		try {
			token = await this.tokens.getAccessToken(input.accountId);
		} catch (error) {
			return { ok: false, message: `no usable access token: ${String(error)}` };
		}
		const url = sidebandUrl(this.sidebandBaseUrl, input.callId);
		let refreshed = false;
		let notFound = 0;
		for (;;) {
			const headers = codexRealtimeHeaders({
				...input.ids,
				accessToken: token,
				leg: "sideband",
				callId: input.callId,
			});
			const handshake = await this.open(url, headers);
			if (handshake.ok) {
				return {
					ok: true,
					upstream: new GptLiveUpstream(handshake.socket, handlers, this.log),
				};
			}
			if (handshake.status === 401 && !refreshed) {
				refreshed = true;
				const fresh = await this.tokens
					.refreshAfter401(input.accountId, token)
					.catch(() => null);
				if (fresh && fresh !== token) {
					token = fresh;
					continue;
				}
			}
			const delay = SIDEBAND_404_RETRY_DELAYS_MS[notFound];
			if (handshake.status === 404 && delay !== undefined) {
				notFound++;
				await new Promise<void>((resolve) =>
					this.clock.setTimeout(resolve, delay),
				);
				continue;
			}
			return { ok: false, message: handshake.message };
		}
	}

	private beginObservation(accountId: string): VoiceCallCreateObserver | null {
		try {
			return this.quota?.beginCallCreate(accountId) ?? null;
		} catch (error) {
			this.log.warn("voice quota observation failed", error);
			return null;
		}
	}

	private observe(
		observer: VoiceCallCreateObserver | null,
		response: Response,
	): void {
		try {
			observer?.(response.status, response.headers);
		} catch (error) {
			this.log.warn("voice quota observation failed", error);
		}
	}

	private open(url: string, headers: Headers): Promise<Handshake> {
		return new Promise((resolve) => {
			let settled = false;
			let errorText = "";
			const settle = (result: Handshake) => {
				if (settled) return;
				settled = true;
				this.clock.clearTimeout(timer);
				resolve(result);
			};
			const Socket = WebSocket as unknown as BunWebSocketConstructor;
			const socket = new Socket(url, {
				headers: Object.fromEntries(headers),
				perMessageDeflate: false,
			});
			const timer = this.clock.setTimeout(() => {
				try {
					socket.close();
				} catch {}
				settle({
					ok: false,
					status: null,
					message: "control socket handshake timed out",
				});
			}, this.joinTimeoutMs);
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
