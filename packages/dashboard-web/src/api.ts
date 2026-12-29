import type { PacingSnapshot } from "@clankermux/core";
import { HttpClient, HttpError } from "@clankermux/http-common";
import type {
	AccountResponse,
	AnalyticsFilterOptionsResponse,
	AnalyticsResponse,
	AnalyticsSection,
	AnthropicBankedResetClaimRequest,
	AnthropicBankedResetClaimResponse,
	AnthropicBankedResetEventResponse,
	CacheEffectivenessResponse,
	CacheKeepaliveHistoryResponse,
	CacheKeepaliveLiveResponse,
	CodexRateLimitResetCreditConsumeResponse,
	CodexResetCreditEventResponse,
	LogEvent,
	MemoryHistoryResponse,
	ModelSubstitutionsResponse,
	PaymentKind,
	PaymentsSummary,
	PoolSizingResponse,
	ProjectRulesGetResponse,
	ProjectRulesSetRequest,
	QuotaDriftResponse,
	RequestPayload,
	RequestResponse,
	RetentionGetResponse,
	RetentionSetRequest,
	RunwayResponse,
	SdkBridgeHealthResponse,
	SdkBridgeTurnView,
	StatsWithErrors,
	StopsHistoryResponse,
	StorageUsageResponse,
	SystemStatusResponse,
	ToolErrorDetailsResponse,
	ToolErrorExampleResponse,
	UsageCeilingCapabilities,
	UsageCeilings,
	UsageHistoryResponse,
	UsageScopedHistoryResponse,
	VoiceSessionsResponse,
	VoiceSummaryResponse,
} from "@clankermux/types";
import { API_LIMITS, API_TIMEOUT } from "./constants";
import { canonicalSections } from "./lib/analytics-sections";
import { redactForLog } from "./lib/log-redaction";
import {
	type RequestQueryParams,
	requestQueryToSearchParams,
} from "./lib/request-filters";

// Re-export types with dashboard-specific aliases for backward compatibility
export type Account = AccountResponse;
export type Stats = StatsWithErrors;
export type LogEntry = LogEvent;
export type RequestSummary = RequestResponse;

// Re-export types directly
export type { RequestPayload, RequestResponse } from "@clankermux/types";

/** Mirrors `ServedModelSubstitutionMode` in @clankermux/config. */
export type ServedModelSubstitutionMode = "off" | "observe" | "enforce";

export interface ModelSubstitutionSettings {
	servedModelSubstitutionMode: ServedModelSubstitutionMode;
	/** Accepted swaps as `sent>served`; enforcement skips these while still reporting them. */
	servedModelSubstitutionExceptions: string[];
}

export interface CacheWarmingResponse {
	mode: "off" | "static" | "dynamic";
	minTokens: number;
	enabled: boolean;
	/** Spend-budget derate factor (the bridge-horizon knob, 0..1). */
	riskFactor: number;
	/** Derived horizon in hours for promoted 1h sessions (riskFactor × hoursPerRiskUnit). */
	bridgeHours: number;
	/** Break-even ceiling on the horizon in hours (riskFactor 1.0). */
	maxBridgeHours: number;
	/** Hours of bridging per 1.0 of riskFactor — server-owned conversion constant. */
	hoursPerRiskUnit: number;
	/** Keepalive refresh cadence (minutes) for promoted 1h slots. */
	refreshMinutes: number;
}

export interface StorageInfoResponse {
	db_bytes: number;
	wal_bytes: number;
	integrity_status: "ok" | "corrupt" | "unchecked" | "running" | "skipped";
	integrity_running_kind: "quick" | "full" | null;
	last_integrity_check_at: string | null;
	last_integrity_error: string | null;
	last_quick_check_at: string | null;
	last_quick_result: "ok" | "corrupt" | null;
	last_quick_attempt_at: string | null;
	last_quick_skip_reason: string | null;
	last_full_check_at: string | null;
	last_full_result: "ok" | "corrupt" | null;
	last_full_attempt_at: string | null;
	last_full_skip_reason: string | null;
	/** No verified full check for 48 h, or none since first observed that long ago. */
	full_check_overdue: boolean;
	first_observed_at: string | null;
	orphan_pages: number | null;
	last_retention_sweep_at: string | null;
	null_account_rows_24h: number;
}

/**
 * Response from `POST /api/storage/integrity/check`: 202 for either kind. The
 * check runs in the background and its result lands in `/api/storage`, which
 * the dashboard polls while `integrity_running_kind` is set.
 */
export type IntegrityCheckResponse = {
	kind: "quick" | "full";
	queued: true;
};

// Token health response interfaces
export interface TokenHealthResponse {
	accountId: string;
	accountName: string;
	provider: string;
	hasRefreshToken: boolean;
	status: "healthy" | "warning" | "critical" | "expired" | "no-refresh-token";
	message: string;
	daysUntilExpiration?: number;
	requiresReauth: boolean;
}

export interface TokenHealthGlobalResponse {
	success: boolean;
	data: {
		accounts: TokenHealthResponse[];
	};
}

export interface TokenHealthAccountResponse {
	success: boolean;
	data: TokenHealthResponse;
}

/**
 * Listeners notified when the server answers 401 to ANY management call.
 *
 * Module-scoped rather than per-component: a signed-out session fails every
 * in-flight request at once, and the app needs to learn it once, not once per
 * failing panel.
 */
const unauthorizedListeners = new Set<() => void>();

/**
 * Per-call options for a sign-in completion.
 *
 * A completion is single-use and consumes its server session, so the client
 * default of one silent retry would re-send it against a session the first
 * attempt already deleted and report a confusing failure for a sign-in that may
 * have succeeded. The ceiling sits above the server's own exchange budget plus
 * account creation, so the server decides when the attempt is over.
 */
const SIGN_IN_COMPLETION = { retries: 0, timeout: 60_000 } as const;

/**
 * Subscribe to "this browser is not signed in". Returns an unsubscribe.
 *
 * The auth gate uses this to switch to the login screen the moment a session
 * expires or is revoked, instead of leaving the operator looking at a page of
 * unrelated error states.
 */
export function onUnauthorized(listener: () => void): () => void {
	unauthorizedListeners.add(listener);
	return () => {
		unauthorizedListeners.delete(listener);
	};
}

