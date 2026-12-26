import { validateNumber } from "@clankermux/core";
import {
	createAccountAddHandler,
	createAccountAutoApplyResetCreditsHandler,
	createAccountAutoApplyResetOnWeeklyLimitHandler,
	createAccountAutoFallbackHandler,
	createAccountAutoPauseOnOverageHandler,
	createAccountAutoRefreshHandler,
	createAccountBillingTypeHandler,
	createAccountConsumeRateLimitResetCreditHandler,
	createAccountCustomEndpointUpdateHandler,
	createAccountDisabledHandler,
	createAccountFastModeHandler,
	createAccountForceResetRateLimitHandler,
	createAccountNotesUpdateHandler,
	createAccountPauseHandler,
	createAccountPeakHoursPauseHandler,
	createAccountPriorityUpdateHandler,
	createAccountRefreshUsageHandler,
	createAccountRemoveHandler,
	createAccountRenameHandler,
	createAccountRenewalUpdateHandler,
	createAccountResetCreditEventsHandler,
	createAccountResetStickinessHandler,
	createAccountResumeHandler,
	createAccountsListHandler,
	createAccountUsageCeilingUpdateHandler,
	createAccountVoiceHandler,
	createAlibabaCodingPlanAccountAddHandler,
	createAnthropicCompatibleAccountAddHandler,
	createGrokAccountAddHandler,
	createKiloAccountAddHandler,
	createMimoAccountAddHandler,
	createMinimaxAccountAddHandler,
	createOllamaAccountAddHandler,
	createOllamaCloudAccountAddHandler,
	createOpenAIAccountAddHandler,
	createOpenRouterAccountAddHandler,
	createZaiAccountAddHandler,
} from "./handlers/accounts";
import {
	createAnalyticsFilterOptionsHandler,
	createAnalyticsHandler,
} from "./handlers/analytics";
import { createIsolatedToolErrorsHandler } from "./handlers/analytics-runner";
import {
	createAnthropicBankedResetAutoApplyHandler,
	createAnthropicBankedResetAutoApplyOnWeeklyLimitHandler,
	createAnthropicBankedResetClaimHandler,
	createAnthropicBankedResetEventsHandler,
	createAnthropicBankedResetRefreshHandler,
} from "./handlers/anthropic-banked-resets";
import {
	createApiKeyDeleteHandler,
	createApiKeyDisableHandler,
	createApiKeyEnableHandler,
	createApiKeyPinHandler,
	createApiKeyRegenerateHandler,
	createApiKeyRenameHandler,
	createApiKeysGenerateHandler,
	createApiKeysListHandler,
	createApiKeysStatsHandler,
} from "./handlers/api-keys";
import {
	createAuthLoginHandler,
	createAuthLogoutHandler,
	createAuthSetupHandler,
	createAuthStatusHandler,
} from "./handlers/auth";
import { createCacheEffectivenessHandler } from "./handlers/cache-effectiveness";
import { createCacheKeepaliveHandler } from "./handlers/cache-keepalive";
import { createCacheKeepaliveHistoryHandler } from "./handlers/cache-keepalive-history";
import { createClientsHandler } from "./handlers/clients";
import { createConfigHandlers } from "./handlers/config";
import {
	createGatedHeapSnapshotHandler,
	createHeapStatsHandler,
	createRssHandler,
} from "./handlers/debug";
import { createDevinAccountHandlers } from "./handlers/devin-accounts";
import { createHealthHandler } from "./handlers/health";
import { createLogsStreamHandler } from "./handlers/logs";
import { createLogsHistoryHandler } from "./handlers/logs-history";
import { createCleanupHandler } from "./handlers/maintenance";
import { createMemoryHistoryHandler } from "./handlers/memory-history";
import { createModelAliasesHandler } from "./handlers/model-aliases";
import { createModelSubstitutionsHandler } from "./handlers/model-substitutions";
import { MODEL_SUBSTITUTION_EXCEPTIONS_PARAM } from "./handlers/model-substitutions-direct";
import {
	createAnthropicReauthCallbackHandler,
	createAnthropicReauthInitHandler,
	createCodexDeviceFlowInitHandler,
	createCodexDeviceFlowStatusHandler,
	createCodexReauthHandler,
	createGrokSubscriptionDeviceFlowInitHandler,
	createGrokSubscriptionDeviceFlowStatusHandler,
	createGrokSubscriptionReauthHandler,
	createOAuthCallbackHandler,
	createOAuthInitHandler,
	createQwenDeviceFlowInitHandler,
	createQwenDeviceFlowStatusHandler,
	createQwenReauthHandler,
} from "./handlers/oauth";
import { createPacingHandler } from "./handlers/pacing";
import {
	createPaymentCreateHandler,
	createPaymentDeleteHandler,
	createPaymentsSeedHandler,
	createPaymentsSummaryHandler,
} from "./handlers/payments";
import { createPoolSizingHandler } from "./handlers/pool-sizing";
import { createQuotaDriftHandler } from "./handlers/quota-drift";
import { parseRequestFilters } from "./handlers/request-filters";
import {
	createRequestPayloadHandler,
	createRequestProjectsHandler,
	createRequestsCountHandler,
	createRequestsDetailHandler,
	createRequestsSummaryHandler,
} from "./handlers/requests";
import { createRequestsStreamHandler } from "./handlers/requests-stream";
import {
	createAccountPermissionsHandler,
	createRoutingHandler,
} from "./handlers/routing";
import { createRunwayHandler } from "./handlers/runway";
import { createSdkBridgeHealthHandler } from "./handlers/sdk-bridge-health";
import { createSdkBridgeTurnHandler } from "./handlers/sdk-bridge-turns";
import { createStatsHandler, createStatsResetHandler } from "./handlers/stats";
import { createStopsHistoryHandler } from "./handlers/stops-history";
import {
	createIntegrityCheckHandler,
	createStorageHandler,
	createStorageUsageHandler,
} from "./handlers/storage";
import {
	createSystemInfoHandler,
	createSystemStatusHandler,
} from "./handlers/system";
import {
	createAccountTokenHealthHandler,
	createTokenHealthHandler,
} from "./handlers/token-health";
import { createToolErrorExampleHandler } from "./handlers/tool-errors-direct";
import { createUsageHistoryHandler } from "./handlers/usage-history";
import { createUsageScopedHistoryHandler } from "./handlers/usage-scoped-history";
import { createVersionCheckHandler } from "./handlers/version";
import {
	createVoiceSessionsHandler,
	createVoiceSummaryHandler,
} from "./handlers/voice-sessions";
import { createZaiAccountHandlers } from "./handlers/zai-accounts";
import { SessionAuthService } from "./services/session-auth-service";
import { createSessionStreamGuard } from "./services/session-stream-registry";
import {
	printSetupCodeAnnouncement,
	SetupCodeService,
} from "./services/setup-code";
import type { APIContext } from "./types";
import { errorResponse } from "./utils/http-error";

