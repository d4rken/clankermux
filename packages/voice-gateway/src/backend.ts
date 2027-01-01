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
	/** Epoch ms by which the attempt has to have an answer; no POST starts after it. */
	deadlineAt: number;
	/** Aborted when the setup is cancelled; every await of the attempt honours it. */
	signal?: AbortSignal;
}

export type CreateCallFailure =
	/** The backend refused the offer itself (400, 422): no other account helps. */
	| {
			ok: false;
			kind: "invalid_offer";
			status: number;
			code: string | null;
			message: string;
	  }
	/** A 429, which the quota sink has classified for the account; try another. */
	| {
			ok: false;
			kind: "quota";
			status: number;
			code: string | null;
			message: string;
	  }
	/** An established refusal of this account: 403, or 401 after the refresh. */
	| {
			ok: false;
			kind: "rejected";
			status: number;
			code: string | null;
			message: string;
	  }
	/**
	 * Network failure, timeout, 5xx, any other 4xx, a local token failure
	 * (`status: null`) or an answer that cannot be used. `orphanCallId` is a
	 * call the backend created anyway, which the caller has to hang up.
	 */
	| {
			ok: false;
			kind: "unavailable";
			status: number | null;
			message: string;
			orphanCallId?: string;
	  }
	/** The signal aborted first. */
	| { ok: false; kind: "cancelled" };

export type CreateCallResult =
	| { ok: true; answerSdp: string; callId: string }
	| CreateCallFailure;

export interface UsageLimitSignal {
	status: string | null;
	resetSeconds: number | null;
}

export type BackendSignal =
	/** The backend session is live. `expiresAt` is epoch ms. */
	| { kind: "started"; expiresAt: number | null; model: string | null }
	/**
	 * `startMs` and `endMs` place the turn on the call's audio timeline, one
	 * clock for both roles, or are null when the backend has none.
	 */
	| {
			kind: "turn.started";
			turnId: string;
			role: VoiceRole;
			text: string;
			startMs: number | null;
			endMs: number | null;
	  }
	| { kind: "turn.delta"; turnId: string; text: string }
	| {
			kind: "turn.done";
			turnId: string;
			role: VoiceRole;
			text: string;
			startMs: number | null;
			endMs: number | null;
	  }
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
			/** `quota` and `preempted` only when the backend names that cause. */
			reason: "client_request" | "expired" | "quota" | "preempted" | "other";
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
	/** Aborting it ends a pending join: token read, handshake, 404 retry wait. */
	signal?: AbortSignal;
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