function notifyUnauthorized(): void {
	for (const listener of unauthorizedListeners) {
		try {
			listener();
		} catch (error) {
			console.error("Unauthorized listener failed:", error);
		}
	}
}

/**
 * The analytics filter panel as the API layer takes it.
 *
 * The wire names differ from the UI's: the two NULL buckets travel as
 * `accountsNone` / `projectsNone` while the panel state calls them
 * `noAccount` / `noProject`. That translation happens in exactly one place —
 * {@link appendRequestFilterParams} — so every endpoint that honors the panel
 * spells the query string the same way.
 */
export interface AnalyticsRequestFilters {
	/** Account IDs, not display names. */
	accounts?: string[];
	models?: string[];
	/** api_key_id values, not display names. */
	apiKeys?: string[];
	projects?: string[];
	noAccount?: boolean;
	noProject?: boolean;
	status?: "all" | "success" | "error";
}

/**
 * Append the filter panel to a query string, in a fixed parameter order.
 *
 * Order is not cosmetic: the analytics worker caches on the canonicalized
 * parameter set, so two callers spelling one selection differently would be
 * two cache entries for one answer.
 */
function appendRequestFilterParams(
	params: URLSearchParams,
	filters: AnalyticsRequestFilters | undefined,
): void {
	if (filters?.accounts?.length) {
		params.append("accounts", filters.accounts.join(","));
	}
	if (filters?.models?.length) {
		params.append("models", filters.models.join(","));
	}
	if (filters?.apiKeys?.length) {
		params.append("apiKeys", filters.apiKeys.join(","));
	}
	if (filters?.projects?.length) {
		params.append("projects", filters.projects.join(","));
	}
	if (filters?.noAccount) {
		params.append("accountsNone", "true");
	}
	if (filters?.noProject) {
		params.append("projectsNone", "true");
	}
	if (filters?.status && filters.status !== "all") {
		params.append("status", filters.status);
	}
}

/** `GET /api/auth/status`. */
export interface AuthStatus {
	/** A management password is set — the API is gated. */
	configured: boolean;
	/** This browser holds a live session. */
	authenticated: boolean;
}

class API extends HttpClient {
	// Call sites pass whole request bodies, so redaction lives here rather
	// than at each of them.
	private logger = {
		info: (message: string, ...args: unknown[]) => {
			console.log(`[API] ${message}`, ...args.map(redactForLog));
		},
		warn: (message: string, ...args: unknown[]) => {
			console.warn(`[API] ${message}`, ...args.map(redactForLog));
		},
		error: (message: string, ...args: unknown[]) => {
			console.error(`[API] ${message}`, ...args.map(redactForLog));
		},
		debug: (message: string, ...args: unknown[]) => {
			console.debug(`[API] ${message}`, ...args.map(redactForLog));
		},
	};

	constructor() {
		super({
			baseUrl: "",
			defaultHeaders: {
				"Content-Type": "application/json",
			},
			timeout: API_TIMEOUT,
			retries: 1,
			onUnauthorized: notifyUnauthorized,
		});
	}

	/**
	 * Is the management API gated, and does this browser hold a session?
	 *
	 * Public by policy, so it answers even when nothing else will — which is
	 * what makes it usable as the gate's own probe.
	 */
	async getAuthStatus(): Promise<AuthStatus> {
		return this.get<AuthStatus>("/api/auth/status");
	}

	/**
	 * Exchange the management password for a session cookie.
	 *
	 * The cookie is `HttpOnly`, so nothing here ever holds the token; the
	 * browser attaches it to later requests, including both `EventSource`
	 * lanes, without any header work.
	 */
	async login(password: string): Promise<void> {
		await this.post<{ authenticated: boolean }>("/api/auth/login", {
			password,
		});
	}

	/**
	 * Claim the first management password with the one-time setup code the
	 * server printed to its own output.
	 *
	 * Signs the browser in on success, the same way {@link login} does: the
	 * response sets the `HttpOnly` session cookie.
	 */
	async setupPassword(code: string, password: string): Promise<void> {
		await this.post<{ authenticated: boolean }>("/api/auth/setup", {
			code,
			password,
		});
	}

	async logout(): Promise<void> {
		await this.post<{ authenticated: boolean }>("/api/auth/logout", {});
	}