/**
 * API Router that handles all API endpoints
 */
export class APIRouter {
	private context: APIContext;
	private handlers: Map<
		string,
		(req: Request, url: URL) => Response | Promise<Response>
	>;
	private qwenStatusHandler: (sessionId: string) => Response;
	private codexStatusHandler: (sessionId: string) => Response;
	private grokSubscriptionStatusHandler: (sessionId: string) => Response;

	constructor(context: APIContext) {
		this.context = context;
		this.handlers = new Map();
		this.qwenStatusHandler = createQwenDeviceFlowStatusHandler();
		this.codexStatusHandler = createCodexDeviceFlowStatusHandler();
		this.grokSubscriptionStatusHandler =
			createGrokSubscriptionDeviceFlowStatusHandler();
		this.registerHandlers();
	}

	private registerHandlers(): void {
		const {
			config,
			dbOps,
			getAsyncWriterHealth,
			getIntegrityStatus,
			getStrategy,
			getEventLoopLag,
			getProviderOverload,
			getSdkBridgeStatus,
		} = this.context;

		// The management login. Built from `dbOps` when the caller did not inject
		// one, so the auth endpoints and the stream guard always have a service
		// rather than degrading to "no session exists".
		const sessionAuth =
			this.context.sessionAuth ?? new SessionAuthService(dbOps);
		const sessionStreamGuard = createSessionStreamGuard(sessionAuth);
		// Same fallback for the first-run setup code: the router always has one,
		// printed to stdout when no dashboard URL is known.
		const setupCode =
			this.context.setupCode ??
			new SetupCodeService({ announce: printSetupCodeAnnouncement });

		// Create handlers
		const healthHandler = createHealthHandler(
			dbOps,
			config,
			getAsyncWriterHealth,
			getIntegrityStatus,
		);
		const statsHandler = createStatsHandler(this.context);
		const statsResetHandler = createStatsResetHandler(dbOps);
		const storageHandler = createStorageHandler(dbOps);
		const storageUsageHandler = createStorageUsageHandler(dbOps);
		const integrityCheckHandler = createIntegrityCheckHandler(dbOps);
		const accountsHandler = createAccountsListHandler(
			dbOps,
			config,
			getStrategy,
		);
		const runwayHandler = createRunwayHandler(dbOps, config);
		const pacingHandler = createPacingHandler(dbOps, config, getStrategy);
		const accountAddHandler = createAccountAddHandler(dbOps, config);
		const devinHandlers = createDevinAccountHandlers(dbOps);
		const zaiHandlers = createZaiAccountHandlers(dbOps);
		const zaiAccountAddHandler = createZaiAccountAddHandler(dbOps);
		const minimaxAccountAddHandler = createMinimaxAccountAddHandler(dbOps);
		const alibabaCodingPlanAccountAddHandler =
			createAlibabaCodingPlanAccountAddHandler(dbOps);
		const kiloAccountAddHandler = createKiloAccountAddHandler(dbOps);
		const grokAccountAddHandler = createGrokAccountAddHandler(dbOps);
		const mimoAccountAddHandler = createMimoAccountAddHandler(dbOps);
		const openrouterAccountAddHandler =
			createOpenRouterAccountAddHandler(dbOps);
		const anthropicCompatibleAccountAddHandler =
			createAnthropicCompatibleAccountAddHandler(dbOps);
		const ollamaAccountAddHandler = createOllamaAccountAddHandler(dbOps);
		const openaiAccountAddHandler = createOpenAIAccountAddHandler(dbOps);
		const requestsSummaryHandler = createRequestsSummaryHandler(
			dbOps.getAdapter(),
		);
		const requestsCountHandler = createRequestsCountHandler(dbOps.getAdapter());
		const requestProjectsHandler = createRequestProjectsHandler(
			dbOps.getAdapter(),
		);
		const requestsDetailHandler = createRequestsDetailHandler(dbOps);
		const configHandlers = createConfigHandlers(
			config,
			this.context.runtime,
			this.context.dbOps.routing,
		);

		const logsStreamHandler = createLogsStreamHandler(
			undefined,
			sessionStreamGuard,
		);
		const logsHistoryHandler = createLogsHistoryHandler();
		const analyticsHandler = createAnalyticsHandler(this.context);
		const toolErrorsHandler = createIsolatedToolErrorsHandler(this.context);
		const toolErrorExampleHandler = createToolErrorExampleHandler(this.context);
		const analyticsFilterOptionsHandler = createAnalyticsFilterOptionsHandler(
			this.context,
		);
		const usageHistoryHandler = createUsageHistoryHandler(this.context);
		const usageScopedHistoryHandler = createUsageScopedHistoryHandler(
			this.context,
		);
		const stopsHistoryHandler = createStopsHistoryHandler(this.context);
		const modelSubstitutionsHandler = createModelSubstitutionsHandler(
			this.context,
		);
		const sdkBridgeHealthHandler = createSdkBridgeHealthHandler(this.context);
		const voiceSessionsHandler = createVoiceSessionsHandler(this.context.dbOps);
		const voiceSummaryHandler = createVoiceSummaryHandler(this.context.dbOps);
		const quotaDriftHandler = createQuotaDriftHandler(this.context);
		const poolSizingHandler = createPoolSizingHandler(this.context);
		const memoryHistoryHandler = createMemoryHistoryHandler(this.context);
		const cacheKeepaliveHandler = createCacheKeepaliveHandler(this.context);
		const cacheKeepaliveHistoryHandler = createCacheKeepaliveHistoryHandler(
			this.context,
		);
		const cacheEffectivenessHandler = createCacheEffectivenessHandler(
			this.context,
		);
		const oauthInitHandler = createOAuthInitHandler(dbOps);
		const oauthCallbackHandler = createOAuthCallbackHandler(dbOps);
		const qwenDeviceFlowInitHandler = createQwenDeviceFlowInitHandler(dbOps);
		const qwenReauthHandler = createQwenReauthHandler(dbOps);
		const codexDeviceFlowInitHandler = createCodexDeviceFlowInitHandler(dbOps);
		const codexReauthHandler = createCodexReauthHandler(dbOps);
		const grokSubscriptionDeviceFlowInitHandler =
			createGrokSubscriptionDeviceFlowInitHandler(dbOps);
		const grokSubscriptionReauthHandler =
			createGrokSubscriptionReauthHandler(dbOps);
		const anthropicReauthInitHandler = createAnthropicReauthInitHandler(
			dbOps,
			config,
		);
		const anthropicReauthCallbackHandler = createAnthropicReauthCallbackHandler(
			dbOps,
			config,
		);
		const requestsStreamHandler = createRequestsStreamHandler(
			undefined,
			sessionStreamGuard,
		);
		const cleanupHandler = createCleanupHandler(dbOps, config);
		const systemInfoHandler = createSystemInfoHandler();
		const systemStatusHandler = createSystemStatusHandler(dbOps, config, {
			getAsyncWriterHealth,
			getIntegrityStatus,
			getIntegrityOverdue: () => dbOps.isFullCheckOverdue(),
			getEventLoopLag,
			getProviderOverload,
			getSdkBridgeStatus,
		});
		const versionCheckHandler = createVersionCheckHandler();

		// Debug/profiling handlers
		const heapStatsHandler = createHeapStatsHandler();
		const heapSnapshotHandler = createGatedHeapSnapshotHandler(() =>
			sessionAuth.isConfigured(),
		);
		const rssHandler = createRssHandler();

		// API Key handlers
		const apiKeysListHandler = createApiKeysListHandler(dbOps);
		const apiKeysGenerateHandler = createApiKeysGenerateHandler(dbOps);
		const apiKeysStatsHandler = createApiKeysStatsHandler(dbOps);

		// Register routes
		this.handlers.set("GET:/health", () => healthHandler());
		this.handlers.set("GET:/api/stats", (_req, url) => statsHandler(url));
		this.handlers.set("POST:/api/stats/reset", () => statsResetHandler());
		this.handlers.set("GET:/api/storage", (_req, _url) => storageHandler());
		this.handlers.set("GET:/api/storage/usage", () => storageUsageHandler());
		this.handlers.set("POST:/api/storage/integrity/check", (req) =>
			integrityCheckHandler(req),
		);
		this.handlers.set("GET:/api/accounts", () => accountsHandler());
		this.handlers.set("GET:/api/runway", () => runwayHandler());
		this.handlers.set("GET:/api/pacing", () => pacingHandler());
		this.handlers.set("POST:/api/accounts", (req) => accountAddHandler(req));
		this.handlers.set("POST:/api/accounts/zai", (req) =>
			zaiAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/zai/login", zaiHandlers.login);
		this.handlers.set(
			"POST:/api/accounts/zai/login/complete",
			zaiHandlers.complete,
		);
		this.handlers.set(
			"POST:/api/accounts/zai/reauth/start",
			zaiHandlers.reauthStart,
		);
		this.handlers.set(
			"POST:/api/accounts/zai/reauth/complete",
			zaiHandlers.reauthComplete,
		);
		this.handlers.set("POST:/api/accounts/minimax", (req) =>
			minimaxAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/alibaba-coding-plan", (req) =>
			alibabaCodingPlanAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/kilo", (req) =>
			kiloAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/grok", (req) =>
			grokAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/mimo", (req) =>
			mimoAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/devin", devinHandlers.add);
		this.handlers.set(
			"POST:/api/accounts/devin/reauth/start",
			devinHandlers.reauthStart,
		);
		this.handlers.set(
			"POST:/api/accounts/devin/reauth/complete",
			devinHandlers.reauthComplete,
		);
		this.handlers.set(
			"POST:/api/accounts/devin/reauth/token",
			devinHandlers.reauthToken,
		);
		this.handlers.set("POST:/api/accounts/devin/login", devinHandlers.login);
		this.handlers.set(
			"POST:/api/accounts/devin/login/complete",
			devinHandlers.complete,
		);
		this.handlers.set("POST:/api/providers/devin/models", devinHandlers.models);
		this.handlers.set("POST:/api/accounts/openrouter", (req) =>
			openrouterAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/anthropic-compatible", (req) =>
			anthropicCompatibleAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/ollama", (req) =>
			ollamaAccountAddHandler(req),
		);
		const ollamaCloudAccountAddHandler =
			createOllamaCloudAccountAddHandler(dbOps);
		this.handlers.set("POST:/api/accounts/ollama-cloud", (req) =>
			ollamaCloudAccountAddHandler(req),
		);
		this.handlers.set("POST:/api/accounts/openai-compatible", (req) =>
			openaiAccountAddHandler(req),
		);

		// Token health handlers
		const tokenHealthHandler = createTokenHealthHandler(dbOps);

		this.handlers.set("GET:/api/token-health", tokenHealthHandler);

		this.handlers.set("POST:/api/oauth/init", (req) => oauthInitHandler(req));
		this.handlers.set("POST:/api/oauth/callback", (req) =>
			oauthCallbackHandler(req),
		);
		this.handlers.set("POST:/api/oauth/qwen/init", (req) =>
			qwenDeviceFlowInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/qwen/reauth", (req) =>
			qwenReauthHandler(req),
		);
		this.handlers.set("POST:/api/oauth/anthropic/reauth/init", (req) =>
			anthropicReauthInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/anthropic/reauth/callback", (req) =>
			anthropicReauthCallbackHandler(req),
		);
		this.handlers.set("POST:/api/oauth/codex/init", (req) =>
			codexDeviceFlowInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/codex/reauth", (req) =>
			codexReauthHandler(req),
		);
		this.handlers.set("POST:/api/oauth/grok-subscription/init", (req) =>
			grokSubscriptionDeviceFlowInitHandler(req),
		);
		this.handlers.set("POST:/api/oauth/grok-subscription/reauth", (req) =>
			grokSubscriptionReauthHandler(req),
		);
		this.handlers.set("GET:/api/requests", (_req, url) => {
			const limitParam = url.searchParams.get("limit");
			const limit =
				validateNumber(limitParam || "50", "limit", {
					min: 1,
					max: 1000,
					integer: true,
				}) || 50;
			const offsetParam = url.searchParams.get("offset");
			const offset =
				validateNumber(offsetParam || "0", "offset", {
					min: 0,
					max: 10_000_000,
					integer: true,
				}) ?? 0;
			const filters = parseRequestFilters(url.searchParams);
			return requestsSummaryHandler(limit, offset, filters);
		});
		this.handlers.set("GET:/api/requests/count", (_req, url) => {
			const filters = parseRequestFilters(url.searchParams);
			return requestsCountHandler(filters);
		});
		this.handlers.set("GET:/api/requests/projects", () =>
			requestProjectsHandler(),
		);
		this.handlers.set("GET:/api/requests/detail", (_req, url) => {
			const limitParam = url.searchParams.get("limit");
			const limit =
				validateNumber(limitParam || "100", "limit", {
					min: 1,
					max: 1000,
					integer: true,
				}) || 100;
			return requestsDetailHandler(limit);
		});
		this.handlers.set("GET:/api/requests/stream", (req) =>
			requestsStreamHandler(req),
		);
		this.handlers.set("GET:/api/config/retention", () =>
			configHandlers.getRetention(),
		);
		this.handlers.set("POST:/api/config/retention", (req) =>
			configHandlers.setRetention(req),
		);
		this.handlers.set("GET:/api/config/cache-warming", () =>
			configHandlers.getCacheWarming(),
		);
		this.handlers.set("GET:/api/config/model-substitution", () =>
			configHandlers.getServedModelSubstitutionMode(),
		);
		this.handlers.set("POST:/api/config/model-substitution", (req) =>
			configHandlers.setServedModelSubstitutionMode(req),
		);
		this.handlers.set("POST:/api/config/cache-warming", (req) =>
			configHandlers.setCacheWarming(req),
		);
		this.handlers.set("GET:/api/config/usage-throttling", () =>
			configHandlers.getUsageThrottling(),
		);
		this.handlers.set("POST:/api/config/usage-throttling", (req) =>
			configHandlers.setUsageThrottling(req),
		);
		this.handlers.set("GET:/api/config/claude-code-cache-ttl", () =>
			configHandlers.getClaudeCodeCacheTtl(),
		);
		this.handlers.set("POST:/api/config/claude-code-cache-ttl", (req) =>
			configHandlers.setClaudeCodeCacheTtl(req),
		);
		this.handlers.set("GET:/api/config/project-rules", () =>
			configHandlers.getProjectRules(),
		);
		this.handlers.set("POST:/api/config/project-rules", (req) =>
			configHandlers.setProjectRules(req),
		);
		this.handlers.set("POST:/api/maintenance/cleanup", () => cleanupHandler());

		// Payments ledger routes (summary reads dispatch through the read-only
		// dashboard worker; DELETE /api/payments/:id is in the dynamic block)
		const paymentsSummaryHandler = createPaymentsSummaryHandler(this.context);
		const paymentCreateHandler = createPaymentCreateHandler(dbOps);
		const paymentsSeedHandler = createPaymentsSeedHandler(dbOps);
		this.handlers.set("GET:/api/payments/summary", (_req, url) =>
			paymentsSummaryHandler(url.searchParams),
		);
		this.handlers.set("POST:/api/payments", (req) => paymentCreateHandler(req));
		this.handlers.set("POST:/api/payments/seed", (req) =>
			paymentsSeedHandler(req),
		);
		// Management login. These four are the only /api/* routes the session
		// gate deliberately does not cover — see management-auth-policy.ts.
		const authLoginHandler = createAuthLoginHandler(sessionAuth);
		const authLogoutHandler = createAuthLogoutHandler(sessionAuth);
		const authStatusHandler = createAuthStatusHandler(sessionAuth, setupCode);
		const authSetupHandler = createAuthSetupHandler(sessionAuth, setupCode);
		this.handlers.set("POST:/api/auth/login", (req) => authLoginHandler(req));
		this.handlers.set("POST:/api/auth/logout", (req) => authLogoutHandler(req));
		this.handlers.set("GET:/api/auth/status", (req) => authStatusHandler(req));
		this.handlers.set("POST:/api/auth/setup", (req) => authSetupHandler(req));

		this.handlers.set("GET:/api/system/info", () => systemInfoHandler());
		this.handlers.set("GET:/api/system/status", () => systemStatusHandler());
		this.handlers.set("GET:/api/version/check", () => versionCheckHandler());
		this.handlers.set("GET:/api/logs/stream", (req) => logsStreamHandler(req));
		this.handlers.set("GET:/api/logs/history", () => logsHistoryHandler());
		this.handlers.set("GET:/api/analytics/tool-errors", (_req, url) =>
			toolErrorsHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/analytics/tool-errors/example", (_req, url) =>
			toolErrorExampleHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/analytics", (_req, url) => {
			return analyticsHandler(url.searchParams);
		});
		this.handlers.set("GET:/api/analytics/filter-options", () =>
			analyticsFilterOptionsHandler(new URLSearchParams()),
		);
		this.handlers.set("GET:/api/analytics/usage-history", (_req, url) => {
			return usageHistoryHandler(url.searchParams);
		});
		// Per-model-family weekly windows. Takes only `range`: ONE response
		// carries every recorded family, so the dashboard discovers the panel
		// list from it rather than having to name a family up front.
		this.handlers.set(
			"GET:/api/analytics/usage-scoped-history",
			(_req, url) => {
				return usageScopedHistoryHandler(url.searchParams);
			},
		);
		// Account-weeks consumed per completed weekly cycle. Takes NO parameters:
		// the lookback is fixed and the unit is a completed cycle, so a range
		// filter could only either do nothing or silently change which cycles a
		// verdict rests on — the same reason the Quota tab's other endpoint
		// takes none.
		this.handlers.set("GET:/api/analytics/pool-sizing", (_req, url) => {
			return poolSizingHandler(url.searchParams);
		});
		// How often requests were actually refused, and why. Takes `range` plus
		// the analytics filter panel (accounts / models / API keys / projects /
		// status), so the card answers for the same selection as the panels
		// beside it. The retrospective counterpart to every forecast on the page:
		// unlike a projection, this one can be checked against what happened.
		this.handlers.set("GET:/api/analytics/stops-history", (_req, url) => {
			return stopsHistoryHandler(url.searchParams);
		});
		// Feeds three surfaces that do not share a page: the Accounts chip, the
		// Overview banner and the analytics card. Deliberately NOT a section of
		// the consolidated /api/analytics payload, which only the analytics page
		// requests.
		this.handlers.set("GET:/api/analytics/model-substitutions", (_req, url) => {
			// The exception list is a SERVER setting, injected here rather than
			// read inside the handler: that handler also executes in the analytics
			// worker, whose synthetic context has no Config at all. Travelling as a
			// param also puts it in the response-cache key, so editing the list
			// invalidates the cached answer instead of leaving a stale one.
			const params = new URLSearchParams(url.searchParams);
			params.delete(MODEL_SUBSTITUTION_EXCEPTIONS_PARAM);
			for (const exception of this.context.config.getServedModelSubstitutionExceptions())
				params.append(MODEL_SUBSTITUTION_EXCEPTIONS_PARAM, exception);
			return modelSubstitutionsHandler(params);
		});
		// Agent SDK bridge turns started in the range. Takes `range` only: the
		// analytics filter panel selects request rows, and a turn is not one.
		this.handlers.set("GET:/api/analytics/sdk-bridge-health", (_req, url) =>
			sdkBridgeHealthHandler(url.searchParams),
		);
		// Realtime voice sessions: the recent list, and per-account totals.
		this.handlers.set("GET:/api/voice/sessions", (_req, url) =>
			voiceSessionsHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/voice/summary", (_req, url) =>
			voiceSummaryHandler(url.searchParams),
		);
		// Precomputed quota-drift analysis. Takes no params: the pass fits the
		// whole retained history, and a range filter would silently change which
		// evidence a verdict rests on.
		this.handlers.set("GET:/api/analytics/quota-drift", () =>
			quotaDriftHandler(new URLSearchParams()),
		);
		this.handlers.set("GET:/api/analytics/memory-history", (_req, url) => {
			return memoryHistoryHandler(url.searchParams);
		});
		this.handlers.set("GET:/api/analytics/cache-keepalive", () =>
			cacheKeepaliveHandler(),
		);
		this.handlers.set(
			"GET:/api/analytics/cache-keepalive-history",
			(_req, url) => cacheKeepaliveHistoryHandler(url.searchParams),
		);
		this.handlers.set("GET:/api/analytics/cache-effectiveness", (_req, url) =>
			cacheEffectivenessHandler(url.searchParams),
		);
		// Debug/profiling routes
		this.handlers.set("GET:/api/debug/heap", () => heapStatsHandler());
		this.handlers.set("GET:/api/debug/snapshot", () => heapSnapshotHandler());
		this.handlers.set("GET:/api/debug/rss", () => rssHandler());

		// API Key routes
		this.handlers.set("GET:/api/api-keys", () => apiKeysListHandler());
		this.handlers.set("POST:/api/api-keys", (req) =>
			apiKeysGenerateHandler(req),
		);
		this.handlers.set("GET:/api/api-keys/stats", () => apiKeysStatsHandler());
	}

	/**
	 * Wrap a handler with error handling
	 */
	private wrapHandler(
		handler: (req: Request, url: URL) => Response | Promise<Response>,
	): (req: Request, url: URL) => Promise<Response> {
		return async (req: Request, url: URL) => {
			try {
				return await handler(req, url);
			} catch (error) {
				return errorResponse(error);
			}
		};
	}

	/**
	 * Handle an incoming request
	 */
	async handleRequest(url: URL, req: Request): Promise<Response | null> {
		const response = await this.dispatchRequest(url, req);
		if (
			response?.ok &&
			!["GET", "HEAD"].includes(req.method) &&
			/^\/api\/(accounts|oauth)(\/|$)/.test(url.pathname)
		) {
			void this.context.modelPermissions?.tick?.().catch(() => {});
		}
		return response;
	}
	private async dispatchRequest(
		url: URL,
		req: Request,
	): Promise<Response | null> {
		const path = url.pathname;
		const method = req.method;
		const key = `${method}:${path}`;

		if (path === "/api/model-aliases" || path.startsWith("/api/model-aliases/"))
			return createModelAliasesHandler(this.context.dbOps.modelAliases)(req);
		if (path === "/api/routing-rules" || path.startsWith("/api/routing-rules/"))
			return createRoutingHandler(this.context.dbOps.routing)(req);
		const permissionMatch =
			/^\/api\/accounts\/([^/]+)\/model-permissions$/.exec(path);
		if (permissionMatch)
			return createAccountPermissionsHandler(
				this.context.dbOps,
				this.context.modelPermissions,
			)(req, decodeURIComponent(permissionMatch[1] ?? ""));
		const attemptMatch = /^\/api\/requests\/([^/]+)\/attempts$/.exec(path);
		if (attemptMatch && method === "GET")
			return Response.json({
				data: await this.context.dbOps.routing.listAttempts(
					decodeURIComponent(attemptMatch[1] ?? ""),
				),
			});

		// Auth is intentionally NOT called here, and that is now load-bearing in
		// BOTH directions.
		//
		// API keys: upstream traffic never arrives here at all. It comes in on
		// the wire mounts, which authenticate exactly once before dispatch, and
		// the root spellings (/v1/*, /messages/*) are refused by the front door.
		// Authing here would double-increment usage_count on every proxied
		// request.
		//
		// Sessions: the management gate runs in `routeRootRequest` BEFORE this
		// method is ever called, because this method returns its response to the
		// caller directly — a check placed here would be the second one, not the
		// first, and a `handleApiRequest` invoked from anywhere else would bypass
		// it entirely. See management-auth-policy.ts for the classification both
		// sides share.

		if (
			(path === "/api/clients" || path.startsWith("/api/clients/")) &&
			this.context.clients
		) {
			return this.wrapHandler(
				createClientsHandler(this.context.clients, this.context.dbOps),
			)(req, url);
		}

		// Check for exact match
		const handler = this.handlers.get(key);
		if (handler) {
			return await this.wrapHandler(handler)(req, url);
		}

		// Check for dynamic request payload endpoint
		if (path.startsWith("/api/requests/payload/") && method === "GET") {
			const parts = path.split("/");
			const requestId = parts[4];
			if (requestId) {
				const payloadHandler = createRequestPayloadHandler(this.context.dbOps);
				return await this.wrapHandler(() => payloadHandler(requestId))(
					req,
					url,
				);
			}
		}

		// An SDK bridge turn, by turn id or by one of its legs' request ids
		if (path.startsWith("/api/sdk-bridge-turns/") && method === "GET") {
			const parts = path.split("/");
			const id = parts[3];
			if (id && parts.length === 4) {
				const turnHandler = createSdkBridgeTurnHandler(this.context.dbOps);
				return await this.wrapHandler(() => turnHandler(id))(req, url);
			}
		}

		// Check for dynamic account endpoints
		if (path.startsWith("/api/accounts/")) {
			const parts = path.split("/");
			const accountId = parts[3];
			if (
				accountId &&
				(["refresh-usage", "force-reset-rate-limit"].includes(parts[4] ?? "") ||
					(parts[4] === "rate-limit-reset-credits" && parts[5] === "consume") ||
					(parts[4] === "banked-resets" &&
						(parts[5] === "claim" || parts[5] === "refresh"))) &&
				method === "POST"
			) {
				if ((await this.context.dbOps.getAccount(accountId))?.disabled)
					return Response.json(
						{ error: "Enable this account before using it" },
						{ status: 409 },
					);
			}

			// Consume one earned Codex usage reset. Callers must provide their own
			// idempotency key and reuse it for retries of the same logical attempt.
			if (
				parts.length === 6 &&
				parts[4] === "rate-limit-reset-credits" &&
				parts[5] === "consume" &&
				method === "POST"
			) {
				const consumeResetCreditHandler =
					createAccountConsumeRateLimitResetCreditHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					consumeResetCreditHandler(req, accountId),
				)(req, url);
			}

			// Per-account opt-in: auto-consume expiring Codex usage reset credits
			if (
				parts.length === 6 &&
				parts[4] === "rate-limit-reset-credits" &&
				parts[5] === "auto-apply" &&
				method === "POST"
			) {
				const autoApplyResetCreditsHandler =
					createAccountAutoApplyResetCreditsHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					autoApplyResetCreditsHandler(req, accountId),
				)(req, url);
			}

			// Per-account opt-in: auto-consume a Codex reset credit at the weekly limit
			if (
				parts.length === 6 &&
				parts[4] === "rate-limit-reset-credits" &&
				parts[5] === "auto-apply-on-weekly-limit" &&
				method === "POST"
			) {
				const autoApplyOnWeeklyLimitHandler =
					createAccountAutoApplyResetOnWeeklyLimitHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					autoApplyOnWeeklyLimitHandler(req, accountId),
				)(req, url);
			}

