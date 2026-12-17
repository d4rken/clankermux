import type { RateLimitReason } from "./account";
import type { RequestAffinityScope } from "./api";
import type { CostCoverage } from "./request-cost";

/** Whether a given integrity probe is a fast page-structure check or the
 *  slower full check (page structure + index/table cross-checks + foreign
 *  keys). */
export type IntegrityCheckKind = "quick" | "full";

/**
 * Cached integrity status. The `status` collapses both probes into a single
 * surface, but each probe's own most-recent result is preserved so a quick
 * `ok` cannot mask a previously-detected full `corrupt`.
 *
 * Verified-verdict vs. attempted split: `last{Quick,Full}Result` /
 * `last{Quick,Full}CheckAt` / `last{Quick,Full}Error` record only a *verified
 * PRAGMA verdict* ("ok" or "corrupt") — i.e. a probe that actually completed
 * and returned a real answer. `last{Quick,Full}AttemptAt` /
 * `last{Quick,Full}SkipReason` record the most recent *attempt* including one
 * that could not complete. A timeout, worker exception, or size-skip does NOT
 * overwrite the last verified verdict — it only stamps the attempt + skip
 * reason and (when nothing is corrupt) collapses `status` to `skipped`.
 *
 * In-flight signal: a probe being in flight is conveyed by `runningKind !==
 * null`, NOT by a collapsed `status` value — `status` always reflects the last
 * settled outcome so a sticky `corrupt` (and its banner) is never hidden while
 * a recheck runs. `"running"` remains in the union for backward compatibility
 * but is never assigned; consumers should test `runningKind` for in-flight.
 *
 * Status semantics:
 *  - `unchecked`: no probe has produced a verified verdict yet (fresh
 *    database before its first daily check).
 *  - `running`: legacy/never-emitted — see the in-flight note above.
 *  - `ok`: the last-known quick and/or full *verified* result is "ok".
 *  - `corrupt`: at least one of the last-known *verified* probes returned
 *    non-"ok". A subsequent quick `ok` clears quick-only corruption but does
 *    NOT clear a full `corrupt`; only another full `ok` does that. A `skipped`
 *    attempt never clears a corrupt verdict.
 *  - `skipped`: the most recent attempt of some kind could NOT complete
 *    (timeout / worker error / size-skip) and nothing is currently corrupt.
 *    The last verified verdict is preserved in the per-kind Result fields; the
 *    surface stays amber (not red, not green) until a probe completes again.
 */
export interface IntegrityStatus {
	status: "ok" | "corrupt" | "unchecked" | "running" | "skipped";
	/** Which kind of probe is currently in flight; null when none. This is the
	 *  authoritative in-flight signal (`status` is never set to "running"). */
	runningKind: IntegrityCheckKind | null;
	/** Last completed probe of either kind (verified verdict), ms epoch. */
	lastCheckAt: number | null;
	/** Combined error message if status is "corrupt"; null otherwise. */
	lastError: string | null;
	/** Most recent quick_check VERIFIED result (unaffected by a skip). */
	lastQuickCheckAt: number | null;
	lastQuickResult: "ok" | "corrupt" | null;
	lastQuickError: string | null;
	/** Last quick attempt incl. skipped, ms epoch. */
	lastQuickAttemptAt: number | null;
	/** Reason the most recent quick attempt was skipped; null on a real verdict. */
	lastQuickSkipReason: string | null;
	/** Most recent full integrity_check + foreign_key_check VERIFIED result. */
	lastFullCheckAt: number | null;
	lastFullResult: "ok" | "corrupt" | null;
	lastFullError: string | null;
	/** Last full attempt incl. skipped, ms epoch. */
	lastFullAttemptAt: number | null;
	/** Reason the most recent full attempt was skipped; null on a real verdict. */
	lastFullSkipReason: string | null;
}

/**
 * Live "Active Sessions" gauge: distinct client sessions (request_routing
 * affinity_key_hash) that made a routed request within the trailing
 * ACTIVE_SESSION_WINDOW_MS. Split by affinity scope.
 *
 * The scope buckets are disjoint by construction — the affinity scope is
 * embedded in the pre-hash key (see SessionStrategy.getAffinityKey), so a given hash only
 * ever appears under one scope — but `total` is computed independently server-
 * side (COUNT(DISTINCT) across all scopes) so it stays correct even if a future
 * scope value is added without updating every consumer.
 */
