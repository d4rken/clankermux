/**
 * The client contract of `/wire/voice/v1`: wire types, error codes, close
 * reasons and the GPT-Live capability and limit values. Contract v0.5 is
 * normative; field names here are the wire names.
 */

export const PROTOCOL_MAJOR = 1;

export type VoiceRole = "user" | "assistant";
export type SpeakMode = "speak" | "silent";
export type ProactiveSpeech = "none" | "best_effort" | "exact";

export interface VoiceCapabilities {
	full_duplex: boolean;
	barge_in: boolean;
	speech_events: boolean;
	heard_tracking: boolean;
	delegation: boolean;
	delegation_task_text: boolean;
	ack_filler: boolean;
	max_open_delegations: number;
	proactive_speech: ProactiveSpeech;
	verbatim_speech: boolean;
	input_mute: boolean;
	response_cancel: boolean;
	mutable_instructions: boolean;
	transparent_rollover: boolean;
	voices: string[];
}

export type VoiceCapabilityName = Exclude<keyof VoiceCapabilities, "voices">;

export interface VoiceLimits {
	max_duration_s: number;
	idle_timeout_s: number;
	setup_timeout_s: number;
	controller_grace_s: number;
	initial_items_max_chars: number;
	replay_window_s: number;
	delegation_max_deadline_ms: number;
	delegation_result_max_chars: number;
	context_append_max_chars: number;
}

export interface VoiceDataPolicy {
	training: "off";
	basis: "voice_pool_opt_in";
}

export const DATA_POLICY: Readonly<VoiceDataPolicy> = Object.freeze({
	training: "off",
	basis: "voice_pool_opt_in",
});

/** Gateway-wide bounds that hold whatever the backend. */
export const GATEWAY_BOUNDS = Object.freeze({
	/** The largest `max_duration_s` a request may ask for (3 h). */
	maxRequestedDurationS: 10_800,
	controllerGraceMaxS: 120,
	controllerGraceDefaultS: 30,
	delegationDefaultDeadlineMs: 10_000,
	delegationMaxDeadlineDefaultMs: 30_000,
	delegationDeadlineCeilingMs: 120_000,
	/** `session.expiring` lead time before the hard end. */
	expiringLeadS: 60,
	/** How long a delegation waits for its user turn's final transcript. */
	transcriptWaitMs: 1_500,
	/**
	 * How long an assistant `turn.done` waits for the next turn to start, to
	 * tell whether the user interrupted it.
	 */
	bargeInWaitMs: 300,
	/** Delegation context: segments of both roles since the previous one. */
	contextMaxSegments: 8,
	contextMaxChars: 2_000,
	usageMinIntervalMs: 15_000,
	deviceSecretTtlMs: 60_000,
	/** How long a close waits for the backend's final usage figure. */
	finalUsageWaitMs: 5_000,
	instructionsMaxChars: 32_000,
	initialItemsMaxCount: 128,
	metadataMaxBytes: 4_096,
	/** The largest SDP offer `/webrtc` reads. */
	offerMaxBytes: 65_536,
	/** Distinct `client_event_id`s one session remembers; past it new ids are refused. */
	commandBudget: 10_000,
});

export const GPT_LIVE_BACKEND = "gpt-live";

/** Contract section 10, GPT-Live on a ChatGPT subscription. */
export const GPT_LIVE_CAPABILITIES: Readonly<VoiceCapabilities> = Object.freeze(
	{
		full_duplex: true,
		barge_in: true,
		speech_events: false,
		heard_tracking: false,
		delegation: true,
		delegation_task_text: true,
		ack_filler: true,
		max_open_delegations: 2,
		proactive_speech: "best_effort",
		verbatim_speech: false,
		input_mute: true,
		response_cancel: false,
		mutable_instructions: false,
		transparent_rollover: false,
		voices: [],
	},
);

export const GPT_LIVE_LIMITS: Readonly<VoiceLimits> = Object.freeze({
	max_duration_s: 7_200,
	idle_timeout_s: 0,
	setup_timeout_s: 30,
	controller_grace_s: 30,
	initial_items_max_chars: 8_000,
	replay_window_s: 120,
	delegation_max_deadline_ms: 30_000,
	delegation_result_max_chars: 1_600,
	context_append_max_chars: 1_600,
});

/** True when the capability is usable: a true flag, a positive count, any speech but `none`. */
export function capabilityPresent(
	capabilities: VoiceCapabilities,
	name: string,
): boolean {
	if (name === "voices" || !Object.hasOwn(capabilities, name)) return false;
	const value = capabilities[name as VoiceCapabilityName];
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value > 0;
	return value !== "none";
}

