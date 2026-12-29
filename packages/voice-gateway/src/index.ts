export type {
	AttachInput,
	AttachResult,
	BackendCallIds,
	BackendHandlers,
	BackendSignal,
	CreateCallFailure,
	CreateCallInput,
	CreateCallResult,
	UsageLimitSignal,
	VoiceBackend,
	VoiceUpstream,
} from "./backend";
export {
	GptLiveBackend,
	type GptLiveBackendOptions,
	type VoiceFetch,
} from "./backends/gpt-live/upstream";
export {
	GPT_LIVE_CALLS_BASE_URL,
	GPT_LIVE_SIDEBAND_BASE_URL,
} from "./backends/gpt-live/wire";
export { type Clock, FakeClock, systemClock, type TimerHandle } from "./clock";
export { validateCreateRequest } from "./create-request";
export type {
	ControllerSocket,
	VoiceAccountChoice,
	VoiceAccountPickContext,
	VoiceAccountPicker,
	VoiceAccountPickResult,
	VoiceCallCreateObserver,
	VoiceCallCreateResponse,
	VoiceLog,
	VoiceQuotaSink,
	VoiceSessionCreatedRow,
	VoiceSessionRecorder,
	VoiceTokenSource,
} from "./deps";
export {
	NO_CAPACITY_RETRY_AFTER_S,
	selectVoiceAccount,
	type VoiceCandidate,
	type VoiceSelectionOptions,
} from "./eligibility";
export * from "./protocol";
export {
	SerializedVoiceSessionRecorder,
	type VoiceSessionClose,
	type VoiceSessionConnect,
	type VoiceSessionStore,
} from "./recorder";
export {
	type CreateSessionInput,
	VOICE_COOLDOWN_MS,
	VOICE_PREEMPTED_COOLDOWN_MS,
	VoiceRegistry,
	type VoiceRegistryOptions,
	type VoiceResult,
	type WebrtcAuth,
} from "./registry";
export type { ControllerAttachment } from "./session";