export interface ActiveSessionCounts {
	/** Lookback window (ms) used to compute this snapshot, echoed from the
	 *  server so the frontend never has to duplicate ACTIVE_SESSION_WINDOW_MS. */
	windowMs: number;
	/** Sessions pinned by a Claude Code session id (affinity_scope='claude_session'). */
	claude: number;
	/** Sessions pinned by a Codex thread id (affinity_scope='codex_thread'). */
	codex: number;
	/** Sessions pinned by another client's own session id
	 *  (affinity_scope='client_session'). */
	client: number;
	/** Sessions pinned only by project label (affinity_scope='project') — a
	 *  fallback when no client session identifier was present, so it can't
	 *  be attributed to any client. Surfaced separately, never merged. */
	other: number;
	/** Distinct sessions across ALL scopes in the window. */
	total: number;
}

// Stats types
export interface Stats {
	totalRequests: number;
	successRate: number;
	activeAccounts: number;
	avgResponseTime: number;
	totalTokens: number;
	totalCostUsd: number;
	avgTokensPerSecond: number | null;
	// Live active-sessions gauge. Optional because an older server may not
	// populate it — consumers should treat absence as undefined.
	activeSessions?: ActiveSessionCounts;
}

export interface StatsResponse {
	totalRequests: number;
	successRate: number;
	activeAccounts: number;
	avgResponseTime: number;
	totalTokens: number;
	totalCostUsd: number;
	avgTokensPerSecond: number | null;
	// Live active-sessions gauge. Optional because an older server may not
	// populate it — consumers should treat absence as undefined.
	activeSessions?: ActiveSessionCounts;
}

export interface RecentErrorGroup {
	errorCode: string; // raw value from requests.error_message
	accountId: string | null; // null when unauthenticated
	accountName: string | null; // null when account deleted
	provider: string | null; // owning account's provider, null when account deleted
	occurrenceCount: number;
	latestTimestamp: number; // ms epoch
	firstTimestamp: number; // ms epoch
	latestRequestId: string;
	model: string | null;
	statusCode: number | null;
	path: string | null;
	failoverAttempts: number;
	rateLimitedUntil: number | null; // from accounts table, ms epoch
	rateLimitedReason: RateLimitReason | null;
	rateLimitedAt: number | null;
}

export interface StatsWithErrors extends Stats {
	recentErrors: RecentErrorGroup[];
}

// Analytics types
export interface TimePoint {
	ts: number; // period start (ms)
	model?: string; // Optional model name for per-model time series
	requests: number;
	tokens: number;
	costUsd: number;
	planCostUsd: number;
	apiCostUsd: number;
	successRate: number; // 0-100
	errorRate: number; // 0-100
	cacheHitRate: number; // 0-100
	avgResponseTime: number; // ms
	avgTokensPerSecond: number | null;
}

export interface TokenBreakdown {
	inputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	outputTokens: number;
}

/**
 * The service tier a request was served at, for statistics: `priority` when
 * the attempt that decided it went upstream with `service_tier: "priority"`
 * (fast mode or the client's own choice), `standard` for everything else.
 */
export type ServiceTierGroup = "standard" | "priority";

export interface ModelPerformance {
	model: string;
	/** One row per model and tier, so a model served both ways has two. */
	serviceTier: ServiceTierGroup;
	avgResponseTime: number;
	p95ResponseTime: number;
	errorRate: number;
	// Output-speed stats are percentile-based and artifact-filtered (see
	// MAX_PLAUSIBLE_TOKENS_PER_SECOND). Median (p50) is the headline "typical"
	// speed — robust to the few legitimately-fast requests that pull a mean
	// around; p95 is the honest fast end (replaces the old raw MAX, which
	// surfaced measurement artifacts directly). Null when a model has no
	// requests with a usable speed sample in range.
	medianTokensPerSecond: number | null;
	p95TokensPerSecond: number | null;
	// Number of in-range requests with a plausible recorded speed that feed the
	// percentiles above (a p50/p95 over 1-2 samples is noise — the UI can warn).
	speedSampleCount: number;
}

/**
 * One per-model point in the output-speed-over-time series. Median (p50) tok/s
 * per time bucket, artifact-filtered. Separate from {@link TimePoint} because
 * it is always per-model and percentile-based, independent of the main chart's
 * model-breakdown toggle.
 */
export interface SpeedTimePoint {
	ts: number; // bucket start (ms)
	model: string;
	medianTps: number; // p50 tokens/sec in this bucket for this model
}

export interface RoutingFlowPoint {
	strategy: string;
	decision: string;
	accountId: string;
	accountName: string;
	outcome: "success" | "rate_limited" | "error";
	requests: number;
	successRate: number;
	failoverAttempts: number;
}

