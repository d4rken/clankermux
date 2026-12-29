/**
 * The voice gateway in this server: the registry over GPT-Live on the pooled
 * Codex accounts, its REST routes and the controller WebSocket. The router
 * has authenticated the caller and matched the route before anything here
 * runs; this module owns what each route does.
 */
import { Logger } from "@clankermux/logger";
import {
	createVoiceQuotaSink,
	createVoiceTokenSource,
	listVoiceAccountFacts,
	type ProxyContext,
	voiceChatGptFetch,
} from "@clankermux/proxy";
import {
	type Clock,
	type ControllerAttachment,
	type ControllerSocket,
	GATEWAY_BOUNDS,
	GptLiveBackend,
	SerializedVoiceSessionRecorder,
	selectVoiceAccount,
	type VoiceAccountPicker,
	type VoiceFetch,
	VoiceHttpError,
	type VoiceLog,
	type VoiceQuotaSink,
	VoiceRegistry,
	type VoiceSessionStore,
	type VoiceTokenSource,
	type WebrtcAuth,
	WS_CLOSE,
} from "@clankermux/voice-gateway";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { type VoiceRoute, WIRE_MOUNTS } from "./wire-mounts";

/** What `server.upgrade` stores on a controller socket. */
export interface VoiceSocketData {
	sessionId: string;
	apiKeyId: string;
	resumeFromSeq: number | null;
	attachment: ControllerAttachment | null;
	pingTimer: ReturnType<typeof setInterval> | null;
}

/**
 * Who the router authenticated. A device secret is only ever passed for
 * `/webrtc`; the registry checks it against the session.
 */
export type VoiceCaller =
	| { kind: "device_secret"; secret: string }
	| { kind: "api_key"; apiKeyId: string; apiKeyName: string | null };

/** Upgrades the request being routed to a controller socket. */
export type VoiceUpgrade = (data: VoiceSocketData) => boolean;

/** Contract section 6: the gateway pings every controller socket every 15 s. */
export const VOICE_PING_INTERVAL_MS = 15_000;
/** A controller that answered none of four pings is gone. */
const CONTROL_IDLE_TIMEOUT_S = 60;
const CONTROL_MAX_PAYLOAD_BYTES = 1024 * 1024;

const NO_STORE = { "Cache-Control": "no-store" } as const;

export interface VoiceGatewayOptions {
	proxyContext: ProxyContext;
	/** `dbOps.voiceSessions`. */
	store: VoiceSessionStore & {
		closeAbandoned(at: number, reason: string): Promise<number>;
	};
	/** Loopback upstreams in tests; GPT-Live's own otherwise. */
	callsBaseUrl?: string;
	sidebandBaseUrl?: string;
	fetch?: VoiceFetch;
	tokens?: VoiceTokenSource;
	quota?: VoiceQuotaSink;
	clock?: Clock;
	log?: VoiceLog;
	pingIntervalMs?: number;
}

function voiceError(error: VoiceHttpError): Response {
	const headers: Record<string, string> = { ...NO_STORE };
	const retryAfter = error.details.retry_after_s;
	if (typeof retryAfter === "number") headers["Retry-After"] = `${retryAfter}`;
	return Response.json(error.body(), { status: error.status, headers });
}

function invalid(message: string, status = 400): Response {
	return voiceError(new VoiceHttpError(status, "invalid_request", message));
}