export type VoiceCloseReason =
	| "controller_closed"
	| "device_disconnected"
	| "idle_timeout"
	| "max_duration"
	| "backend_expired"
	| "account_preempted"
	| "quota_exhausted"
	| "backend_error"
	| "controller_lost"
	| "setup_timeout"
	| "gateway_shutdown";

/** WebSocket close codes on the control channel. */
export const WS_CLOSE = Object.freeze({
	normal: 1000,
	gatewayError: 1011,
	superseded: 4001,
	forbidden: 4003,
	unknownSession: 4004,
	resumeGap: 4010,
});

/** `error.type` of an HTTP error body, by contract code. */
export type VoiceHttpErrorType =
	| "invalid_request"
	| "unsupported_protocol"
	| "initial_items_too_large"
	| "authentication_error"
	| "session_scope_mismatch"
	| "not_found"
	| "capability_unavailable"
	| "already_connected"
	| "session_closed"
	| "payload_too_large"
	| "no_capacity"
	| "backend_rejected"
	| "backend_unavailable"
	| "account_unavailable";

/** `error.code` of an ack, a warning or an error event. */
export type VoiceCommandErrorCode =
	| "invalid_request"
	| "unknown_command"
	| "capability_unavailable"
	| "not_connected"
	| "session_closed"
	| "unknown_delegation"
	| "delegation_closed"
	| "result_too_large"
	| "context_too_large"
	| "command_budget_exhausted";

export type VoiceWarningCode =
	| "option_ignored"
	| "max_duration_clamped"
	| "controller_grace_clamped"
	| "delegation_deadline_clamped"
	| "initial_items_folded"
	| "usage_limit";

/**
 * A REST failure. The body is `{type: "error", error: {type, code?, message,
 * ...details}}`: `type` is the contract code (`no_capacity`, ...), `code` an
 * optional sub-code (`no_voice_accounts`).
 */
export class VoiceHttpError extends Error {
	constructor(
		readonly status: number,
		readonly type: VoiceHttpErrorType,
		message: string,
		readonly details: Record<string, unknown> = {},
		readonly code?: string,
	) {
		super(message);
		this.name = "VoiceHttpError";
	}

	body(): VoiceErrorBody {
		return {
			type: "error",
			error: {
				type: this.type,
				...(this.code ? { code: this.code } : {}),
				message: this.message,
				...this.details,
			},
		};
	}
}

export interface VoiceErrorBody {
	type: "error";
	error: {
		type: VoiceHttpErrorType;
		code?: string;
		message: string;
		[detail: string]: unknown;
	};
}

export interface VoiceWarning {
	code: VoiceWarningCode;
	message: string;
	field?: string;
	[detail: string]: unknown;
}

export interface InitialItem {
	role: VoiceRole;
	text: string;
}

/** The validated, effective configuration of one session. */
export interface VoiceSessionConfig {
	instructions: string;
	initialItems: InitialItem[];
	voice: string | null;
	delegation: {
		ackFiller: boolean | null;
		defaultDeadlineMs: number;
		maxDeadlineMs: number;
	};
	metadata: Record<string, unknown> | null;
	clientRef: string | null;
}

export interface CreateSessionResponse {
	session_id: string;
	device_secret: string;
	device_secret_expires_at: string;
	control_url: string;
	webrtc_url: string;
	capabilities: VoiceCapabilities;
	limits: VoiceLimits;
	warnings: VoiceWarning[];
	data_policy: VoiceDataPolicy;
}

export type VoiceSessionStatus =
	| "created"
	| "connecting"
	| "live"
	| "closing"
	| "closed";

export interface VoiceUsage {
	seconds: { total: number; active?: number; standby?: number };
	measured: "backend" | "wall_clock";
}

export interface TranscriptSegment {
	role: VoiceRole;
	turn_id: string;
	text: string;
}

export interface OpenDelegationView {
	delegation_id: string;
	turn_id: string | null;
	task: string | null;
	deadline_at: string;
}

/** `GET /sessions/{id}` and the data of `session.state`. */
export interface VoiceSessionSnapshot {
	session_id: string;
	status: VoiceSessionStatus;
	backend: string;
	model: string | null;
	created_at: string;
	started_at: string | null;
	expires_at: string | null;
	closed_at: string | null;
	close_reason: VoiceCloseReason | null;
	capabilities: VoiceCapabilities;
	limits: VoiceLimits;
	data_policy: VoiceDataPolicy;
	warnings: VoiceWarning[];
	usage: VoiceUsage;
	open_delegations: OpenDelegationView[];
	input_muted: boolean;
	controller_attached: boolean;
	last_seq: number;
	metadata: Record<string, unknown> | null;
}

export type DelegationOutcome =
	| "completed"
	| "cancelled"
	| "timed_out"
	| "session_lost";