export interface RoutingTimelinePoint {
	ts: number;
	accountId: string;
	accountName: string;
	decision: string;
	requests: number;
	successRate: number;
}

export interface RoutingDecisionBreakdown {
	strategy: string;
	decision: string;
	requests: number;
	percentage: number;
	successRate: number;
	failoverAttempts: number;
}

export interface RoutingAccountSplit {
	accountId: string;
	accountName: string;
	requests: number;
	percentage: number;
	successRate: number;
	failoverAttempts: number;
	topDecision: string | null;
}

export interface RoutingAnalytics {
	totalRequests: number;
	flow: RoutingFlowPoint[];
	timeline: RoutingTimelinePoint[];
	decisionBreakdown: RoutingDecisionBreakdown[];
	accountSplit: RoutingAccountSplit[];
}

/** Token sums for one (model, account) pair, used by the Cache Flow graph.
 *  The three buckets are disjoint: `uncachedTokens` is raw input_tokens,
 *  which Anthropic reports separately from the two cache buckets. */
export interface CacheFlowPoint {
	model: string;
	accountName: string;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	uncachedTokens: number;
}

// Tool-call error analytics (Analytics tab). Built from the per-request
// request_tool_calls / request_tool_errors tables, which only have rows for
// requests recorded after the extraction feature shipped — older history
// simply contributes nothing.

/** Aggregate call/error totals for one tool over the filtered range. */
export interface ToolErrorRow {
	toolName: string;
	totalCalls: number;
	totalErrors: number;
	/** totalErrors / totalCalls × 100; 0 when totalCalls is 0. */
	errorRatePct: number;
}

/** One per-tool point in the tool-error time series (top tools by errors). */
export interface ToolErrorTimePoint {
	ts: number; // bucket start (ms)
	toolName: string;
	calls: number;
	errors: number;
}

/** One distinct (tool, truncated error text) sample with its occurrence count. */
export interface ToolErrorMessage {
	toolName: string;
	errorText: string;
	occurrences: number;
}

export interface ToolCallErrorAnalytics {
	byTool: ToolErrorRow[];
	timeSeries: ToolErrorTimePoint[];
	topMessages: ToolErrorMessage[];
}

// Active-session analytics (Analytics tab), derived from request_routing's
// affinity_key_hash (session identity) joined back to requests so the same
// account/model/apiKey/project/status filters as every other panel apply.

/**
 * One per-scope point in the distinct-active-sessions time series.
 *
 * IMPORTANT semantics: this is a per-bucket PRESENCE count — "how many distinct
 * sessions were active in THIS bucket" — not a running total and not a count of
 * newly-started sessions. A session whose requests span 3 consecutive buckets
 * is counted once in EACH of the 3 buckets. Do NOT sum this series to get a
 * range total — that double-counts multi-bucket sessions; use
 * {@link ActiveSessionsAnalytics.totalDistinctSessions} instead.
 */
export interface ActiveSessionsTimePoint {
	ts: number; // bucket start (ms), same floor as TimePoint.ts
	scope: RequestAffinityScope;
	sessions: number; // COUNT(DISTINCT affinity_key_hash) within this bucket+scope
}

export interface ActiveSessionsAnalytics {
	/** Distinct sessions per bucket per scope — see
	 *  {@link ActiveSessionsTimePoint} for the "counted in every bucket it
	 *  touches" caveat. */
	timeSeries: ActiveSessionsTimePoint[];
	/** COUNT(DISTINCT affinity_key_hash) across the WHOLE filtered range — the
	 *  honest "N distinct sessions" headline. Deliberately NOT the sum of
	 *  timeSeries[].sessions, which would double-count multi-bucket sessions. */
	totalDistinctSessions: number;
	/** COUNT(DISTINCT affinity_key_hash) per account across the WHOLE filtered range,
	 *  for the "Active Sessions by account" bar list. Sorted DESC server-side, capped.
	 *  A session that failed over between two accounts is counted under EACH — so this
	 *  does NOT sum to totalDistinctSessions (same "presence, not partition" caveat as
	 *  timeSeries). Optional/additive — an older server may not populate it. */
	perAccount?: Array<{
		accountId: string;
		accountName: string;
		sessions: number;
	}>;
}

/**
 * One computable slice of the analytics payload — a query phase the caller can
 * ask for by name via `GET /api/analytics?sections=a,b,c`.
 *
 * OMISSION IS MEANINGFUL: a section the caller did not request is absent from
 * the response entirely, never zero-filled. Read the RESOLVED set back from
 * `meta.sections` (which includes implied dependencies) to tell "not requested"
 * apart from "requested but empty in range".
 *
 * Absent `sections` param => every section is computed, which is what every
 * pre-sections client gets.
 */
