// Export router - the main public API

// The management-password command behind `bun run auth:password` and
// `clankermux-server auth password`
export {
	type AuthPasswordAction,
	type AuthPasswordIo,
	type AuthPasswordOptions,
	authPasswordUsage,
	findSchemaProblem,
	type ParsedAuthPasswordArgs,
	parseAuthPasswordArgs,
	readPasswordFromTty,
	runAuthPasswordCli,
	runAuthPasswordCommand,
} from "./cli/auth-password";
// Export handlers
export { terminateAnalyticsWorker } from "./handlers/analytics-runner";
// Management session auth: the app-level login behind /api/*
export type { AuthStatusResponse } from "./handlers/auth";
// The credential-scoped client API at /client/v1/*
export { CLIENT_NO_STORE_HEADERS } from "./handlers/client/cache-headers";
export {
	type ClientRequestContext,
	ClientRouter,
	type ClientRouterDeps,
} from "./handlers/client/router";
export { NO_STORE_HEADERS } from "./handlers/public/cache-headers";
// The read-only widget API at /public/v1/*
export * from "./handlers/public/dto";
export { PublicRouter, type PublicRouterDeps } from "./handlers/public/router";
export { createPublicStopsHandler } from "./handlers/public/stops";
export { toPublicStreamEvent } from "./handlers/public/stream";
export * from "./handlers/public/workloads-dto";
export {
	__setQuotaDriftWorkerFactoryForTests,
	QUOTA_DRIFT_PASS_TIMEOUT_MS,
	type QuotaDriftPassResult,
	runQuotaDriftPass,
} from "./handlers/quota-drift-precompute";
export * from "./handlers/storage";
export { APIRouter } from "./router";
// Export admin service functions (account + API-key management)
export * from "./services/admin/accounts";
export * from "./services/admin/api-keys";
// Export services
export {
	API_KEY_REQUIRED_ERROR,
	type AuthenticationResult,
	type AuthRequirement,
	AuthService,
} from "./services/auth-service";
export {
	isManagementPath,
	type ManagementAuthRequirement,
	managementAuthRequirement,
} from "./services/management-auth-policy";
export { refreshOpenRouterAccountsOnStartup } from "./services/openrouter-account-metadata";
export {
	clampPct,
	createPublicSnapshotReader,
	type PublicAccountSnapshot,
	type PublicCredentialState,
	type PublicMeasurementState,
	type PublicOverloadSnapshot,
	type PublicPoolSnapshot,
	type PublicProviderSnapshot,
	type PublicRoutingSnapshot,
	type PublicScopedLimitAggregate,
	type PublicSnapshot,
	type PublicSnapshotReader,
	type PublicUsageAggregate,
	type PublicWindowAggregate,
	type PublicWindowSnapshot,
	resolveCredentialState,
} from "./services/public-snapshot";
export {
	createPublicStopsReader,
	createPublicStopsReaderFromSources,
	PUBLIC_STOPS_RANGE,
	type PublicStopsOptions,
	type PublicStopsReader,
	type PublicStopsSnapshot,
} from "./services/public-stops";
export {
	MAX_PASSWORD_BYTES,
	MIN_PASSWORD_LENGTH,
	SESSION_ABSOLUTE_MAX_MS,
	SESSION_COOKIE_NAME,
	SESSION_IDLE_MAX_MS,
	SessionAuthService,
	type SessionAuthStore,
	type SessionCheck,
	scryptPasswordHasher,
	validateNewPassword,
} from "./services/session-auth-service";
export {
	closeStreamsForSession,
	createSessionStreamGuard,
	type StreamSessionGuard,
} from "./services/session-stream-registry";
export {
	issueSetupCodeAtStartup,
	printSetupCodeAnnouncement,
	SETUP_CODE_ALPHABET,
	SETUP_CODE_LENGTH,
	SetupCodeService,
} from "./services/setup-code";
// Export SSE shutdown registry (used by server shutdown to close endless
// dashboard streams before the HTTP drain)
export {
	admitSseStreams,
	closeAllSseStreams,
	registerSseCloser,
	stopAdmittingSseStreams,
} from "./sse-registry";
// Export types
export * from "./types";
// Export utilities
export * from "./utils/http-error";