			// Recent reset-credit ledger events (newest first)
			if (
				parts.length === 6 &&
				parts[4] === "rate-limit-reset-credits" &&
				parts[5] === "events" &&
				method === "GET"
			) {
				const resetCreditEventsHandler = createAccountResetCreditEventsHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((_req, url) =>
					resetCreditEventsHandler(url, accountId),
				)(req, url);
			}

			// Anthropic banked resets (Claude Code's cedar_ember program). The
			// caller owns the claim's request id and reuses it for retries.
			if (parts.length === 6 && parts[4] === "banked-resets") {
				const action = parts[5];
				if (action === "claim" && method === "POST") {
					const handler = createAnthropicBankedResetClaimHandler(
						this.context.dbOps,
					);
					return await this.wrapHandler((req) => handler(req, accountId))(
						req,
						url,
					);
				}
				if (action === "refresh" && method === "POST") {
					const handler = createAnthropicBankedResetRefreshHandler(
						this.context.dbOps,
					);
					return await this.wrapHandler((req) => handler(req, accountId))(
						req,
						url,
					);
				}
				if (action === "auto-apply" && method === "POST") {
					const handler = createAnthropicBankedResetAutoApplyHandler(
						this.context.dbOps,
					);
					return await this.wrapHandler((req) => handler(req, accountId))(
						req,
						url,
					);
				}
				if (action === "auto-apply-on-weekly-limit" && method === "POST") {
					const handler =
						createAnthropicBankedResetAutoApplyOnWeeklyLimitHandler(
							this.context.dbOps,
						);
					return await this.wrapHandler((req) => handler(req, accountId))(
						req,
						url,
					);
				}
				if (action === "events" && method === "GET") {
					const handler = createAnthropicBankedResetEventsHandler(
						this.context.dbOps,
					);
					return await this.wrapHandler((_req, url) => handler(url, accountId))(
						req,
						url,
					);
				}
			}