export const ANALYTICS_SECTIONS = [
	"accountModelUsage",
	"accountPerformance",
	"activeSessions",
	"activeSessionsByAccount",
	"apiKeyModelUsage",
	"apiKeyPerformance",
	"cacheFlow",
	"clientEfficiency",
	"contextComposition",
	"costByModel",
	"modelDistribution",
	"modelPerformance",
	"projectBreakdown",
	"refusalFallbacks",
	"routing",
	"speedTimeSeries",
	"speedTotals",
	"timeSeries",
	"toolCallErrors",
	"totals",
] as const;

export type AnalyticsSection = (typeof ANALYTICS_SECTIONS)[number];

/** Headline aggregates. `totals` owns all of it except the two speed
 *  percentiles, which are the `speedTotals` section's only output. */
export interface AnalyticsTotals {
	requests: number;
	successRate: number;
	cacheHitRate: number;
	activeAccounts: number;
	avgResponseTime: number;
	totalTokens: number;
	totalCostUsd: number;
	planCostUsd: number;
	apiCostUsd: number;
	apiCostCoverage?: CostCoverage;
	avgTokensPerSecond: number | null;
	// Median (p50) and p95 output speed across all in-range requests,
	// artifact-filtered. Drive the "Typical Output Speed" / "Peak Output
	// Speed" tiles. Optional because an older server may not populate them, and
	// because they belong to the separately-requestable `speedTotals` section —
	// consumers should treat absence as null.
	medianTokensPerSecond?: number | null;
	p95TokensPerSecond?: number | null;
	// Fixed-window burn-rate KPIs, independent of the active range/filters.
	// Daily: sum(last 7d) / effectiveDays(≤7). Weekly: sum(last 30d) × 7 / effectiveDays(≤30).
	// effectiveDays is clamped to the actual age of data so thin history doesn't inflate the average.
	// Optional because an older server may not populate them — consumers should `?? 0`.
	avgDailyPlanCostUsd?: number;
	avgWeeklyPlanCostUsd?: number;
	avgDailyApiCostUsd?: number;
	avgWeeklyApiCostUsd?: number;
}

/**
 * One (API key × resolved harness) group of the client-efficiency read.
 *
 * A single key can appear more than once: a key used by two harnesses produces
 * one row each, which is what lets the dashboard say so instead of silently
 * picking one.
 */
export interface ClientEfficiencyRow {
	/** The identity. `null` = the requests carried no API key. */
	apiKeyId: string | null;
	/**
	 * Display label, same rule as `apiKeyModelUsage.apiKey`: the key's current
	 * name, else the record-time snapshot for a hard-deleted key, else the
	 * no-key label. Identity is `apiKeyId` and never this string.
	 */
	apiKey: string;
	/**
	 * The RESOLVED harness: observed from the requests' own headers when any
	 * were, else inferred from session identity, else from the client's
	 * configured application. `null` = none of the three said anything.
	 */
	harness: string | null;
	/** `client_profiles.application` for this key, when it has a profile. */
	declaredApplication: string | null;
	requests: number;
	successfulRequests: number;
	/**
	 * The three provenance counts, kept SEPARATE rather than collapsed into one
	 * "source" label. A single label over a mixed group loses the distinction
	 * that matters: 99 inferred rows beside one observed row would read as
	 * "observed" and the inferred marking would disappear from the UI.
	 */
	observedRequests: number;
	inferredSessionRequests: number;
	inferredDeclaredRequests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	/** Summed cost of the PRICED rows only. */
	costUsd: number;
	/**
	 * Rows carrying a cost. Unpriced rows are counted separately instead of
	 * being coerced to zero, which would make a client whose models lack
	 * pricing look free.
	 */
	pricedRequests: number;
	unpricedRequests: number;
	/** Denominator for the four context sums below (rows with the columns recorded). */
	contextCoveredRequests: number;
	contextTokensSum: number;
	contextToolsCharsSum: number;
	contextSystemCharsSum: number;
	contextToolCountSum: number;
	/** All sums use requests with all five composition measurements present. */
	contextBreakdown?: {
		coveredRequests: number;
		systemCharsSum: number;
		toolsCharsSum: number;
		toolResultCharsSum: number;
		/** Message content excluding the tool results counted above. */
		otherMessagesCharsSum: number;
		messageCountSum: number;
	};
}

/** One (API key × model) group of the within-model comparison. */
export interface ClientModelEfficiencyRow {
	apiKeyId: string | null;
	apiKey: string;
	/** "Unknown" for rows with no recorded model. */
	model: string;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	costUsd: number;
	pricedRequests: number;
	unpricedRequests: number;
}