function isWebSocketUpgrade(req: Request): boolean {
	return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** `?resume_from_seq=N`: absent is a fresh attach, anything but a whole N >= 0 is refused. */
function parseResumeFromSeq(url: URL): number | null | "invalid" {
	const raw = url.searchParams.get("resume_from_seq");
	if (raw === null) return null;
	return /^\d{1,15}$/.test(raw) ? Number(raw) : "invalid";
}

/**
 * The public base of the voice API, from the request itself. Bun builds
 * `req.url` from the Host header, which the Caddy front passes through
 * unchanged, so `control_url` and `webrtc_url` name the host the client
 * dialled.
 */
function voiceBaseUrl(req: Request): string {
	return `${new URL(req.url).origin}${WIRE_MOUNTS.voice}/v1`;
}

/**
 * Bun's `send` returns 0 for a frame it dropped (-1 is only backpressure,
 * and the frame is queued). A dropped frame would leave a gap in `seq`, so
 * the socket closes 1011 and sends nothing more; the client resumes with
 * `resume_from_seq` and the frame is replayed from the buffer.
 */
export function controllerSocket(
	ws: Pick<ServerWebSocket<VoiceSocketData>, "send" | "close">,
): ControllerSocket {
	let dropped = false;
	return {
		send: (text) => {
			if (dropped) return;
			if (ws.send(text) === 0) {
				dropped = true;
				ws.close(WS_CLOSE.gatewayError, "send dropped");
			}
		},
		close: (code, reason) => ws.close(code, reason),
	};
}

type OfferBody =
	| { ok: true; sdp: string }
	| { ok: false; error: VoiceHttpError };

function offerTooLarge(): OfferBody {
	return {
		ok: false,
		error: new VoiceHttpError(
			413,
			"payload_too_large",
			`the SDP offer exceeds ${GATEWAY_BOUNDS.offerMaxBytes} bytes`,
		),
	};
}

/** The offer body, counted as it streams in; reading stops at the cap. */
export async function readOfferBody(req: Request): Promise<OfferBody> {
	const max = GATEWAY_BOUNDS.offerMaxBytes;
	const declared = Number(req.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > max) return offerTooLarge();
	const reader = req.body?.getReader();
	if (!reader) return { ok: true, sdp: "" };
	const decoder = new TextDecoder();
	let sdp = "";
	let bytes = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			bytes += next.value.byteLength;
			if (bytes > max) {
				void reader.cancel().catch(() => {});
				return offerTooLarge();
			}
			sdp += decoder.decode(next.value, { stream: true });
		}
	} catch {
		return {
			ok: false,
			error: new VoiceHttpError(
				400,
				"invalid_request",
				"the SDP offer could not be read",
			),
		};
	}
	return { ok: true, sdp: sdp + decoder.decode() };
}

export class VoiceGateway {
	readonly registry: VoiceRegistry;
	readonly recorder: SerializedVoiceSessionRecorder;
	readonly websocket: WebSocketHandler<VoiceSocketData>;
	private readonly log: VoiceLog;
	private readonly textDecoder = new TextDecoder();

	/** Closes the rows a previous process left open, then builds the gateway. */
	static async start(options: VoiceGatewayOptions): Promise<VoiceGateway> {
		const log = options.log ?? new Logger("VoiceGateway");
		const abandoned = await options.store.closeAbandoned(
			Date.now(),
			"gateway_shutdown",
		);
		if (abandoned > 0)
			log.info(`Closed ${abandoned} voice session row(s) left open`);
		return new VoiceGateway(options, log);
	}

	private constructor(options: VoiceGatewayOptions, log: VoiceLog) {
		const ctx = options.proxyContext;
		this.log = log;
		const tokens: VoiceTokenSource =
			options.tokens ?? createVoiceTokenSource(ctx);
		const quota: VoiceQuotaSink = options.quota ?? createVoiceQuotaSink(ctx);
		const picker: VoiceAccountPicker = {
			pick: async ({ apiKeyId, exclude, preferAccountId }) =>
				selectVoiceAccount(await listVoiceAccountFacts(ctx, apiKeyId), {
					exclude,
					preferAccountId,
				}),
		};
		this.recorder = new SerializedVoiceSessionRecorder(options.store, log);
		this.registry = new VoiceRegistry({
			backend: new GptLiveBackend({
				tokens,
				quota,
				fetch: options.fetch ?? voiceChatGptFetch,
				callsBaseUrl: options.callsBaseUrl,
				sidebandBaseUrl: options.sidebandBaseUrl,
				clock: options.clock,
				log,
			}),
			picker,
			recorder: this.recorder,
			clock: options.clock,
			log,
		});
		const pingIntervalMs = options.pingIntervalMs ?? VOICE_PING_INTERVAL_MS;
		this.websocket = {
			perMessageDeflate: false,
			idleTimeout: CONTROL_IDLE_TIMEOUT_S,
			maxPayloadLength: CONTROL_MAX_PAYLOAD_BYTES,
			open: (ws) => {
				const { sessionId, apiKeyId, resumeFromSeq } = ws.data;
				ws.data.attachment = this.registry.attachController(
					sessionId,
					apiKeyId,
					controllerSocket(ws),
					resumeFromSeq,
				);
				if (ws.data.attachment) {
					ws.data.pingTimer = setInterval(() => ws.ping(), pingIntervalMs);
				}
			},
			message: (ws, message) => {
				ws.data.attachment?.message(
					typeof message === "string"
						? message
						: this.textDecoder.decode(message),
				);
			},
			close: (ws) => {
				if (ws.data.pingTimer) clearInterval(ws.data.pingTimer);
				ws.data.pingTimer = null;
				const attachment = ws.data.attachment;
				ws.data.attachment = null;
				attachment?.closed();
			},
		};
	}

