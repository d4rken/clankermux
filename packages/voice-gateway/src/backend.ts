/**
 * The seam between a session and the voice provider behind it. A session sees
 * only these neutral signals and calls, so a backend can be swapped without
 * touching the control channel or the delegation lifecycle.
 */
import type {
	SpeakMode,
	VoiceCapabilities,
	VoiceLimits,
	VoiceRole,
	VoiceSessionConfig,
} from "./protocol";

/** Per-conversation ids a backend sends upstream; fixed for the session. */
export interface BackendCallIds {
	threadId: string;
	voiceSessionId: string;
}

export interface CreateCallInput {
	accountId: string;
	sdp: string;
	config: VoiceSessionConfig;
	ids: BackendCallIds;
	/** Epoch ms by which the attempt has to have an answer. */
	deadlineAt: number;
}

export type CreateCallResult =
	| { ok: true; answerSdp: string; callId: string }
	/** The backend refused this account (any 4xx after the 401 retry). */
	| {
			ok: false;
			kind: "rejected";
			status: number;
			code: string | null;
			message: string;
	  }
	/** Network failure, timeout or 5xx: another account may still work. */
	| { ok: false; kind: "unavailable"; status: number | null; message: string };

export interface UsageLimitSignal {
	status: string | null;
	resetSeconds: number | null;
}

export type BackendSignal =
	/** The backend session is live. `expiresAt` is epoch ms. */
	| { kind: "started"; expiresAt: number | null; model: string | null }
	| { kind: "turn.started"; turnId: string; role: VoiceRole; text: string }
	| { kind: "turn.delta"; turnId: string; text: string }
	| { kind: "turn.done"; turnId: string; role: VoiceRole; text: string }
	/** Transcript traffic that carries no turn structure; counts as activity only. */
	| { kind: "transcript.activity" }
	| {
			kind: "delegation";
			backendId: string;
			task: string | null;
			turnId: string | null;
	  }
	| {
			kind: "usage";
			totalSeconds: number;
			usageLimit: UsageLimitSignal | null;
	  }
	| { kind: "input.muted"; muted: boolean }
	| {
			kind: "closed";
			reason: "client_request" | "expired" | "other";
			rawReason: string | null;
			totalSeconds: number | null;
	  }
	| { kind: "error"; code: string | null; message: string };

export interface BackendHandlers {
	onSignal(signal: BackendSignal): void;
	/** The upstream connection is gone, whether or not `closed` was signalled first. */
	onDisconnect(info: { code: number; reason: string }): void;
}

/** A live upstream control connection. Every method is fire-and-forget. */
export interface VoiceUpstream {
	appendSessionContext(text: string, mode: SpeakMode): void;
	appendDelegationContext(
		backendDelegationId: string,
		text: string,
		mode: SpeakMode,
	): void;
	setInputMuted(muted: boolean): void;
	/** Ask the backend to end the call; it answers with a `closed` signal. */
	requestClose(): void;
	/** Drop the connection without waiting. */
	disconnect(): void;
}

export type AttachResult =
	| { ok: true; upstream: VoiceUpstream }
	| { ok: false; message: string };

export interface AttachInput {
	accountId: string;
	callId: string;
	ids: BackendCallIds;
}

export interface VoiceBackend {
	/** The opaque label clients see as `backend`. */
	readonly name: string;
	readonly capabilities: Readonly<VoiceCapabilities>;
	/** Defaults and caps; a session's effective limits never exceed these. */
	readonly limits: Readonly<VoiceLimits>;
	createCall(input: CreateCallInput): Promise<CreateCallResult>;
	attach(input: AttachInput, handlers: BackendHandlers): Promise<AttachResult>;
}