/**
 * A possibly section-scoped analytics response: every section-owned field is
 * optional because the caller may not have asked for it. See
 * {@link FullAnalyticsResponse} for the shape the unscoped path returns.
 */
export interface AnalyticsResponse {
	meta?: {
		range: string;
		bucket: string;
		cumulative?: boolean;
		/** The RESOLVED section set the server actually computed (requested
		 *  sections plus their implied dependencies), sorted. Always emitted by a
		 *  sections-aware server; absent from a pre-sections server's response. */
		sections?: AnalyticsSection[];
	};
	totals?: AnalyticsTotals;
	timeSeries?: TimePoint[];
	tokenBreakdown?: TokenBreakdown;
	modelDistribution?: Array<{
		model: string;
		count: number;
		/**
		 * Present only when these requests were answered by `model` after being
		 * SENT as something else, which makes them a separate row rather than
		 * part of one blended count. Absent is ordinary usage, and absent rather
		 * than null so adding this never changed a field of any existing row.
		 */
		substitutedFrom?: string;
	}>;
	accountPerformance?: Array<{
		name: string;
		requests: number;
		successRate: number;
		planCostUsd: number;
		apiCostUsd: number;
		totalCostUsd: number;
	}>;
	apiKeyPerformance?: Array<{
		id: string;
		name: string;
		requests: number;
		successRate: number;
	}>;
	costByModel?: Array<{
		model: string;
		costUsd: number;
		requests: number;
		totalTokens?: number;
		/** See `modelDistribution.substitutedFrom`. */
		substitutedFrom?: string;
	}>;
	accountModelUsage?: Array<{ account: string; model: string; count: number }>;
	/**
	 * Per-API-key × model request counts.
	 *
	 * `apiKeyId` is the IDENTITY (`null` = the request carried no key); `apiKey`
	 * is a display label and is the same string on every row sharing an
	 * `apiKeyId` — the key's CURRENT name, else the record-time snapshot name for
	 * a hard-deleted key, else "No key" for the null bucket. A real key literally
	 * named "No key" therefore stays a separate entry, because identity is the
	 * id and never the label. `model` is "Unknown" for rows with no model.
	 *
	 * COMPLETE for the scope: no row cap and no null-model exclusion, so the
	 * per-key sums reconcile with `totals.totalRequests` under the same filters.
	 */
	apiKeyModelUsage?: Array<{
		apiKeyId: string | null;
		apiKey: string;
		model: string;
		count: number;
	}>;
	/**
	 * Per-client efficiency, at the (API key × resolved harness) grain.
	 *
	 * EVERY NUMBER IS A SUM OR A COUNT — never a pre-divided average. The
	 * dashboard rolls these rows up by client and by harness, and an average
	 * cannot be re-averaged across groups without its own denominator: 100
	 * requests with one covered row averaging 100 tokens, combined with 10 fully
	 * covered requests averaging 1,000, give 918.18 if you average the averages
	 * against a true 181.82. Divide after the rollup, never here.
	 *
	 * Optional because an older server may not populate it — consumers should
	 * treat absence as undefined ("not computed"), which is distinct from a
	 * computed section with no rows.
	 */
	clientEfficiency?: {
		/**
		 * The server's row cap was reached, so the rows are a top-N slice and any
		 * rollup over them is incomplete. Truncation happens BEFORE the
		 * client-side rollup, so a harness spread thinly across many small keys
		 * would otherwise be understated with no visible sign.
		 */
		truncated: boolean;
		rows: ClientEfficiencyRow[];
	};
	/**
	 * Per-client × model sums, for comparing two clients ON THE SAME MODEL —
	 * the only comparison that is not confounded by model mix. Rows with fewer
	 * than the server's minimum request count are dropped as noise.
	 *
	 * Belongs to the `clientEfficiency` section (a separate field rather than a
	 * nested one because it has its own grain). Optional for the same reason as
	 * the section's other field.
	 */
	clientModelEfficiency?: ClientModelEfficiencyRow[];
	modelPerformance?: ModelPerformance[];
	// Per-model median output-speed time series (artifact-filtered). Optional
	// because an older server may not populate it; consumers should `?? []`.
	speedTimeSeries?: SpeedTimePoint[];
	routing?: RoutingAnalytics;
	// Cache token flow grouped by (model, account). Optional because an older
	// server may not populate it — consumers should `?? []`.
	cacheFlow?: CacheFlowPoint[];
	// Per-project aggregates, ordered by total tokens. `project: null` is the
	// bucket for requests with no recorded project (distinct from any literal
	// project name); it is aggregated separately from the named projects and is
	// therefore never truncated away by the server's top-N cut. Optional because
	// an older server may not populate it — consumers should `?? []`.
	//
	// TRUNCATED: named projects beyond the server's top-N are omitted, so this
	// array must NOT be summed to describe the range. Each row's own totals are
	// exact; the row SET is not the whole range. Use
	// `projectAttributionCoverage` for any range-wide statement.
	projectBreakdown?: Array<{
		project: string | null;
		requests: number;
		successRate: number;
		planCostUsd: number;
		apiCostUsd: number;
		totalCostUsd: number;
		totalTokens: number;
		/**
		 * Rows in this bucket whose attribution source was RECORDED (the column
		 * is non-NULL). The only honest denominator for the inference share:
		 * rows written before the column existed carry NULL and would otherwise
		 * dilute any range spanning the deploy into under-reporting inference.
		 * `requests - measuredRequests` is the legacy-unknown remainder.
		 */
		measuredRequests: number;
		/** Measured rows attributed by session inheritance (tier 4). */
		inferredRequests: number;
		/**
		 * Measured rows where a conflicted session withheld attribution. Only
		 * ever non-zero in the `project: null` bucket, since an ambiguous
		 * session yields no project.
		 */
		ambiguousRequests: number;
		/** Optional because an older server may not populate it. */
		tokenBreakdown?: TokenBreakdown;
	}>;
	// Attribution coverage over the WHOLE filtered range — every request the
	// filters select, not just the projects that survive projectBreakdown's
	// top-N cut. Summing projectBreakdown cannot produce these numbers: with
	// more buckets than the limit it would report full coverage while
	// unmeasured rows sit outside the truncation. Optional because an older
	// server may not populate it — consumers should treat absence as unknown.
	projectAttributionCoverage?: {
		/** Every request in the filtered range. */
		total: number;
		/**
		 * Requests whose attribution source was RECORDED (column non-NULL).
		 * `total - measured` is the legacy-unknown remainder: rows written
		 * before the column existed.
		 */
		measured: number;
		/** Measured requests that were eligible but where no tier fired. */
		none: number;
		/** Measured requests attributed by session inheritance (tier 4). */
		inherited: number;
		/** Measured requests where a conflicted session withheld attribution. */
		ambiguous: number;
	};
	// Context composition analytics. Char sums are recorded at ingest on
	// "covered" rows (context columns non-NULL); coverage reports how much of
	// the range is covered so partial history is labeled honestly. Token
	// figures are REAL tokens (input + cache read + cache creation); the
	// covered-only denominator in `totals` exists because the global
	// tokenBreakdown spans all rows and would skew estimates under partial
	// coverage. Optional because an older server may not populate it —
	// consumers should treat absence as undefined.
	contextComposition?: {
		coverage: { withComposition: number; totalRequests: number };
		totals: {
			systemChars: number;
			toolsChars: number;
			messagesChars: number;
			toolResultChars: number;
			/**
			 * Base64 attachment chars (images + documents). EXCLUDED from the char
			 * buckets above — attachments are priced per-image, not per byte.
			 */
			binaryChars: number;
			contextTokens: number;
			avgContextTokens: number;
		};
		avgPerRequest: {
			systemChars: number;
			toolsChars: number;
			messagesChars: number;
			binaryChars: number;
			messageCount: number;
		};
		byProject: Array<{
			project: string | null;
			requests: number;
			avgContextTokens: number;
			avgSystemChars: number;
			avgToolsChars: number;
			avgMessagesChars: number;
			avgBinaryChars: number;
		}>;
		// Context size over time per project (top projects by request count in
		// range), over ALL rows — works for history without composition columns.
		growthCurve: Array<{
			ts: number;
			project: string | null;
			avgContextTokens: number;
			maxContextTokens: number;
			requests: number;
		}>;
		topToolContributors: Array<{
			requestId: string;
			ts: number;
			project: string | null;
			model: string | null;
			toolName: string | null;
			chars: number;
		}>;
	};
	// Tool-call error analytics over the per-request tool tables. Only requests
	// recorded after tool-call extraction shipped have rows, so partial history
	// yields partial coverage (no explicit coverage marker — absent rows just
	// don't aggregate). Optional because an older server may not populate it —
	// consumers should treat absence as undefined.
	toolCallErrors?: ToolCallErrorAnalytics;
	// Distinct-active-sessions analytics from request_routing.affinity_key_hash,
	// bucketed like timeSeries and honoring the same filters. Only requests with
	// an affinity key (a client session/thread/project pin) contribute. Optional
	// because an older server may not populate it — consumers should treat
	// absence as undefined.
	activeSessions?: ActiveSessionsAnalytics;
	// Safety refusals and the fallback-credit retries that follow them. Optional
	// because an older server may not populate it — consumers should treat
	// absence as undefined ("not computed"), which is distinct from a computed
	// section with zero totals.
	refusalFallbacks?: RefusalFallbackAnalytics;
}