export type AckStatus = "accepted" | "rejected" | "duplicate";

/** `data` of every gateway-to-controller event, by type. */
export interface VoiceEventMap {
	"session.state": VoiceSessionSnapshot;
	"session.started": {
		backend: string;
		model: string | null;
		capabilities: VoiceCapabilities;
		limits: VoiceLimits;
		data_policy: VoiceDataPolicy;
		voice: string | null;
		started_at: string;
		expires_at: string;
	};
	"transcript.delta": {
		role: VoiceRole;
		turn_id: string;
		segment_id: string;
		text: string;
	};
	"transcript.done": {
		role: VoiceRole;
		turn_id: string;
		segment_id: string;
		text: string;
		heard: "full" | "partial" | "none" | "unknown";
	};
	"turn.done": {
		turn_id: string;
		role: VoiceRole;
		text: string;
		interrupted: boolean;
	};
	"delegation.requested": {
		delegation_id: string;
		turn_id: string | null;
		task: string | null;
		context: TranscriptSegment[];
		transcript_complete: boolean;
		deadline_at: string;
	};
	"delegation.closed": { delegation_id: string; outcome: DelegationOutcome };
	"session.expiring": {
		time_left_s: number;
		reason: "max_duration" | "backend_expired";
	};
	usage: VoiceUsage;
	warning: VoiceWarning;
	error: {
		code: string;
		message: string;
		fatal: boolean;
		ref?: string;
	};
	ack: {
		client_event_id: string | null;
		status: AckStatus;
		error?: { code: VoiceCommandErrorCode; message: string };
		deadline_at?: string;
	};
	"session.closed": {
		reason: VoiceCloseReason;
		usage: VoiceUsage;
		closed_at: string;
	};
}

export type VoiceEventType = keyof VoiceEventMap;

export interface VoiceEnvelope<T extends VoiceEventType = VoiceEventType> {
	type: T;
	event_id: string;
	seq: number;
	session_id: string;
	ts: string;
	data: VoiceEventMap[T];
}

/** `data` of every controller-to-gateway command, by type. */
export interface VoiceCommandMap {
	"delegation.progress": {
		delegation_id: string;
		text?: string;
		mode?: SpeakMode;
		extend_deadline_ms?: number;
	};
	"delegation.result": {
		delegation_id: string;
		status: "ok" | "error";
		text: string;
		mode: SpeakMode;
	};
	"delegation.cancel": { delegation_id: string; reason?: string };
	"context.append": { text: string; mode: SpeakMode };
	"speech.say": { speech_id: string; text: string };
	"input.mute": Record<string, never>;
	"input.unmute": Record<string, never>;
	"response.cancel": Record<string, never>;
	"session.update": { instructions?: string };
	"session.keepalive": Record<string, never>;
	"session.close": { reason?: string };
}

export type VoiceCommandType = keyof VoiceCommandMap;

export const VOICE_COMMAND_TYPES: ReadonlySet<string> =
	new Set<VoiceCommandType>([
		"delegation.progress",
		"delegation.result",
		"delegation.cancel",
		"context.append",
		"speech.say",
		"input.mute",
		"input.unmute",
		"response.cancel",
		"session.update",
		"session.keepalive",
		"session.close",
	]);

/** A controller message after the envelope check; `data` is not yet validated. */
export interface RawCommand {
	type: string;
	client_event_id: string;
	data: Record<string, unknown>;
}

export type ParsedControllerMessage =
	| { ok: true; command: RawCommand }
	| { ok: false; clientEventId: string | null; message: string };

const CLIENT_EVENT_ID_MAX_CHARS = 200;

/** The envelope check of one controller text frame. */
export function parseControllerMessage(text: string): ParsedControllerMessage {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, clientEventId: null, message: "not valid JSON" };
	}
	if (!isRecord(value)) {
		return { ok: false, clientEventId: null, message: "not a JSON object" };
	}
	const id = value.client_event_id;
	const clientEventId =
		typeof id === "string" &&
		id.length > 0 &&
		id.length <= CLIENT_EVENT_ID_MAX_CHARS
			? id
			: null;
	if (clientEventId === null) {
		return {
			ok: false,
			clientEventId: null,
			message: `client_event_id must be a string of 1-${CLIENT_EVENT_ID_MAX_CHARS} characters`,
		};
	}
	if (typeof value.type !== "string" || value.type.length === 0) {
		return { ok: false, clientEventId, message: "type must be a string" };
	}
	const data = value.data ?? {};
	if (!isRecord(data)) {
		return { ok: false, clientEventId, message: "data must be an object" };
	}
	return {
		ok: true,
		command: { type: value.type, client_event_id: clientEventId, data },
	};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function iso(ms: number): string {
	return new Date(ms).toISOString();
}