	/**
	 * One voice request. Returns undefined only when the control route
	 * upgraded the connection, which needs `upgrade`.
	 */
	async handle(
		req: Request,
		url: URL,
		route: VoiceRoute,
		caller: VoiceCaller,
		upgrade?: VoiceUpgrade,
	): Promise<Response | undefined> {
		if (route.kind === "webrtc") {
			const auth: WebrtcAuth =
				caller.kind === "device_secret"
					? { kind: "device_secret", secret: caller.secret }
					: { kind: "api_key", apiKeyId: caller.apiKeyId };
			// The body is read only for a caller allowed to post it.
			const allowed = this.registry.authorizeOffer(route.sessionId, auth);
			if (!allowed.ok) return voiceError(allowed.error);
			const body = await readOfferBody(req);
			if (!body.ok) return voiceError(body.error);
			const result = await this.registry.offer(route.sessionId, auth, body.sdp);
			if (!result.ok) return voiceError(result.error);
			return new Response(result.value.sdp, {
				status: 201,
				headers: { "Content-Type": "application/sdp", ...NO_STORE },
			});
		}
		if (caller.kind !== "api_key") {
			return voiceError(
				new VoiceHttpError(
					401,
					"authentication_error",
					"this route needs a client key",
				),
			);
		}
		const { apiKeyId } = caller;
		switch (route.kind) {
			case "create": {
				let body: unknown;
				try {
					body = await req.json();
				} catch {
					return invalid("the body must be a JSON object");
				}
				const result = await this.registry.createSession({
					apiKeyId,
					apiKeyName: caller.apiKeyName,
					body,
					baseUrl: voiceBaseUrl(req),
				});
				if (!result.ok) return voiceError(result.error);
				return Response.json(result.value, { status: 201, headers: NO_STORE });
			}
			case "snapshot": {
				const result = this.registry.getSnapshot(route.sessionId, apiKeyId);
				if (!result.ok) return voiceError(result.error);
				return Response.json(result.value, { headers: NO_STORE });
			}
			case "close": {
				const result = await this.registry.closeSession(
					route.sessionId,
					apiKeyId,
				);
				if (!result.ok) return voiceError(result.error);
				return Response.json(result.value, { headers: NO_STORE });
			}
			case "control": {
				if (!isWebSocketUpgrade(req) || !upgrade) {
					const response = invalid(
						"the control channel is a WebSocket; send an upgrade request",
						426,
					);
					response.headers.set("Upgrade", "websocket");
					return response;
				}
				const resumeFromSeq = parseResumeFromSeq(url);
				if (resumeFromSeq === "invalid") {
					return invalid("resume_from_seq must be a whole number");
				}
				const upgraded = upgrade({
					sessionId: route.sessionId,
					apiKeyId,
					resumeFromSeq,
					attachment: null,
					pingTimer: null,
				});
				return upgraded ? undefined : invalid("the WebSocket upgrade failed");
			}
		}
	}

	/**
	 * Process stop: every session sends `session.closed` and closes its
	 * controller and upstream sockets, then the rows are written.
	 */
	async shutdown(): Promise<number> {
		const closed = await this.registry.closeAll("gateway_shutdown");
		await this.recorder.flush();
		if (closed > 0) this.log.info(`Closed ${closed} voice session(s)`);
		return closed;
	}
}