/** One time bucket of the refusal / fallback-retry series. */
export interface RefusalFallbackPoint {
	ts: number;
	refusals: number;
	fallbackRetries: number;
}

/**
 * Refusals grouped by the ACCOUNT's provider and the refusal category. The
 * category vocabulary is the provider's own, so the provider is what makes it
 * readable: `content_filter` from an OpenAI account and `cyber` from an
 * Anthropic one are not two values of one scale. `provider: null` covers rows
 * whose account has since been deleted.
 */
export interface RefusalFallbackCategory {
	provider: string | null;
	category: string;
	count: number;
}

/**
 * Fallback retries grouped by the model that refused and the model the retry
 * went to. `fromModel: null` = the credit token was never seen on a refusal
 * this proxy observed (a restart, or another proxy served it).
 */
export interface RefusalFallbackModelPair {
	fromModel: string | null;
	toModel: string | null;
	count: number;
}

export interface RefusalFallbackAnalytics {
	/**
	 * `eligibleRequests` = completed /v1/messages rows WITH a recorded
	 * stop_reason. Rows written before this feature carry none and are excluded,
	 * so the share is not diluted by history.
	 */
	totals: {
		refusals: number;
		fallbackRetries: number;
		eligibleRequests: number;
	};
	timeSeries: RefusalFallbackPoint[];
	byCategory: RefusalFallbackCategory[];
	byModelPair: RefusalFallbackModelPair[];
}