			if (
				parts.length === 5 &&
				(parts[4] === "disable" || parts[4] === "enable") &&
				method === "POST"
			) {
				return createAccountDisabledHandler(
					this.context.dbOps,
					parts[4] === "disable",
				)(req, accountId);
			}

			// Account pause
			if (path.endsWith("/pause") && method === "POST") {
				const pauseHandler = createAccountPauseHandler(this.context.dbOps);
				return await this.wrapHandler((req) => pauseHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account resume
			if (path.endsWith("/resume") && method === "POST") {
				const resumeHandler = createAccountResumeHandler(this.context.dbOps);
				return await this.wrapHandler((req) => resumeHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account reset session stickiness
			if (path.endsWith("/reset-stickiness") && method === "POST") {
				const resetStickinessHandler = createAccountResetStickinessHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					resetStickinessHandler(req, accountId),
				)(req, url);
			}

			// Account refresh usage - force restart usage polling and token refresh
			if (path.endsWith("/refresh-usage") && method === "POST") {
				const refreshUsageHandler = createAccountRefreshUsageHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					refreshUsageHandler(req, accountId),
				)(req, url);
			}

			// Account force-reset rate limit
			if (path.endsWith("/force-reset-rate-limit") && method === "POST") {
				const forceResetRateLimitHandler =
					createAccountForceResetRateLimitHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					forceResetRateLimitHandler(req, accountId),
				)(req, url);
			}

			// Account rename
			if (path.endsWith("/rename") && method === "POST") {
				const renameHandler = createAccountRenameHandler(this.context.dbOps);
				return await this.wrapHandler((req) => renameHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account priority update
			if (path.endsWith("/priority") && method === "POST") {
				const priorityHandler = createAccountPriorityUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) => priorityHandler(req, accountId))(
					req,
					url,
				);
			}
			// Account notes update
			if (path.endsWith("/notes") && method === "POST") {
				const notesHandler = createAccountNotesUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) => notesHandler(req, accountId))(
					req,
					url,
				);
			}
			// Account usage ceilings
			if (path.endsWith("/usage-ceiling") && method === "POST") {
				const usageCeilingHandler = createAccountUsageCeilingUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					usageCeilingHandler(req, accountId),
				)(req, url);
			}
			// Account auto-fallback toggle
			if (path.endsWith("/auto-fallback") && method === "POST") {
				const autoFallbackHandler = createAccountAutoFallbackHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					autoFallbackHandler(req, accountId),
				)(req, url);
			}

			// Account auto-pause-on-overage toggle
			if (path.endsWith("/auto-pause-on-overage") && method === "POST") {
				const autoPauseOnOverageHandler =
					createAccountAutoPauseOnOverageHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					autoPauseOnOverageHandler(req, accountId),
				)(req, url);
			}

			// Account fast-mode toggle (Codex accounts only)
			if (path.endsWith("/fast-mode") && method === "POST") {
				const fastModeHandler = createAccountFastModeHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) => fastModeHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account voice opt-in (Codex accounts only)
			if (path.endsWith("/voice") && method === "POST") {
				const voiceHandler = createAccountVoiceHandler(this.context.dbOps);
				return await this.wrapHandler((req) => voiceHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account peak-hours-pause toggle (Zai accounts only)
			if (path.endsWith("/peak-hours-pause") && method === "POST") {
				const peakHoursPauseHandler = createAccountPeakHoursPauseHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					peakHoursPauseHandler(req, accountId),
				)(req, url);
			}

			// Account billing type
			if (path.endsWith("/billing-type") && method === "POST") {
				const billingTypeHandler = createAccountBillingTypeHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					billingTypeHandler(req, accountId),
				)(req, url);
			}

			// Account renewal date
			if (path.endsWith("/renewal") && method === "POST") {
				const renewalHandler = createAccountRenewalUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) => renewalHandler(req, accountId))(
					req,
					url,
				);
			}

			// Account auto-refresh toggle
			if (path.endsWith("/auto-refresh") && method === "POST") {
				const autoRefreshHandler = createAccountAutoRefreshHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					autoRefreshHandler(req, accountId),
				)(req, url);
			}

			// Account custom endpoint update
			if (path.endsWith("/custom-endpoint") && method === "POST") {
				const customEndpointHandler = createAccountCustomEndpointUpdateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					customEndpointHandler(req, accountId),
				)(req, url);
			}

			// Account model mappings update
			if (parts.length === 4 && method === "DELETE") {
				const removeHandler = createAccountRemoveHandler(this.context.dbOps);
				return await this.wrapHandler((req) => removeHandler(req, accountId))(
					req,
					url,
				);
			}
		}

		// Payment soft delete: DELETE /api/payments/:id
		if (path.startsWith("/api/payments/") && method === "DELETE") {
			const parts = path.split("/");
			const paymentId = decodeURIComponent(parts[3] ?? "");
			if (parts.length === 4 && paymentId) {
				const deleteHandler = createPaymentDeleteHandler(this.context.dbOps);
				return await this.wrapHandler(() => deleteHandler(paymentId))(req, url);
			}
		}

		// Check for dynamic API key endpoints
		if (path.startsWith("/api/api-keys/")) {
			const parts = path.split("/");
			const keyIdOrName = decodeURIComponent(parts[3]); // Decode URL-encoded IDs/names

			// API key regenerate (mints a new secret, preserves stats)
			if (path.endsWith("/regenerate") && method === "POST") {
				const regenerateHandler = createApiKeyRegenerateHandler(
					this.context.dbOps,
				);
				return await this.wrapHandler((req) =>
					regenerateHandler(req, keyIdOrName),
				)(req, url);
			}

			// API key disable
			if (path.endsWith("/disable") && method === "POST") {
				const disableHandler = createApiKeyDisableHandler(this.context.dbOps);
				return await this.wrapHandler((req) =>
					disableHandler(req, keyIdOrName),
				)(req, url);
			}

			// API key enable
			if (path.endsWith("/enable") && method === "POST") {
				const enableHandler = createApiKeyEnableHandler(this.context.dbOps);
				return await this.wrapHandler((req) => enableHandler(req, keyIdOrName))(
					req,
					url,
				);
			}

			// API key routing pin (set/clear which account or provider-class this key routes to)
			if (path.endsWith("/pin") && method === "PUT") {
				const pinHandler = createApiKeyPinHandler(this.context.dbOps);
				return await this.wrapHandler((req) => pinHandler(req, keyIdOrName))(
					req,
					url,
				);
			}

			// API key rename (change the human-readable label; secret + stats preserved)
			if (path.endsWith("/rename") && method === "POST") {
				const renameHandler = createApiKeyRenameHandler(this.context.dbOps);
				return await this.wrapHandler((req) => renameHandler(req, keyIdOrName))(
					req,
					url,
				);
			}

			// API key delete
			if (parts.length === 4 && method === "DELETE") {
				const deleteHandler = createApiKeyDeleteHandler(this.context.dbOps);
				return await this.wrapHandler((req) => deleteHandler(req, keyIdOrName))(
					req,
					url,
				);
			}
		}

		// Check for Qwen device flow status endpoint
		if (path.startsWith("/api/oauth/qwen/status/") && method === "GET") {
			const parts = path.split("/");
			const sessionId = parts[5];
			if (sessionId) {
				return await this.wrapHandler(() => this.qwenStatusHandler(sessionId))(
					req,
					url,
				);
			}
		}

		// Check for Codex device flow status endpoint
		if (path.startsWith("/api/oauth/codex/status/") && method === "GET") {
			const parts = path.split("/");
			const sessionId = parts[5];
			if (sessionId) {
				return await this.wrapHandler(() => this.codexStatusHandler(sessionId))(
					req,
					url,
				);
			}
		}

		// Check for grok-subscription device flow status endpoint
		if (
			path.startsWith("/api/oauth/grok-subscription/status/") &&
			method === "GET"
		) {
			const parts = path.split("/");
			const sessionId = parts[5];
			if (sessionId) {
				return await this.wrapHandler(() =>
					this.grokSubscriptionStatusHandler(sessionId),
				)(req, url);
			}
		}

		// Check for token health account endpoint
		if (path.startsWith("/api/token-health/account/") && method === "GET") {
			const parts = path.split("/");
			const accountName = decodeURIComponent(parts[4]);
			if (accountName) {
				const accountTokenHealthHandler = createAccountTokenHealthHandler(
					this.context.dbOps,
					accountName,
				);
				return await this.wrapHandler(() => accountTokenHealthHandler())(
					req,
					url,
				);
			}
		}

		// No matching route
		return null;
	}
}