	async getStats(opts?: {
		errorsSinceHours?: number;
	}): Promise<StatsWithErrors> {
		const startTime = Date.now();
		const hours = opts?.errorsSinceHours;
		const url =
			typeof hours === "number" && Number.isFinite(hours) && hours > 0
				? `/api/stats?errorsSinceHours=${hours}`
				: "/api/stats";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<StatsWithErrors>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getAccounts(): Promise<Account[]> {
		const startTime = Date.now();
		const url = "/api/accounts";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<Account[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	/**
	 * Per-API-key quota runway, computed server-side. The response carries the
	 * account evidence it was built from, so this read alone is enough to render
	 * the runway surfaces — they must not be gated on `/api/accounts`.
	 */
	async getRunway(): Promise<RunwayResponse> {
		return this.get<RunwayResponse>("/api/runway");
	}

	/**
	 * Server-computed pacing scan: per-class weekly burn and the 5-hour rollup.
	 *
	 * Read rather than derived in the browser so the page and the desk widget
	 * cannot disagree about whether a pace is sustainable — the thresholds and
	 * the early-window guard behind these figures are policy, not arithmetic a
	 * client should re-implement.
	 */
	async getPacing(): Promise<PacingSnapshot> {
		return this.get<PacingSnapshot>("/api/pacing");
	}

	async initAddAccount(data: {
		name: string;
		mode:
			| "claude-oauth"
			| "console"
			| "zai"
			| "minimax"
			| "anthropic-compatible"
			| "openai-compatible"
			| "kilo"
			| "openrouter"
			| "alibaba-coding-plan"
			| "codex"
			| "qwen"
			| "ollama";
		apiKey?: string;
		priority: number;
		customEndpoint?: string;
	}): Promise<{ authUrl: string; sessionId: string }> {
		const startTime = Date.now();
		const url = "/api/oauth/init";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ authUrl: string; sessionId: string }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async completeAddAccount(data: {
		sessionId: string;
		code: string;
	}): Promise<{ message: string; mode: string }> {
		const startTime = Date.now();
		const url = "/api/oauth/callback";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{
				message: string;
				mode: string;
			}>(url, data);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addZaiAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/zai";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOpenAIAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint: string;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/openai-compatible";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addAlibabaCodingPlanAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/alibaba-coding-plan";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addKiloAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/kilo";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addDevinAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		return this.post("/api/accounts/devin", data);
	}
	async discoverDevinModels(apiKey: string): Promise<{
		models: Array<{
			id: string;
			name: string;
			disabled: boolean;
			disabledReason: string | null;
		}>;
		usage: { planName: string | null; canUseCli: boolean | null };
	}> {
		return this.post("/api/providers/devin/models", { apiKey });
	}
	async startDevinLogin(data: {
		name: string;
		priority: number;
	}): Promise<{ sessionId: string; authUrl: string; expiresAt: number }> {
		return this.post("/api/accounts/devin/login", data);
	}
	async completeDevinLogin(data: {
		sessionId: string;
		code: string;
	}): Promise<{ message: string; account: Account }> {
		return this.post("/api/accounts/devin/login/complete", data);
	}
	async startDevinReauth(data: { accountId: string }): Promise<{
		sessionId: string;
		authUrl: string;
		expiresAt: number;
	}> {
		return this.post("/api/accounts/devin/reauth/start", data);
	}
	async completeDevinReauth(data: {
		sessionId: string;
		code: string;
	}): Promise<{ success: boolean }> {
		return this.post("/api/accounts/devin/reauth/complete", data);
	}
	async reconnectDevinToken(data: {
		accountId: string;
		apiKey: string;
	}): Promise<{ success: boolean }> {
		return this.post("/api/accounts/devin/reauth/token", data);
	}
	async startZaiLogin(data: {
		name: string;
		priority: number;
	}): Promise<{ sessionId: string; authUrl: string; expiresAt: number }> {
		return this.post("/api/accounts/zai/login", data);
	}
	async completeZaiLogin(data: {
		sessionId: string;
		code: string;
	}): Promise<{ message: string; account: Account }> {
		return this.post("/api/accounts/zai/login/complete", data, {
			...SIGN_IN_COMPLETION,
		});
	}
	async startZaiReauth(data: { accountId: string }): Promise<{
		sessionId: string;
		authUrl: string;
		expiresAt: number;
	}> {
		return this.post("/api/accounts/zai/reauth/start", data);
	}
	async completeZaiReauth(data: {
		sessionId: string;
		code: string;
	}): Promise<{ success: boolean }> {
		return this.post("/api/accounts/zai/reauth/complete", data, {
			...SIGN_IN_COMPLETION,
		});
	}
	async addOpenRouterAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/openrouter";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addMinimaxAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/minimax";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addAnthropicCompatibleAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		customEndpoint?: string;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/anthropic-compatible";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOllamaAccount(data: {
		name: string;
		priority: number;
		customEndpoint?: string;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/ollama";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addOllamaCloudAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/ollama-cloud";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addMimoAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
		/** Full regional base URL; omitted lets the provider pick its default. */
		customEndpoint?: string;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/mimo";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async addGrokAccount(data: {
		name: string;
		apiKey: string;
		priority: number;
	}): Promise<{ message: string; account: Account }> {
		const startTime = Date.now();
		const url = "/api/accounts/grok";

		this.logger.debug(`→ POST ${url}`, { data });

		try {
			const response = await this.post<{ message: string; account: Account }>(
				url,
				data,
			);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * DELETE /api/accounts/:id — keyed by the account ID, per the documented
	 * contract. `confirm` is still the account NAME (the "type the name to
	 * delete" UX), which the server checks against the row it resolved by id.
	 */
	async removeAccount(id: string, confirm: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${encodeURIComponent(id)}`;

		this.logger.debug(`→ DELETE ${url}`, { confirm });

		try {
			await this.delete(url, {
				body: JSON.stringify({ confirm }),
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← DELETE ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ DELETE ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async resetStats(): Promise<void> {
		const startTime = Date.now();
		const url = "/api/stats/reset";

		this.logger.debug(`→ POST ${url}`);

		try {
			await this.post(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getLogHistory(): Promise<LogEntry[]> {
		const startTime = Date.now();
		const url = "/api/logs/history";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<LogEntry[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	// SSE streaming requires special handling, keep as-is
	streamLogs(onLog: (log: LogEntry) => void): EventSource {
		const eventSource = new EventSource(`/api/logs/stream`);
		eventSource.addEventListener("message", (event) => {
			try {
				const data = JSON.parse(event.data);
				// Skip non-log messages (like the initial "connected" message)
				if (data.ts && data.level && data.msg) {
					onLog(data as LogEntry);
				}
			} catch (e) {
				console.error("Error parsing log event:", e);
			}
		});
		return eventSource;
	}

	async getRequestPayload(id: string): Promise<RequestPayload> {
		const startTime = Date.now();
		const url = `/api/requests/payload/${encodeURIComponent(id)}`;

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<Omit<RequestPayload, "id">>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return { id, ...response };
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getRequestsSummary(
		limit: number = API_LIMITS.requestsSummary,
		params: RequestQueryParams = {},
	): Promise<RequestSummary[]> {
		const startTime = Date.now();
		const search = requestQueryToSearchParams({ ...params, limit });
		const url = `/api/requests?${search.toString()}`;

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<RequestSummary[]>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	/**
	 * One request by id, or null when nothing has been recorded under it.
	 *
	 * A deep link from Live Activity can name a request outside whatever slice
	 * the list view has loaded — and, because an in-flight request has no
	 * database row until it completes, one that does not exist yet. Both are
	 * ordinary outcomes here, so a miss is null rather than a 404.
	 */
	async getRequestById(id: string): Promise<RequestSummary | null> {
		const rows = await this.getRequestsSummary(1, { id });
		return rows[0] ?? null;
	}

	/**
	 * An SDK bridge turn by its id or by one of its legs' request ids, or null
	 * when neither exists.
	 */
	async getSdkBridgeTurn(id: string): Promise<SdkBridgeTurnView | null> {
		const url = `/api/sdk-bridge-turns/${encodeURIComponent(id)}`;
		try {
			return await this.get<SdkBridgeTurnView>(url);
		} catch (error) {
			if (error instanceof HttpError && error.status === 404) return null;
			this.logger.error(`✗ GET ${url} - ERROR`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	/**
	 * Count requests matching a filter set (no limit/offset). Backs the
	 * "M of N matching requests" total in the filtered request explorer.
	 */
	async getRequestsCount(params: RequestQueryParams = {}): Promise<number> {
		const startTime = Date.now();
		const search = requestQueryToSearchParams(params);
		const qs = search.toString();
		const url = qs ? `/api/requests/count?${qs}` : "/api/requests/count";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{ total: number }>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response.total;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	/**
	 * Options for the analytics filter dropdowns.
	 *
	 * A dedicated endpoint rather than whatever the analytics breakdowns happen
	 * to return: those are truncated to the top N and only cover the tabs the
	 * user has opened, so the long tail was silently unselectable.
	 */
	async getAnalyticsFilterOptions(): Promise<AnalyticsFilterOptionsResponse> {
		return this.get<AnalyticsFilterOptionsResponse>(
			"/api/analytics/filter-options",
		);
	}

	/**
	 * Distinct project names stamped on past requests (sorted server-side).
	 * Feeds the Project filter dropdown in the request explorer.
	 */
	async getRequestProjects(): Promise<string[]> {
		return this.get<string[]>("/api/requests/projects");
	}

	/**
	 * Fetch analytics.
	 *
	 * `sections` scopes the server to the query phases the caller actually
	 * renders; omit it to compute everything (the pre-sections behaviour). An
	 * EMPTY array is rejected rather than dropped, because dropping it would
	 * silently mean "compute every section" — the most expensive possible
	 * fallback for a caller that meant to ask for nothing.
	 */
	async getAnalytics(
		range = "24h",
		filters?: AnalyticsRequestFilters,
		mode: "normal" | "cumulative" = "normal",
		modelBreakdown?: boolean,
		sections?: readonly AnalyticsSection[],
	): Promise<AnalyticsResponse> {
		if (sections && sections.length === 0) {
			throw new Error(
				"getAnalytics: `sections` was an empty array. Pass undefined to request every section.",
			);
		}
		const params = new URLSearchParams({ range });
		if (sections) {
			params.append("sections", canonicalSections(sections).join(","));
		}

		appendRequestFilterParams(params, filters);
		if (mode === "cumulative") {
			params.append("mode", "cumulative");
		}
		if (modelBreakdown) {
			params.append("modelBreakdown", "true");
		}

		const queryString = params.toString();
		const url = `/api/analytics?${queryString}`;

		this.logger.info(`Fetching analytics data: ${url}`, {
			range,
			filters,
			mode,
			modelBreakdown,
			sections,
			timestamp: new Date().toISOString(),
		});

		const startTime = Date.now();

		try {
			const response = await this.get<AnalyticsResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.info(`Analytics data fetched successfully (${duration}ms)`, {
				dataPoints: Array.isArray(response)
					? response.length
					: "single response",
				url,
				timestamp: new Date().toISOString(),
			});
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(
				`Failed to fetch analytics data: ${error instanceof Error ? error.message : String(error)} (${duration}ms)`,
				{
					url,
					range,
					filters,
					mode,
					modelBreakdown,
					errorDetails: error,
					timestamp: new Date().toISOString(),
				},
			);

			// Log additional context for 401 errors
			if (error instanceof HttpError && error.status === 401) {
				this.logger.error(`Authentication failed for analytics request`, {
					url,
					error: error.message,
					status: error.status,
					timestamp: new Date().toISOString(),
				});
			}

			throw error;
		}
	}

	// Per-account utilization series + pool aggregate for the Limits-tab
	// sawtooth chart. Backed by the direct (non-worker) usage-history handler.
	async getUsageHistory(range: string): Promise<UsageHistoryResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/usage-history?range=${encodeURIComponent(range)}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<UsageHistoryResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Per-model-family weekly windows for the Limits-tab family panels. One
	// response carries every recorded family, so the panel list itself comes
	// from this read rather than having to name a family up front.
	async getUsageScopedHistory(
		range: string,
	): Promise<UsageScopedHistoryResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/usage-scoped-history?range=${encodeURIComponent(range)}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<UsageScopedHistoryResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Account-weeks consumed per completed weekly cycle. Takes no parameters:
	// the lookback is fixed and the unit is a completed cycle, so there is no
	// range axis to pass.
	async getPoolSizing(): Promise<PoolSizingResponse> {
		const startTime = Date.now();
		const url = "/api/analytics/pool-sizing";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<PoolSizingResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async getToolErrors(
		selection: {
			tool: string;
			range: string;
			to: number;
			sampleId?: number;
			offset?: number;
		},
		filters?: AnalyticsRequestFilters,
	): Promise<ToolErrorDetailsResponse> {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(selection))
			if (value !== undefined) params.set(key, String(value));
		appendRequestFilterParams(params, filters);
		return this.get<ToolErrorDetailsResponse>(
			`/api/analytics/tool-errors?${params}`,
			{ timeout: 70_000 },
		);
	}
	async getToolErrorExample(
		selection: {
			tool: string;
			range: string;
			to: number;
			sampleId: number;
			requestId: string;
		},
		filters?: AnalyticsRequestFilters,
	): Promise<ToolErrorExampleResponse> {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(selection))
			params.set(key, String(value));
		appendRequestFilterParams(params, filters);
		return this.get<ToolErrorExampleResponse>(
			`/api/analytics/tool-errors/example?${params}`,
		);
	}

	// How often requests were actually blocked in the range, by cause, plus how
	// many accounts were eligible per request. Range-scoped like the other
	// history reads, and filter-scoped like the analytics reads: the card sits
	// on a tab with a filter panel, so it answers for the same selection as the
	// panels around it.
	// Where a provider answered as a model other than the one it was sent.
	// Range-scoped but NOT filter-scoped: the standard request filters key on
	// the final request's account and model, and the substituting attempt is by
	// design not that attempt — a sibling serves it — so filtering by account
	// would hide the substitution on the very account it happened to.
	async getModelSubstitutions(
		range: string,
	): Promise<ModelSubstitutionsResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/model-substitutions?${new URLSearchParams({ range }).toString()}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<ModelSubstitutionsResponse>(url);
			this.logger.debug(`← GET ${url} - 200 (${Date.now() - startTime}ms)`);
			return response;
		} catch (error) {
			this.logger.debug(`← GET ${url} - failed (${Date.now() - startTime}ms)`);
			throw error;
		}
	}

	/** Realtime voice sessions, newest first. `before` is a `nextBefore` cursor. */
	async getVoiceSessions(
		opts: { limit?: number; before?: string | null } = {},
	): Promise<VoiceSessionsResponse> {
		const startTime = Date.now();
		const params = new URLSearchParams();
		if (opts.limit !== undefined) params.set("limit", String(opts.limit));
		if (opts.before) params.set("before", opts.before);
		const query = params.toString();
		const url = `/api/voice/sessions${query ? `?${query}` : ""}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<VoiceSessionsResponse>(url);
			this.logger.debug(`← GET ${url} - 200 (${Date.now() - startTime}ms)`);
			return response;
		} catch (error) {
			this.logger.debug(`← GET ${url} - failed (${Date.now() - startTime}ms)`);
			throw error;
		}
	}

	/** Per-account voice totals over sessions started in the last `days` days. */
	async getVoiceSummary(days: number): Promise<VoiceSummaryResponse> {
		const startTime = Date.now();
		const url = `/api/voice/summary?${new URLSearchParams({ days: String(days) }).toString()}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<VoiceSummaryResponse>(url);
			this.logger.debug(`← GET ${url} - 200 (${Date.now() - startTime}ms)`);
			return response;
		} catch (error) {
			this.logger.debug(`← GET ${url} - failed (${Date.now() - startTime}ms)`);
			throw error;
		}
	}

	async getSdkBridgeHealth(range: string): Promise<SdkBridgeHealthResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/sdk-bridge-health?${new URLSearchParams({ range }).toString()}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<SdkBridgeHealthResponse>(url);
			this.logger.debug(`← GET ${url} - 200 (${Date.now() - startTime}ms)`);
			return response;
		} catch (error) {
			this.logger.debug(`← GET ${url} - failed (${Date.now() - startTime}ms)`);
			throw error;
		}
	}

	async getStopsHistory(
		range: string,
		filters?: AnalyticsRequestFilters,
	): Promise<StopsHistoryResponse> {
		const startTime = Date.now();
		const params = new URLSearchParams({ range });
		appendRequestFilterParams(params, filters);
		const url = `/api/analytics/stops-history?${params.toString()}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<StopsHistoryResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Precomputed quota-drift analysis for the Analytics "Quota" tab. Takes no
	// params: the pass fits the whole retained history, so there is no range to
	// pass, and `status: "computing"` is a normal answer before the first pass.
	async getQuotaDrift(): Promise<QuotaDriftResponse> {
		const startTime = Date.now();
		const url = "/api/analytics/quota-drift";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<QuotaDriftResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Process memory footprint (RSS + JS heap) time-series for the System Health
	// "Memory Usage" chart. Backed by the direct (non-worker) memory-history handler.
	async getMemoryHistory(range: string): Promise<MemoryHistoryResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/memory-history?range=${encodeURIComponent(range)}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<MemoryHistoryResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Spend/plan-value summary for the payments ledger (Overview spend band +
	// Usage-tab cost panels). `currentMonth`/amortized fields are
	// range-independent; the `range` block follows the selector.
	async getPaymentsSummary(range: string): Promise<PaymentsSummary> {
		const startTime = Date.now();
		const url = `/api/payments/summary?range=${encodeURIComponent(range)}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<PaymentsSummary>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Manual ledger entry (subscription renewal or usage-credit purchase).
	async createPayment(input: {
		accountId: string;
		kind: PaymentKind;
		paidDate: string;
		amountUsd: number;
		notes?: string;
	}): Promise<void> {
		const startTime = Date.now();
		const url = "/api/payments";
		this.logger.debug(`→ POST ${url}`, { input });
		try {
			await this.post(url, input);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 201 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	// Soft-delete a ledger entry.
	async deletePayment(id: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/payments/${encodeURIComponent(id)}`;
		this.logger.debug(`→ DELETE ${url}`);
		try {
			await this.delete(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← DELETE ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ DELETE ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async setAccountDisabled(
		accountId: string,
		disabled: boolean,
	): Promise<{ recheckError: string | null }> {
		return this.post(
			`/api/accounts/${accountId}/${disabled ? "disable" : "enable"}`,
		);
	}

	async pauseAccount(accountId: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/pause`;

		this.logger.debug(`→ POST ${url}`);

		try {
			await this.post(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async resumeAccount(accountId: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/resume`;

		this.logger.debug(`→ POST ${url}`);

		try {
			await this.post(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async resetStickiness(accountId: string): Promise<{
		success: boolean;
		message: string;
		cleared: number;
	}> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/reset-stickiness`;

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				cleared: number;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async forceResetRateLimit(accountId: string): Promise<{
		success: boolean;
		message: string;
		usagePollTriggered: boolean;
	}> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/force-reset-rate-limit`;

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				usagePollTriggered: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async refreshUsage(accountId: string): Promise<{
		success: boolean;
		message: string;
		pollingRestarted: boolean;
	}> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/refresh-usage`;

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				pollingRestarted: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async renameAccount(
		accountId: string,
		newName: string,
	): Promise<{ newName: string }> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/rename`;

		this.logger.debug(`→ POST ${url}`, { newName });

		try {
			const response = await this.post<{
				success: boolean;
				message: string;
				newName: string;
			}>(url, { name: newName });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return { newName: response.newName };
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountPriority(
		accountId: string,
		priority: number,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/priority`;

		this.logger.debug(`→ POST ${url}`, { priority });

		try {
			await this.post(url, { priority });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountRenewal(
		accountId: string,
		renewalAnchor: string | null,
		renewalCadence: "monthly" | "yearly" | "none",
		renewalPriceUsd: number | null = null,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/renewal`;

		this.logger.debug(`→ POST ${url}`, {
			renewalAnchor,
			renewalCadence,
			renewalPriceUsd,
		});

		try {
			await this.post(url, { renewalAnchor, renewalCadence, renewalPriceUsd });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/**
	 * Withdraw the operator's renewal decision so the server's estimate takes
	 * over again. Distinct from `updateAccountRenewal(id, null, ...)`, which
	 * records "no date" as a decision of its own.
	 */
	async updateAccountRenewalToAutomatic(accountId: string): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/renewal`;

		this.logger.debug(`→ POST ${url}`, { renewalTracking: "automatic" });

		try {
			await this.post(url, { renewalTracking: "automatic" });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountAutoFallback(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/auto-fallback`;

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, {
				enabled: enabled ? 1 : 0,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountAutoRefresh(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/auto-refresh`;

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, {
				enabled: enabled ? 1 : 0,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountBillingType(
		accountId: string,
		billingType: "plan" | "api" | "auto",
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/billing-type`;

		this.logger.debug(`→ POST ${url}`, { billingType });

		try {
			await this.post(url, { billingType });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountAutoPauseOnOverage(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/auto-pause-on-overage`;

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			await this.post(url, {
				enabled: enabled ? 1 : 0,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountCustomEndpoint(
		accountId: string,
		customEndpoint: string | null,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/custom-endpoint`;

		this.logger.debug(`→ POST ${url}`, { customEndpoint });

		try {
			await this.post(url, {
				customEndpoint,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	async updateAccountNotes(
		accountId: string,
		notes: string | null,
	): Promise<void> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/notes`;

		this.logger.debug(`→ POST ${url}`, { notes });

		try {
			await this.post(url, {
				notes,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	/** Set both usage ceilings at once; null clears one. */
	async updateAccountUsageCeiling(
		accountId: string,
		ceilings: UsageCeilings,
	): Promise<{
		usageCeilings: UsageCeilings;
		usageCeilingCapabilities: UsageCeilingCapabilities;
	}> {
		const startTime = Date.now();
		const url = `/api/accounts/${accountId}/usage-ceiling`;

		this.logger.debug(`→ POST ${url}`, ceilings);

		try {
			const response = await this.post<{
				usageCeilings: UsageCeilings;
				usageCeilingCapabilities: UsageCeilingCapabilities;
			}>(url, {
				fiveHourPct: ceilings.fiveHourPct,
				weeklyPct: ceilings.weeklyPct,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			if (error instanceof HttpError) {
				throw new Error(error.message);
			}
			throw error;
		}
	}

	// Retention settings. The shapes are the SHARED types — re-declaring them
	// inline here would let a server-side field rename pass typecheck with the
	// client silently disagreeing.
	async getRetention(): Promise<RetentionGetResponse> {
		const startTime = Date.now();
		const url = "/api/config/retention";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<RetentionGetResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setRetention(partial: RetentionSetRequest): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/retention";

		this.logger.debug(`→ POST ${url}`, { partial });

		try {
			await this.post(url, partial);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getCacheWarming(): Promise<CacheWarmingResponse> {
		const startTime = Date.now();
		const url = "/api/config/cache-warming";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<CacheWarmingResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getServedModelSubstitutionMode(): Promise<ModelSubstitutionSettings> {
		return this.get("/api/config/model-substitution");
	}

	async setServedModelSubstitutionMode(body: {
		mode?: ServedModelSubstitutionMode;
		exceptions?: string[];
	}): Promise<ModelSubstitutionSettings> {
		return this.post("/api/config/model-substitution", body);
	}

	async setCacheWarming(body: {
		mode?: "off" | "static" | "dynamic";
		minTokens?: number;
		bridgeHours?: number;
		riskFactor?: number;
	}): Promise<CacheWarmingResponse> {
		const startTime = Date.now();
		const url = "/api/config/cache-warming";

		this.logger.debug(`→ POST ${url}`, { body });

		try {
			const response = await this.post<CacheWarmingResponse>(url, body);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	// Live cache-keepalive bridge gauges + cumulative counters for
	// the Analytics-tab "Cache Keep-Alive" panel. Read straight off the proxy
	// singletons on the main thread (fast).
	async getCacheKeepalive(): Promise<CacheKeepaliveLiveResponse> {
		const startTime = Date.now();
		const url = "/api/analytics/cache-keepalive";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<CacheKeepaliveLiveResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Bucketed cache-keepalive history (per-bucket deltas for counters,
	// peak-per-bucket for gauges) for the "Cache Keep-Alive" chart. Backed by the
	// cache_keepalive_snapshots table; mirrors getMemoryHistory.
	async getCacheKeepaliveHistory(
		range: string,
	): Promise<CacheKeepaliveHistoryResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/cache-keepalive-history?range=${encodeURIComponent(range)}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<CacheKeepaliveHistoryResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	// Cache-warming EFFECTIVENESS report — a per-range summary that answers "did
	// keeping caches warm actually reduce quota pressure?" by joining the bridge
	// ledger, real work volume, and per-account quota peaks over the window.
	// Mirrors getCacheKeepaliveHistory.
	async getCacheEffectiveness(
		range: string,
	): Promise<CacheEffectivenessResponse> {
		const startTime = Date.now();
		const url = `/api/analytics/cache-effectiveness?range=${encodeURIComponent(range)}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<CacheEffectivenessResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async getUsageThrottling(): Promise<{
		fiveHourEnabled: boolean;
		weeklyEnabled: boolean;
	}> {
		const startTime = Date.now();
		const url = "/api/config/usage-throttling";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{
				fiveHourEnabled: boolean;
				weeklyEnabled: boolean;
			}>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setUsageThrottling(settings: {
		fiveHourEnabled: boolean;
		weeklyEnabled: boolean;
	}): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/usage-throttling";

		this.logger.debug(`→ POST ${url}`, settings);

		try {
			await this.post(url, settings);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getClaudeCodeCacheTtl(): Promise<{ enabled: boolean }> {
		const startTime = Date.now();
		const url = "/api/config/claude-code-cache-ttl";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<{ enabled: boolean }>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async setClaudeCodeCacheTtl(enabled: boolean): Promise<{ enabled: boolean }> {
		const startTime = Date.now();
		const url = "/api/config/claude-code-cache-ttl";

		this.logger.debug(`→ POST ${url}`, { enabled });

		try {
			const response = await this.post<{ enabled: boolean }>(url, {
				enabled,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async getProjectRules(): Promise<ProjectRulesGetResponse> {
		const startTime = Date.now();
		const url = "/api/config/project-rules";

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<ProjectRulesGetResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	/**
	 * Replaces BOTH lists. Rejects when the write failed, which is what tells
	 * the form whether the operator's draft may be cleared.
	 */
	async setProjectRules(rules: ProjectRulesSetRequest): Promise<void> {
		const startTime = Date.now();
		const url = "/api/config/project-rules";

		this.logger.debug(`→ POST ${url}`, rules);

		try {
			await this.post(url, rules);
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	async cleanupNow(): Promise<{
		removedRequests: number;
		removedPayloads: number;
		payloadCutoffIso: string | null;
		requestCutoffIso: string;
	}> {
		const startTime = Date.now();
		const url = "/api/maintenance/cleanup";

		this.logger.debug(`→ POST ${url}`);

		try {
			const response = await this.post<{
				removedRequests: number;
				removedPayloads: number;
				payloadCutoffIso: string | null;
				requestCutoffIso: string;
			}>(url, undefined, { timeout: 10 * 60 * 1000 });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			throw error;
		}
	}

	// Helper method for token health API calls to reduce code duplication
	private async tokenHealthRequest<T>(
		url: string,
		_description: string,
		signal?: AbortSignal,
	): Promise<T> {
		const startTime = Date.now();

		this.logger.debug(`→ GET ${url}`);

		try {
			const response = await this.get<T>(url, { signal });
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			if (!signal?.aborted) {
				this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
			throw error;
		}
	}

	async getTokenHealth(
		signal?: AbortSignal,
	): Promise<TokenHealthGlobalResponse> {
		const url = "/api/token-health";
		return this.tokenHealthRequest<TokenHealthGlobalResponse>(
			url,
			"token health",
			signal,
		);
	}

	async getAccountTokenHealth(
		accountName: string,
		signal?: AbortSignal,
	): Promise<TokenHealthAccountResponse> {
		const url = `/api/token-health/account/${accountName}`;
		return this.tokenHealthRequest<TokenHealthAccountResponse>(
			url,
			"account token health",
			signal,
		);
	}

	async initCodexDeviceFlow(data: { name: string; priority: number }): Promise<{
		sessionId: string;
		verificationUrl: string;
		userCode: string;
	}> {
		const url = "/api/oauth/codex/init";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{
				sessionId: string;
				verificationUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getCodexAuthStatus(
		sessionId: string,
	): Promise<{ status: "pending" | "complete" | "error"; error?: string }> {
		const url = `/api/oauth/codex/status/${sessionId}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				status: "pending" | "complete" | "error";
				error?: string;
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initQwenDeviceFlow(data: {
		name: string;
		priority: number;
	}): Promise<{ sessionId: string; authUrl: string; userCode: string }> {
		const url = "/api/oauth/qwen/init";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initQwenReauth(data: {
		accountId: string;
	}): Promise<{ sessionId: string; authUrl: string; userCode: string }> {
		const url = "/api/oauth/qwen/reauth";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initGrokSubscriptionDeviceFlow(data: {
		name: string;
		priority: number;
	}): Promise<{ sessionId: string; authUrl: string; userCode: string }> {
		const url = "/api/oauth/grok-subscription/init";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initGrokSubscriptionReauth(data: {
		accountId: string;
	}): Promise<{ sessionId: string; authUrl: string; userCode: string }> {
		const url = "/api/oauth/grok-subscription/reauth";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{
				sessionId: string;
				authUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initCodexReauth(data: { accountId: string }): Promise<{
		sessionId: string;
		verificationUrl: string;
		userCode: string;
	}> {
		const url = "/api/oauth/codex/reauth";
		this.logger.debug(`→ POST ${url}`, { data });
		try {
			const response = await this.post<{
				sessionId: string;
				verificationUrl: string;
				userCode: string;
			}>(url, data);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async initAnthropicReauth(
		accountId: string,
	): Promise<{ authUrl: string; sessionId: string }> {
		const url = "/api/oauth/anthropic/reauth/init";
		this.logger.debug(`→ POST ${url}`, { accountId });
		try {
			const response = await this.post<{ authUrl: string; sessionId: string }>(
				url,
				{ accountId },
			);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async completeAnthropicReauth(
		sessionId: string,
		code: string,
	): Promise<{ success: boolean; message: string }> {
		const url = "/api/oauth/anthropic/reauth/callback";
		this.logger.debug(`→ POST ${url}`, { sessionId });
		try {
			const response = await this.post<{ success: boolean; message: string }>(
				url,
				{ sessionId, code },
			);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountPeakHoursPause(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		await this.post(`/api/accounts/${accountId}/peak-hours-pause`, {
			enabled: enabled ? 1 : 0,
		});
	}

	async updateAccountAutoApplyResetCredits(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const url = `/api/accounts/${accountId}/rate-limit-reset-credits/auto-apply`;
		this.logger.debug(`→ POST ${url}`, { enabled });
		try {
			await this.post(url, { enabled: enabled ? 1 : 0 });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountFastMode(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const url = `/api/accounts/${accountId}/fast-mode`;
		this.logger.debug(`→ POST ${url}`, { enabled });
		try {
			await this.post(url, { enabled: enabled ? 1 : 0 });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountVoiceEnabled(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const url = `/api/accounts/${accountId}/voice`;
		this.logger.debug(`→ POST ${url}`, { enabled });
		try {
			await this.post(url, { enabled: enabled ? 1 : 0 });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountAutoApplyResetOnWeeklyLimit(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const url = `/api/accounts/${accountId}/rate-limit-reset-credits/auto-apply-on-weekly-limit`;
		this.logger.debug(`→ POST ${url}`, { enabled });
		try {
			await this.post(url, { enabled: enabled ? 1 : 0 });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	/**
	 * Consume one earned Codex usage-limit reset credit. No creditId is sent —
	 * OpenAI picks the next available credit. Callers own `idempotencyKey` and
	 * must reuse the same key when retrying the same logical attempt.
	 */
	async consumeAccountResetCredit(
		accountId: string,
		idempotencyKey: string,
	): Promise<CodexRateLimitResetCreditConsumeResponse> {
		const url = `/api/accounts/${accountId}/rate-limit-reset-credits/consume`;
		this.logger.debug(`→ POST ${url}`);
		try {
			const response =
				await this.post<CodexRateLimitResetCreditConsumeResponse>(url, {
					idempotencyKey,
				});
			this.logger.debug(`← POST ${url} - 200`, { outcome: response.outcome });
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getAccountResetCreditEvents(
		accountId: string,
		limit?: number,
	): Promise<CodexResetCreditEventResponse[]> {
		const url = `/api/accounts/${accountId}/rate-limit-reset-credits/events${
			typeof limit === "number" ? `?limit=${limit}` : ""
		}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				events: CodexResetCreditEventResponse[];
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response.events;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountAutoApplyBankedResets(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const url = `/api/accounts/${accountId}/banked-resets/auto-apply`;
		this.logger.debug(`→ POST ${url}`, { enabled });
		try {
			await this.post(url, { enabled: enabled ? 1 : 0 });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async updateAccountAutoApplyBankedResetOnWeeklyLimit(
		accountId: string,
		enabled: boolean,
	): Promise<void> {
		const url = `/api/accounts/${accountId}/banked-resets/auto-apply-on-weekly-limit`;
		this.logger.debug(`→ POST ${url}`, { enabled });
		try {
			await this.post(url, { enabled: enabled ? 1 : 0 });
			this.logger.debug(`← POST ${url} - 200`);
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	/**
	 * Claim one Anthropic banked reset. Callers own `requestId` and must reuse it
	 * while the claim is unconfirmed (a network failure, a 5xx, or a `pending`
	 * status). An `HttpError` is rethrown as-is so the caller can tell a
	 * rejection (4xx) from a failure whose outcome is unknown.
	 */
	async claimAccountBankedReset(
		accountId: string,
		request: Pick<AnthropicBankedResetClaimRequest, "grantId" | "requestId">,
	): Promise<AnthropicBankedResetClaimResponse> {
		const url = `/api/accounts/${accountId}/banked-resets/claim`;
		this.logger.debug(`→ POST ${url}`, { grantId: request.grantId });
		try {
			const response = await this.post<AnthropicBankedResetClaimResponse>(url, {
				grantId: request.grantId,
				requestId: request.requestId,
			});
			this.logger.debug(`← POST ${url} - 200`, { status: response.status });
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			throw error;
		}
	}

	/** Force a banked-reset status read; the accounts list serves the result. */
	async refreshAccountBankedResets(
		accountId: string,
	): Promise<{ success: boolean; message: string }> {
		const url = `/api/accounts/${accountId}/banked-resets/refresh`;
		this.logger.debug(`→ POST ${url}`);
		try {
			const response = await this.post<{ success: boolean; message: string }>(
				url,
				{},
			);
			this.logger.debug(`← POST ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ POST ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getAccountBankedResetEvents(
		accountId: string,
		limit?: number,
	): Promise<AnthropicBankedResetEventResponse[]> {
		const url = `/api/accounts/${accountId}/banked-resets/events${
			typeof limit === "number" ? `?limit=${limit}` : ""
		}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				events: AnthropicBankedResetEventResponse[];
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response.events;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getQwenAuthStatus(
		sessionId: string,
	): Promise<{ status: "pending" | "complete" | "error"; error?: string }> {
		const url = `/api/oauth/qwen/status/${sessionId}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				status: "pending" | "complete" | "error";
				error?: string;
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response;
		} catch (error) {
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	/**
	 * Poll one device-login session.
	 *
	 * `expired` is this client's own fourth status, not one the server sends:
	 * the session store drops a settled session ten minutes later and answers
	 * 404 from then on. That is a settled outcome the caller has to stop
	 * polling on, so it is reported as a status rather than as the thrown
	 * error a transient network failure produces.
	 */
	async getGrokSubscriptionAuthStatus(sessionId: string): Promise<{
		status: "pending" | "complete" | "error" | "expired";
		error?: string;
	}> {
		const url = `/api/oauth/grok-subscription/status/${sessionId}`;
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<{
				status: "pending" | "complete" | "error";
				error?: string;
			}>(url);
			this.logger.debug(`← GET ${url} - 200`);
			return response;
		} catch (error) {
			if (error instanceof HttpError && error.status === 404) {
				this.logger.debug(`← GET ${url} - 404`);
				return { status: "expired" };
			}
			this.logger.error(`✗ GET ${url} - ERROR`, { error });
			if (error instanceof HttpError) throw new Error(error.message);
			throw error;
		}
	}

	async getStorageInfo(): Promise<StorageInfoResponse> {
		const startTime = Date.now();
		const url = "/api/storage";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<StorageInfoResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async getStorageUsage(): Promise<StorageUsageResponse> {
		const startTime = Date.now();
		const url = "/api/storage/usage";
		this.logger.debug(`→ GET ${url}`);
		try {
			// The server computes per-table byte sums via full-table scans (then
			// caches for a few minutes), so allow a generous timeout on the first,
			// uncached read of a large database.
			const response = await this.get<StorageUsageResponse>(url, {
				timeout: 60_000,
			});
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async getSystemStatus(): Promise<SystemStatusResponse> {
		const startTime = Date.now();
		const url = "/api/system/status";
		this.logger.debug(`→ GET ${url}`);
		try {
			const response = await this.get<SystemStatusResponse>(url);
			const duration = Date.now() - startTime;
			this.logger.debug(`← GET ${url} - 200 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ GET ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}

	async triggerIntegrityCheck(
		kind: "quick" | "full",
	): Promise<IntegrityCheckResponse> {
		const startTime = Date.now();
		const url = "/api/storage/integrity/check";
		this.logger.debug(`→ POST ${url}`, { kind });
		try {
			const response = await this.post<IntegrityCheckResponse>(url, { kind });
			const duration = Date.now() - startTime;
			this.logger.debug(`← POST ${url} - 202 (${duration}ms)`);
			return response;
		} catch (error) {
			const duration = Date.now() - startTime;
			this.logger.error(`✗ POST ${url} - ERROR (${duration}ms)`, {
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}
}

export const api = new API();