/**
 * The response the UNSCOPED path (`/api/analytics` with no `sections` param)
 * returns: every section computed, every field present.
 *
 * Kept required — rather than making the whole payload optional and calling it
 * a day — so the backward-compatible path cannot silently drop a field. Under
 * an all-optional type a dropped section would compile clean and reach the
 * dashboard as `0` or `[]`; here it is a build error.
 */
export type FullAnalyticsResponse = Required<AnalyticsResponse> & {
	meta: {
		range: string;
		bucket: string;
		cumulative: boolean;
		sections: AnalyticsSection[];
	};
	totals: Required<AnalyticsTotals>;
};

/** One selectable value in an analytics filter dropdown. */
export interface AnalyticsFilterOption {
	/** The stable identity submitted back as a filter value. */
	value: string;
	/** What the dropdown shows. */
	label: string;
}

/**
 * Options for the analytics filter dropdowns, from
 * `GET /api/analytics/filter-options`.
 *
 * Sourced from a dedicated endpoint rather than accumulated from whatever the
 * analytics breakdowns happened to return: those are truncated to the top N
 * models / projects and only cover the tabs the user has visited, so the
 * dropdowns silently omitted the long tail.
 *
 * Accounts and API keys carry `{value: id, label: name}` — the id is what the
 * request row stores, so a filter keeps working across a rename and a hard
 * delete (where `label` falls back to the record-time snapshot, then the id).
 * Models and projects ARE their own identity and stay bare strings.
 */
export interface AnalyticsFilterOptionsResponse {
	accounts: AnalyticsFilterOption[];
	apiKeys: AnalyticsFilterOption[];
	models: string[];
	projects: string[];
	/** Some requests have a SQL-NULL account — drives the "(no account)" option. */
	hasNoAccount: boolean;
	/** Some requests have a SQL-NULL project — drives the "(no project)" option. */
	hasNoProject: boolean;
}

// Usage-history (Limits-tab sawtooth chart) types.
//
// Per-account utilization series + a pool aggregate, sampled at a regular
// cadence and read back bucketed (last-value-per-bucket) over a range. Built
// from RankedSnapshot rows (see usage-snapshot.ts) by the usage-history handler.

/** One bucketed sample of an account's window utilization. */
export interface UsageHistoryPoint {
	ts: number; // bucket start (ms)
	fiveHourPct: number | null;
	sevenDayPct: number | null;
}

/** One account's full utilization series over the requested range. */
export interface UsageHistorySeries {
	accountId: string;
	name: string;
	provider: string;
	points: UsageHistoryPoint[];
}

/**
 * Pool-wide aggregate at a single timestamp, across all sampled accounts.
 * Avg/max ignore nulls; both are null when no account reported a value at `ts`.
 * `sampledCount` is the number of accounts contributing any non-null value —
 * including values carried forward from an account's last sample until its
 * window reset (so a paused/maxed account keeps counting until it would roll),
 * not only accounts freshly sampled in this exact bucket.
 */
export interface UsageHistoryPoolPoint {
	ts: number;
	fiveHourAvg: number | null;
	sevenDayAvg: number | null;
	fiveHourMax: number | null;
	sevenDayMax: number | null;
	sampledCount: number;
}

export interface UsageHistoryResponse {
	range: string;
	bucketMs: number;
	series: UsageHistorySeries[];
	pool: UsageHistoryPoolPoint[];
}

// Scoped usage-history (per-model-family weekly windows) types.
//
// The same shape as the account-wide series above, one level deeper: the
// response carries EVERY family present in `usage_scoped_snapshots` over the
// requested range, each with its own per-account series and pool aggregate.
// Built from RankedScopedSnapshot rows (see usage-snapshot.ts).

/** One bucketed sample of an account's per-family weekly utilization. */
export interface UsageScopedHistoryPoint {
	ts: number; // bucket start (ms)
	pct: number | null;
}

/** One account's series within one family. */
export interface UsageScopedHistorySeries {
	accountId: string;
	name: string;
	provider: string;
	points: UsageScopedHistoryPoint[];
}

/**
 * Pool-wide aggregate for one family at a single bucket. Avg/max ignore nulls
 * and are null when no account reported a value; `sampledCount` counts the
 * accounts contributing any non-null value, carried-forward ones included —
 * exactly as {@link UsageHistoryPoolPoint} does for the account-wide windows.
 */
export interface UsageScopedHistoryPoolPoint {
	ts: number;
	avg: number | null;
	max: number | null;
	sampledCount: number;
}

/**
 * One model family's recorded weekly-window history. `displayName` is the
 * provider's own scope label from the most recent row seen for the family
 * (e.g. "Fable") — the family key alone is lossy across generations.
 */
export interface UsageScopedHistoryFamily {
	family: string;
	displayName: string;
	series: UsageScopedHistorySeries[];
	pool: UsageScopedHistoryPoolPoint[];
}

/** Every family with recorded scoped history in the range, sorted by family. */
export interface UsageScopedHistoryResponse {
	range: string;
	bucketMs: number;
	families: UsageScopedHistoryFamily[];
}

// Pool status for health check
export interface PoolStatus {
	configured: number; // Total accounts in database
	routable: number; // Available for routing
	paused: number; // Manually or automatically paused
	rate_limited: number; // Temporarily rate-limited
	/**
	 * Not routable because one of the account's ACCOUNT-WIDE windows — a weekly
	 * window or the rolling 5-hour session — is at/above 100% (with a future
	 * reset), even though no `rate_limited_until` lock is set.
	 * Optional/additive: absent when usage evidence wasn't available. Family-scoped
	 * exhaustion does NOT count here — it is per-model, and surfaced per account
	 * on `/api/accounts` and `/public/v1/accounts`.
	 */
	usage_exhausted?: number;
	next_available_at: string | null; // ISO timestamp when earliest rate-limit OR usage window recovers
}

/**
 * Health check response.
 *
 * Deliberately TERSE: a rollup and nothing per-account. `/health` is
 * unauthenticated (a container health check has to be able to reach it), and
 * the old `?detail=1` view answered it with account names and per-account
 * availability. The detailed read now lives on the read-only widget API
 * (`/public/v1/status` and `/public/v1/accounts`), which is designed for
 * unauthenticated consumption and states exactly what it discloses.
 */
export interface HealthResponse {
	status: string;
	accounts: number;
	timestamp: string;
	strategy: string;
	pool?: PoolStatus;
	runtime?: {
		asyncWriter?: {
			healthy: boolean;
			failureCount: number;
			queuedJobs: number;
		};
		storage?: {
			integrity: {
				status: "ok" | "corrupt" | "unchecked" | "running" | "skipped";
				runningKind: IntegrityCheckKind | null;
				lastCheckAt: string | null;
				lastError: string | null;
				lastQuickCheckAt: string | null;
				lastQuickResult: "ok" | "corrupt" | null;
				lastQuickAttemptAt: string | null;
				lastQuickSkipReason: string | null;
				lastFullCheckAt: string | null;
				lastFullResult: "ok" | "corrupt" | null;
				lastFullAttemptAt: string | null;
				lastFullSkipReason: string | null;
			};
		};
	};
}

// Config types

export interface StrategyUpdateRequest {
	strategy: string;
}
