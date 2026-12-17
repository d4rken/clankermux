import { MAX_PLAUSIBLE_TOKENS_PER_SECOND } from "@clankermux/core";
import {
	buildRequestFilterConditions,
	ratedOutcomeSql,
	withoutUnratedRequestSinceSql,
} from "@clankermux/database";
import {
	BadRequest,
	errorResponse,
	InternalServerError,
	jsonResponse,
} from "@clankermux/http-common";
import { Logger } from "@clankermux/logger";
import { isModelSubstitution } from "@clankermux/proxy";
import {
	type AnalyticsSection,
	NO_ACCOUNT_ID,
	type ServiceTierGroup,
} from "@clankermux/types";
import type {
	ActiveSessionsAnalytics,
	ActiveSessionsTimePoint,
	AnalyticsResponse,
	APIContext,
	CacheFlowPoint,
	ClientEfficiencyRow,
	ClientModelEfficiencyRow,
	FullAnalyticsResponse,
	RefusalFallbackAnalytics,
	SpeedTimePoint,
} from "../types";
import { parseAnalyticsRequestFilters } from "./analytics-request-filters";
import { allSections, parseSectionsParam } from "./analytics-sections";
import {
	type CostCoverageRow,
	costCoverageSql,
	toCostCoverage,
} from "./cost-coverage";
import { getRangeConfig } from "./range-config";

const log = new Logger("AnalyticsHandler");

// Plausible-speed predicate, shared across every output-speed aggregation so
// the artifact ceiling is applied identically (drift between sites would let
// 137k-tok/s artifacts back into one query but not another). A bare
// `output_tokens_per_second > 0` already excludes NULLs in a WHERE/CASE, so no
// separate IS NOT NULL is needed. MAX_PLAUSIBLE_TOKENS_PER_SECOND is a numeric
// constant, not user input, so interpolating it is injection-safe.
const SPEED_IN_RANGE_SQL = `output_tokens_per_second > 0 AND output_tokens_per_second <= ${MAX_PLAUSIBLE_TOKENS_PER_SECOND}`;

// Max project rows in the project_breakdown UNION branch.
const PROJECT_BREAKDOWN_LIMIT = 20;

// Max per-account rows in the activeSessions.perAccount breakdown.
const ACTIVE_SESSIONS_BY_ACCOUNT_LIMIT = 50;

// Max (API key × resolved harness) rows in the client-efficiency read. The cap
// is REPORTED rather than silently applied: the dashboard rolls these rows up
// itself, so a harness spread thinly across many small keys would be
// understated by a truncation nobody could see.
const CLIENT_EFFICIENCY_ROW_LIMIT = 500;

// Max (API key × model) rows in the within-model comparison, and the request
// floor a pair must clear to appear at all. The floor keeps single-request
// noise out of a panel whose whole point is comparing two clients on one model;
// the panel's caption states it.
const CLIENT_MODEL_EFFICIENCY_ROW_LIMIT = 60;
const CLIENT_MODEL_EFFICIENCY_MIN_REQUESTS = 5;

// Context composition limits.
const CONTEXT_BY_PROJECT_LIMIT = 10;
const GROWTH_CURVE_PROJECT_LIMIT = 5;
const GROWTH_CURVE_POINT_LIMIT = 1000;
const TOP_TOOL_CONTRIBUTORS_LIMIT = 10;

// Tool-call error analytics limits.
const TOOL_ERROR_BY_TOOL_LIMIT = 30;
const TOOL_ERROR_TIME_SERIES_TOOL_LIMIT = 5;
const TOOL_ERROR_TIME_SERIES_POINT_LIMIT = 2000;
const TOOL_ERROR_TOP_MESSAGES_LIMIT = 100;
// Per-tool cap inside the top-messages query so one noisy tool cannot
// monopolize all TOOL_ERROR_TOP_MESSAGES_LIMIT rows.
const TOOL_ERROR_MESSAGES_PER_TOOL_LIMIT = 20;

// Real context-window tokens for one request: uncached input plus both cache
// buckets. Used by every contextComposition query so the token denominator is
// identical everywhere.
const CONTEXT_TOKENS_SQL =
	"COALESCE(r.input_tokens, 0) + COALESCE(r.cache_read_input_tokens, 0) + COALESCE(r.cache_creation_input_tokens, 0)";

type PhaseTiming = { phase: string; durationMs: number };

function recordPhase(
	timings: PhaseTiming[],
	phase: string,
	startedAt: number,
): void {
	const durationMs = performance.now() - startedAt;
	timings.push({ phase, durationMs });
	if (durationMs > 250) {
		log.warn(`Analytics phase '${phase}' took ${Math.round(durationMs)}ms`);
	}
}

function logAnalyticsTimings(timings: PhaseTiming[], startedAt: number): void {
	const totalMs = performance.now() - startedAt;
	if (totalMs <= 500) return;
	const phases = timings
		.map(({ phase, durationMs }) => `${phase}=${Math.round(durationMs)}ms`)
		.join(", ");
	log.warn(`Analytics request took ${Math.round(totalMs)}ms (${phases})`);
}

// Exported for unit tests.
export function effectiveBurnRateDays(
	firstTs: number | null,
	windowStartMs: number,
	windowDays: number,
	nowMs: number,
): number {
	if (firstTs == null) return windowDays;
	const dayMs = 24 * 60 * 60 * 1000;
	const start = Math.max(firstTs, windowStartMs);
	const days = Math.ceil((nowMs - start) / dayMs);
	return Math.min(windowDays, Math.max(1, days));
}

/**
 * Every top-level field the UNSCOPED response must carry.
 *
 * Typed as a fully-populated Record rather than an array so the compiler
 * enforces exhaustiveness: adding a section field to FullAnalyticsResponse
 * without listing it here is a build error, not a field that silently stops
 * being checked.
 */
const FULL_RESPONSE_FIELDS: Record<keyof FullAnalyticsResponse, true> = {
	meta: true,
	totals: true,
	timeSeries: true,
	tokenBreakdown: true,
	modelDistribution: true,
	accountPerformance: true,
	apiKeyPerformance: true,
	costByModel: true,
	accountModelUsage: true,
	apiKeyModelUsage: true,
	modelPerformance: true,
	speedTimeSeries: true,
	routing: true,
	cacheFlow: true,
	clientEfficiency: true,
	clientModelEfficiency: true,
	projectBreakdown: true,
	projectAttributionCoverage: true,
	contextComposition: true,
	toolCallErrors: true,
	activeSessions: true,
	refusalFallbacks: true,
};

/**
 * Runtime guard for the backward-compatible (no `sections` param) path: it must
 * emit every section field. A missing one would reach the dashboard as `0` or
 * `[]` — indistinguishable from real data — so fail loudly instead.
 */
function assertFullResponse(
	response: AnalyticsResponse,
): FullAnalyticsResponse {
	const missing = Object.keys(FULL_RESPONSE_FIELDS).filter(
		(field) => response[field as keyof AnalyticsResponse] === undefined,
	);
	if (missing.length > 0) {
		throw new Error(
			`unscoped analytics response is missing section field(s): ${missing.join(", ")}`,
		);
	}
	return response as FullAnalyticsResponse;
}

/** One row of the additional-data UNION (the 18-column contract below). */
type AdditionalDataRow = {
	data_type: string;
	name: string;
	secondary_name: string | null;
	count: number | null;
	requests: number | null;
	success_rate: number | null;
	cost_usd: number | null;
	plan_cost_usd: number | null;
	api_cost_usd: number | null;
	total_cost_usd: number | null;
	total_tokens: number | null;
	measured_requests: number | null;
	inferred_requests: number | null;
	ambiguous_requests: number | null;
	input_token_sum: number | null;
	cache_read_token_sum: number | null;
	cache_write_token_sum: number | null;
	output_token_sum: number | null;
};

/**
 * One branch of the additional-data UNION, carrying its SQL AND its own bind
 * recipe.
 *
 * Bind order is branch-LOCAL, which is why this is a descriptor and not a
 * `queryParams`-per-branch loop: q2 emits the NO_ACCOUNT_ID sentinel in its
 * SELECT list, i.e. BEFORE the interpolated whereClause, so its sentinel comes
 * first and the shared filter params follow. Every other branch consumes
 * exactly one copy of the filter params. Once branches can be skipped, a
 * generic loop would silently shift q2's sentinel onto a filter placeholder.
 */
type AdditionalDataBranch = {
	/** The section that owns this branch; it runs only when that section is requested. */
	section: AnalyticsSection;
	/** Historical q1..q7 name, kept for greppability against the column contract. */
	label: string;
	sql: string;
	binds: (queryParams: readonly (string | number)[]) => (string | number)[];
};

// The 18-column contract every branch must match, in this exact order:
//  1. data_type TEXT              8. plan_cost_usd DOUBLE PRECISION
//  2. name TEXT                   9. api_cost_usd DOUBLE PRECISION
//  3. secondary_name TEXT        10. total_cost_usd DOUBLE PRECISION
//  4. count BIGINT               11. total_tokens BIGINT
//  5. requests BIGINT            12. measured_requests BIGINT  (project_breakdown* only)
//  6. success_rate DOUBLE PREC.  13. inferred_requests BIGINT  (project_breakdown* only)
//  7. cost_usd DOUBLE PRECISION  14. ambiguous_requests BIGINT (project_breakdown* only)
// 15-18. input_token_sum, cache_read_token_sum, cache_write_token_sum,
//        output_token_sum BIGINT (project_breakdown* only)
//
// q6/q7 split: the named-project branch is truncated to the top N by tokens, so
// the no-project bucket — an ordinary GROUP BY row when the two shared one
// branch — could be ranked out and vanish from the dashboard. It gets its own
// untruncated branch instead. Both belong to the `projectBreakdown` section, so
// requesting it always emits the pair and the NULL bucket can never be ranked
// out.
/**
 * Separator packing the origin model and the answering provider into
 * {@link SUBSTITUTION_ORIGIN_MODEL}'s single column. ASCII unit separator,
 * because both halves are printable slugs, so neither can contain it and the
 * split is unambiguous — `char(31)` is how the SQL side writes it.
 *
 * Constructed rather than written as a literal: `biome check --unsafe` rewrites
 * a `""` escape into the raw control byte, which is invisible in a diff
 * and one careless edit away from disappearing.
 */
const SUBSTITUTION_ORIGIN_SEPARATOR = String.fromCharCode(31);

/**
 * The model a request was SENT as and the provider that answered it, when the
 * answer came back under a different name. NULL for ordinary usage.
 *
 * Find the attempt FIRST, then ask whether it substituted. The order is the
 * whole correctness argument, and doing it the other way round is subtly wrong:
 * filtering on a mismatch before picking the newest attempt makes a mismatched
 * EARLIER attempt the only candidate, so a request that account A substituted
 * and account B then served correctly gets attributed to A's model. That is the
 * ordinary shape of an enforced failover, so it would report every successful
 * routing-around as a downgrade.
 *
 * So the inner query says only "the attempt that answered this request": the
 * newest `upstream_send` that returned 200. The `CASE` outside it then compares
 * what that one attempt sent against what it reported.
 *
 * The comparison is raw inequality, which calls `claude-haiku-4-5` answered by
 * `claude-haiku-4-5-20251001` a swap. That makes this a CANDIDATE, not a
 * verdict: `isModelSubstitution` decides, over in `foldSubstitutedModelRows`.
 * SQL cannot reach that normalisation, so the query over-selects on purpose.
 *
 * Correlated rather than a joined derived table: this drives off
 * `idx_routing_attempts_request` once per request in the range, where the
 * derived table materialised every mismatched attempt ever recorded. On the
 * 15 GB production database over a 24h range that was 1.13s against 0.43s, and
 * only the correlated form stays flat as the history grows.
 *
 * The provider comes out of THIS subquery, packed alongside the origin, rather
 * than from a join or a second correlated read. The comparison needs it because
 * part of what it knows is per-provider, and neither query that uses this
 * expression can supply it: both group by model rather than by account, so one
 * row can aggregate requests several accounts on different providers served.
 * A second correlated subquery would double exactly the work the measurement
 * above exists to keep down, so the one attempt this already found carries both
 * values out in one column and `foldSubstitutedModelRows` splits them.
 *
 * `provider` is nullable, and COALESCE keeps a row that has none: without it
 * the concatenation would be NULL and a real substitution would silently read
 * as ordinary usage.
 */
const SUBSTITUTION_ORIGIN_MODEL = `(
						SELECT CASE
							WHEN answered.outgoing_model <> answered.reported_model
							THEN answered.outgoing_model || char(31) || COALESCE(answered.provider, '')
						END
						FROM (
							SELECT ra.outgoing_model, ra.reported_model, ra.provider
							FROM routing_attempts ra
							WHERE ra.request_id = r.id
							  AND ra.kind = 'upstream_send'
							  AND ra.status = 200
							  AND ra.reported_model IS NOT NULL
							ORDER BY ra.started_at DESC
							LIMIT 1
						) answered
					)`;

/**
 * The tier a request was served at, as `filtered` groups it: the stored
 * `requests.service_tier`, with NULL (nothing reached upstream, or recorded
 * before the column) read as standard.
 */
const SERVED_SERVICE_TIER = `CASE WHEN r.service_tier = 'priority' THEN 'priority' ELSE 'standard' END`;

/**
 * Split {@link SUBSTITUTION_ORIGIN_MODEL} back into the model that was sent and
 * the provider that answered.
 *
 * An empty provider half means the attempt row carried none, and the comparison
 * gets `undefined` — the provider-blind answer, not a guessed provider.
 */
function unpackSubstitutionOrigin(
	packed: string | null,
): { origin: string; provider: string | undefined } | null {
	if (packed === null) return null;
	const at = packed.indexOf(SUBSTITUTION_ORIGIN_SEPARATOR);
	if (at < 0) return { origin: packed, provider: undefined };
	return {
		origin: packed.slice(0, at),
		provider: packed.slice(at + 1) || undefined,
	};
}

/**
 * Collapse the SQL's over-selected substitution candidates into final rows.
 *
 * A candidate the real comparison rejects is folded back into its model's
 * ordinary row, so a dated snapshot or a vendor-prefixed spelling never appears
 * as a separate line, and its count is not lost with it.
 *
 * Surviving origins are grouped by the spelling the database holds, NOT by a
 * canonical form. Two spellings of one origin model would therefore render as
 * two rows. Left alone deliberately: canonicalising would mean picking one
 * spelling to show, and the row is meant to say what actually went on the wire.
 *
 * The provider is a judging input only: it decides whether the candidate
 * survives, and never reaches the key. Two providers that really did swap the
 * same pair are one line, as they were before the provider was carried at all.
 *
 * @param packedOrigin the {@link SUBSTITUTION_ORIGIN_MODEL} column, origin and
 * provider in one string
 */
function foldSubstitutedModelRows<T extends { model: string }>(
	rows: ReadonlyArray<{ row: T; packedOrigin: string | null }>,
	add: (into: T, from: T) => void,
): Array<T & { substitutedFrom?: string }> {
	const byKey = new Map<string, T & { substitutedFrom?: string }>();
	for (const { row, packedOrigin } of rows) {
		const candidate = unpackSubstitutionOrigin(packedOrigin);
		const real =
			candidate !== null &&
			isModelSubstitution(candidate.origin, row.model, candidate.provider)
				? candidate.origin
				: null;
		const key = JSON.stringify([row.model, real]);
		const existing = byKey.get(key);
		if (existing) add(existing, row);
		else byKey.set(key, { ...row, ...(real ? { substitutedFrom: real } : {}) });
	}
	return [...byKey.values()];
}

/**
 * `whereClause` is the range and filter selection; `ratedWhereClause` is the
 * same narrowed to requests with an outcome (see ratedOutcomeSql). A branch
 * whose own predicate already leaves those rows out takes the plain one.
 */
function additionalDataBranches(
	whereClause: string,
	ratedWhereClause: string,
): AdditionalDataBranch[] {
	return [
		{
			section: "modelDistribution",
			label: "q1",
			sql: `			SELECT * FROM (
				SELECT
					'model_distribution' as data_type,
					r.model as name,
					-- Splitting this row keeps "1,034 requests really asked for
					-- luna" from being reported as the same thing as "2,740 asked
					-- for astra and got luna" (one live day, 2026-09-21).
					${SUBSTITUTION_ORIGIN_MODEL} as secondary_name,
					COUNT(*) as count,
					CAST(NULL AS BIGINT) as requests,
					CAST(NULL AS DOUBLE PRECISION) as success_rate,
					CAST(NULL AS DOUBLE PRECISION) as cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as plan_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as api_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as total_cost_usd,
					CAST(NULL AS BIGINT) as total_tokens,
					CAST(NULL AS BIGINT) as measured_requests,
					CAST(NULL AS BIGINT) as inferred_requests,
					CAST(NULL AS BIGINT) as ambiguous_requests,
					CAST(NULL AS BIGINT) as input_token_sum,
					CAST(NULL AS BIGINT) as cache_read_token_sum,
					CAST(NULL AS BIGINT) as cache_write_token_sum,
					CAST(NULL AS BIGINT) as output_token_sum
				FROM requests r
				WHERE ${whereClause} AND r.model IS NOT NULL
				-- Rank MODELS, then return every row belonging to the ones that
				-- won. Cutting the SPLIT rows at ten instead would throw away
				-- candidates before the fold has decided which of them are real,
				-- and a discarded candidate takes its count with it: eleven
				-- spellings that all normalise to ordinary usage would come back
				-- as one row counting ten.
				  AND r.model IN (
					SELECT ranked.model FROM (
						SELECT model, COUNT(*) AS model_count
						FROM requests r
						WHERE ${whereClause} AND r.model IS NOT NULL
						GROUP BY model
						ORDER BY model_count DESC
						LIMIT 10
					) ranked
				)
				-- Positional, so the correlated subquery is written once. Naming
				-- the alias would bind to a source column instead (SQLite prefers
				-- those), and there is no source column here to bind to.
				GROUP BY 2, 3
				ORDER BY count DESC
			) q1`,
			// The inner ranking repeats the same window predicate, so the range
			// and filter binds are supplied twice.
			binds: (qp) => [...qp, ...qp],
		},
		{
			section: "accountPerformance",
			label: "q2",
			// Aggregate by account ID before looking up its current display name.
			// Joining per request made the 7d view perform ~139k account lookups
			// and sort by (account ID, name); only the grouped rows need a join.
			// Keep the NULL/deleted-account fallback and SELECT-first sentinel bind.
			sql: `			SELECT * FROM (
				SELECT
					'account_performance' as data_type,
					COALESCE(a.name, r.account_used, ?) as name,
					CAST(NULL AS TEXT) as secondary_name,
					CAST(NULL AS BIGINT) as count,
					r.requests as requests,
					r.successful_requests * 100.0 / NULLIF(r.requests, 0) as success_rate,
					CAST(NULL AS DOUBLE PRECISION) as cost_usd,
					r.plan_cost_usd as plan_cost_usd,
					r.api_cost_usd as api_cost_usd,
					r.total_cost_usd as total_cost_usd,
					CAST(NULL AS BIGINT) as total_tokens,
					CAST(NULL AS BIGINT) as measured_requests,
					CAST(NULL AS BIGINT) as inferred_requests,
					CAST(NULL AS BIGINT) as ambiguous_requests,
					CAST(NULL AS BIGINT) as input_token_sum,
					CAST(NULL AS BIGINT) as cache_read_token_sum,
					CAST(NULL AS BIGINT) as cache_write_token_sum,
					CAST(NULL AS BIGINT) as output_token_sum
				FROM (
					SELECT
						r.account_used,
						COUNT(r.id) as requests,
						SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) as successful_requests,
						SUM(CASE WHEN r.billing_type = 'plan' THEN COALESCE(r.cost_usd, 0) ELSE 0 END) as plan_cost_usd,
						SUM(CASE WHEN COALESCE(r.billing_type, 'api') != 'plan' THEN COALESCE(r.cost_usd, 0) ELSE 0 END) as api_cost_usd,
						SUM(COALESCE(r.cost_usd, 0)) as total_cost_usd
					FROM requests r
					WHERE ${ratedWhereClause}
					GROUP BY r.account_used
					HAVING COUNT(r.id) > 0
				) r
				LEFT JOIN accounts a ON a.id = r.account_used
				ORDER BY requests DESC
				LIMIT 10
			) q2`,
			binds: (qp) => [NO_ACCOUNT_ID, ...qp],
		},
		{
			section: "costByModel",
			label: "q3",
			sql: `			SELECT * FROM (
				SELECT
					'cost_by_model' as data_type,
					r.model as name,
					${SUBSTITUTION_ORIGIN_MODEL} as secondary_name,
					CAST(NULL AS BIGINT) as count,
					COUNT(*) as requests,
					CAST(NULL AS DOUBLE PRECISION) as success_rate,
					SUM(COALESCE(cost_usd, 0)) as cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as plan_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as api_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as total_cost_usd,
					SUM(COALESCE(total_tokens, 0)) as total_tokens,
					CAST(NULL AS BIGINT) as measured_requests,
					CAST(NULL AS BIGINT) as inferred_requests,
					CAST(NULL AS BIGINT) as ambiguous_requests,
					CAST(NULL AS BIGINT) as input_token_sum,
					CAST(NULL AS BIGINT) as cache_read_token_sum,
					CAST(NULL AS BIGINT) as cache_write_token_sum,
					CAST(NULL AS BIGINT) as output_token_sum
				FROM requests r
				WHERE ${whereClause} AND COALESCE(r.cost_usd, 0) > 0 AND r.model IS NOT NULL
				-- Rank MODELS, then take every row belonging to the ones that won,
				-- rather than ranking the split rows and cutting at ten.
				-- ModelAnalytics sums these back into a per-model total, so a model
				-- whose rows were partly truncated would not read "not shown" - it
				-- would read a smaller cost over fewer tokens, and a cost per 1K
				-- computed from the wrong denominator.
				  AND r.model IN (
					SELECT ranked.model FROM (
						SELECT model, SUM(COALESCE(cost_usd, 0)) AS model_cost
						FROM requests r
						WHERE ${whereClause} AND COALESCE(r.cost_usd, 0) > 0 AND r.model IS NOT NULL
						GROUP BY model
						ORDER BY model_cost DESC
						LIMIT 10
					) ranked
				)
				-- Positional for the same reason as q1.
				GROUP BY 2, 3
				ORDER BY cost_usd DESC
			) q3`,
			// The inner ranking repeats the same window predicate, so the
			// range and filter binds are supplied twice.
			binds: (qp) => [...qp, ...qp],
		},
		{
			section: "apiKeyPerformance",
			label: "q4",
			sql: `			SELECT * FROM (
				SELECT
					'api_key_performance' as data_type,
					-- Current key name with the record-time snapshot as fallback for
					-- hard-deleted keys. Grouped by key id alone so a key renamed
					-- mid-history still collapses to ONE row; MAX() picks a single
					-- deterministic name when deleted-key snapshots vary.
					MAX(COALESCE(k.name, r.api_key_name)) as name,
					-- The stable identity the apiKeys filter matches on, so a row
					-- from this branch can be fed straight back as a filter value.
					-- Free: the branch already groups by it.
					r.api_key_id as secondary_name,
					CAST(NULL AS BIGINT) as count,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					CAST(NULL AS DOUBLE PRECISION) as cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as plan_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as api_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as total_cost_usd,
					CAST(NULL AS BIGINT) as total_tokens,
					CAST(NULL AS BIGINT) as measured_requests,
					CAST(NULL AS BIGINT) as inferred_requests,
					CAST(NULL AS BIGINT) as ambiguous_requests,
					CAST(NULL AS BIGINT) as input_token_sum,
					CAST(NULL AS BIGINT) as cache_read_token_sum,
					CAST(NULL AS BIGINT) as cache_write_token_sum,
					CAST(NULL AS BIGINT) as output_token_sum
				FROM requests r
				LEFT JOIN api_keys k ON k.id = r.api_key_id
				WHERE ${ratedWhereClause} AND r.api_key_id IS NOT NULL
				GROUP BY r.api_key_id
				HAVING COUNT(*) > 0
				ORDER BY requests DESC
				LIMIT 10
			) q4`,
			binds: (qp) => [...qp],
		},
		{
			section: "accountModelUsage",
			label: "q5",
			sql: `			SELECT * FROM (
				SELECT
					'account_model_usage' as data_type,
					COALESCE(a.name, 'Unknown') as name,
					r.model as secondary_name,
					COUNT(*) as count,
					CAST(NULL AS BIGINT) as requests,
					CAST(NULL AS DOUBLE PRECISION) as success_rate,
					CAST(NULL AS DOUBLE PRECISION) as cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as plan_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as api_cost_usd,
					CAST(NULL AS DOUBLE PRECISION) as total_cost_usd,
					CAST(NULL AS BIGINT) as total_tokens,
					CAST(NULL AS BIGINT) as measured_requests,
					CAST(NULL AS BIGINT) as inferred_requests,
					CAST(NULL AS BIGINT) as ambiguous_requests,
					CAST(NULL AS BIGINT) as input_token_sum,
					CAST(NULL AS BIGINT) as cache_read_token_sum,
					CAST(NULL AS BIGINT) as cache_write_token_sum,
					CAST(NULL AS BIGINT) as output_token_sum
				FROM requests r
				LEFT JOIN accounts a ON a.id = r.account_used
				WHERE ${whereClause} AND r.model IS NOT NULL
				GROUP BY COALESCE(a.name, 'Unknown'), r.model
				HAVING COUNT(*) > 0
				ORDER BY count DESC
				LIMIT 50
			) q5`,
			binds: (qp) => [...qp],
		},
		{
			section: "projectBreakdown",
			label: "q6",
			sql: `			SELECT * FROM (
				SELECT
					'project_breakdown' as data_type,
					-- Raw column, no COALESCE: a historical row literally named
					-- 'no-project' stays a distinct project rather than merging
					-- into the NULL bucket, which q7 owns.
					r.project as name,
					CAST(NULL AS TEXT) as secondary_name,
					CAST(NULL AS BIGINT) as count,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					CAST(NULL AS DOUBLE PRECISION) as cost_usd,
					SUM(CASE WHEN r.billing_type = 'plan' THEN COALESCE(r.cost_usd, 0) ELSE 0 END) as plan_cost_usd,
					SUM(CASE WHEN COALESCE(r.billing_type, 'api') != 'plan' THEN COALESCE(r.cost_usd, 0) ELSE 0 END) as api_cost_usd,
					SUM(COALESCE(r.cost_usd, 0)) as total_cost_usd,
					SUM(COALESCE(r.total_tokens, 0)) as total_tokens,
					-- Attribution coverage for this bucket. measured_requests is
					-- the ONLY honest denominator for the inference share: rows
					-- written before the column existed carry SQL NULL and would
					-- otherwise dilute every range that spans the deploy.
					SUM(CASE WHEN r.project_attribution_source IS NOT NULL THEN 1 ELSE 0 END) as measured_requests,
					SUM(CASE WHEN r.project_attribution_source = 'session_inherited' THEN 1 ELSE 0 END) as inferred_requests,
					SUM(CASE WHEN r.project_attribution_source = 'session_ambiguous' THEN 1 ELSE 0 END) as ambiguous_requests,
					SUM(COALESCE(r.input_tokens, 0)) as input_token_sum,
					SUM(COALESCE(r.cache_read_input_tokens, 0)) as cache_read_token_sum,
					SUM(COALESCE(r.cache_creation_input_tokens, 0)) as cache_write_token_sum,
					SUM(COALESCE(r.output_tokens, 0)) as output_token_sum
				FROM requests r
				WHERE ${ratedWhereClause} AND r.project IS NOT NULL
				-- Positional: "GROUP BY name" would bind to a source column if
				-- one existed; 2 pins the grouping to the project label
				-- (column 1 is the constant data_type).
				GROUP BY 2
				ORDER BY total_tokens DESC
				LIMIT ${PROJECT_BREAKDOWN_LIMIT}
			) q6`,
			binds: (qp) => [...qp],
		},
		{
			section: "projectBreakdown",
			label: "q7",
			sql: `			SELECT * FROM (
				SELECT
					'project_breakdown_none' as data_type,
					-- The no-project bucket. Ungrouped aggregate over the NULL
					-- rows, so the branch is never subject to q6's top-N cut;
					-- HAVING suppresses the single all-NULL row a bare aggregate
					-- would otherwise return for an empty match.
					CAST(NULL AS TEXT) as name,
					CAST(NULL AS TEXT) as secondary_name,
					CAST(NULL AS BIGINT) as count,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					CAST(NULL AS DOUBLE PRECISION) as cost_usd,
					SUM(CASE WHEN r.billing_type = 'plan' THEN COALESCE(r.cost_usd, 0) ELSE 0 END) as plan_cost_usd,
					SUM(CASE WHEN COALESCE(r.billing_type, 'api') != 'plan' THEN COALESCE(r.cost_usd, 0) ELSE 0 END) as api_cost_usd,
					SUM(COALESCE(r.cost_usd, 0)) as total_cost_usd,
					SUM(COALESCE(r.total_tokens, 0)) as total_tokens,
					SUM(CASE WHEN r.project_attribution_source IS NOT NULL THEN 1 ELSE 0 END) as measured_requests,
					SUM(CASE WHEN r.project_attribution_source = 'session_inherited' THEN 1 ELSE 0 END) as inferred_requests,
					SUM(CASE WHEN r.project_attribution_source = 'session_ambiguous' THEN 1 ELSE 0 END) as ambiguous_requests,
					SUM(COALESCE(r.input_tokens, 0)) as input_token_sum,
					SUM(COALESCE(r.cache_read_input_tokens, 0)) as cache_read_token_sum,
					SUM(COALESCE(r.cache_creation_input_tokens, 0)) as cache_write_token_sum,
					SUM(COALESCE(r.output_tokens, 0)) as output_token_sum
				FROM requests r
				WHERE ${ratedWhereClause} AND r.project IS NULL
				HAVING COUNT(*) > 0
			) q7`,
			binds: (qp) => [...qp],
		},
	];
}

export function createAnalyticsHandler(context: APIContext) {
	return async (params: URLSearchParams): Promise<Response> => {
		const db = context.dbOps.getAdapter();

		// Section scoping. Parsed here as well as on the main thread (see
		// analytics-runner) because this handler is also reachable directly —
		// tests, and the no-db-path fallback that skips the worker entirely.
		const parsedSections = parseSectionsParam(params.get("sections"));
		if (!parsedSections.ok) {
			return errorResponse(BadRequest(parsedSections.message));
		}
		const isUnscoped = parsedSections.sections === null;
		const resolvedSections = parsedSections.sections ?? allSections();
		const requestedSections = new Set<AnalyticsSection>(resolvedSections);
		/** Should this query phase run? Absent `sections` param => everything. */
		const want = (section: AnalyticsSection): boolean =>
			requestedSections.has(section);

		const range = params.get("range") ?? "24h";
		// `startMs: null` means "no cutoff" (the all-time range): the timestamp
		// predicate is omitted from the WHERE clause entirely rather than
		// degenerating to `timestamp > 0`.
		const bucket = getRangeConfig(range);
		const startMs =
			bucket.windowMs === null ? null : Date.now() - bucket.windowMs;
		const mode = params.get("mode") ?? "normal";
		const isCumulative = mode === "cumulative";

		// Extract filters. Parsed and compiled by the shared modules the
		// stops-history read uses, so a panel selection narrows both surfaces the
		// same way — the predicates and their bind order are pinned by
		// database/repositories/request-filters.
		const filters = parseAnalyticsRequestFilters(params);

		// Build filter conditions. The timestamp bound is structurally omitted
		// for the all-time range (startMs === null) instead of widening to
		// `timestamp > 0`, and it comes FIRST so the filter binds keep the order
		// the shared builder emits them in.
		const conditions: string[] = [];
		const queryParams: (string | number)[] = [];
		if (startMs !== null) {
			conditions.push("r.timestamp > ?");
			queryParams.push(startMs);
		}
		/**
		 * Does this query carry a selective predicate on `requests`?
		 *
		 * Exactly `startMs !== null` — the flag that decided whether
		 * `r.timestamp > ?` entered the WHERE clause just above. The two
		 * `active_sessions` queries use it to pin join order; see the
		 * comment at the `active_sessions` CTE for why.
		 */
		const pinRequestsFirst = startMs !== null;

		const filterSql = buildRequestFilterConditions(filters, "r");
		conditions.push(...filterSql.conditions);
		queryParams.push(...filterSql.binds);

		// range=all with no filters leaves no conditions; keep the WHERE slot
		// valid with a constant-true predicate.
		const whereClause =
			conditions.length > 0 ? conditions.join(" AND ") : "1=1";
		// The selection narrowed to requests with an outcome. Chosen per query
		// rather than folded into whereClause: a query whose own predicate
		// already leaves the unrated rows out keeps its index covering by
		// taking whereClause (see ratedOutcomeSql). Bind-free, so it sits last
		// without shifting a positional bind.
		const ratedWhereClause = `${whereClause} AND ${ratedOutcomeSql("r")}`;
		// The same exclusion for a read that joins request_routing, keyed on
		// rr.request_id so the requests side stays on the index it covers; one
		// bind, placed where the clause sits.
		const ratedRoutingClause = withoutUnratedRequestSinceSql("rr.request_id");
		const ratedRoutingBind = startMs ?? 0;

		try {
			const analyticsStartedAt = performance.now();
			const phaseTimings: PhaseTiming[] = [];
			// Check if we need per-model time series
			const includeModelBreakdown = params.get("modelBreakdown") === "true";

			/**
			 * Run one gated query phase. A phase whose section was not requested
			 * is skipped entirely (no query, no timing entry) and yields
			 * `undefined` — which the response assembly turns into an OMITTED
			 * field, never a zero-filled one.
			 */
			const runPhase = async <T>(
				phase: string,
				enabled: boolean,
				run: () => Promise<T>,
			): Promise<T | undefined> => {
				if (!enabled) return undefined;
				const startedAt = performance.now();
				const result = await run();
				recordPhase(phaseTimings, phase, startedAt);
				return result;
			};

			// Aggregate the filtered rows once. Scalar subqueries for each metric
			// made SQLite repeat the range scan 18 times (including four table
			// lookups for attribution); one aggregate preserves empty/NULL semantics.
			const consolidatedResult = await runPhase("totals", want("totals"), () =>
				db.get<
					CostCoverageRow & {
						total_requests: number;
						success_rate: number;
						avg_response_time: number;
						total_tokens: number;
						total_cost_usd: number;
						plan_cost_usd: number;
						api_cost_usd: number;
						cache_hit_rate: number;
						avg_tokens_per_second: number;
						active_accounts: number;
						input_tokens: number;
						cache_read_input_tokens: number;
						cache_creation_input_tokens: number;
						output_tokens: number;
						attribution_measured: number;
						attribution_none: number;
						attribution_inherited: number;
						attribution_ambiguous: number;
					}
				>(
					`
				WITH filtered_requests AS (
					SELECT * FROM requests r
					WHERE ${ratedWhereClause}
				)
				SELECT
					COUNT(*) as total_requests,
					SUM(CASE WHEN success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					AVG(response_time_ms) as avg_response_time,
					SUM(COALESCE(total_tokens, 0)) as total_tokens,
					SUM(COALESCE(cost_usd, 0)) as total_cost_usd,
					SUM(CASE WHEN billing_type = 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as plan_cost_usd,
					SUM(CASE WHEN COALESCE(billing_type, 'api') != 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as api_cost_usd,
					${costCoverageSql("COALESCE(billing_type, 'api') != 'plan'")},
					SUM(COALESCE(cache_read_input_tokens, 0)) * 100.0 /
						NULLIF(SUM(COALESCE(input_tokens, 0) + COALESCE(cache_read_input_tokens, 0) + COALESCE(cache_creation_input_tokens, 0)), 0) as cache_hit_rate,
					AVG(CASE WHEN ${SPEED_IN_RANGE_SQL} THEN output_tokens_per_second END) as avg_tokens_per_second,
					COUNT(DISTINCT COALESCE(account_used, ?)) as active_accounts,
					SUM(COALESCE(input_tokens, 0)) as input_tokens,
					SUM(COALESCE(cache_read_input_tokens, 0)) as cache_read_input_tokens,
					SUM(COALESCE(cache_creation_input_tokens, 0)) as cache_creation_input_tokens,
					SUM(COALESCE(output_tokens, 0)) as output_tokens,
					-- Project-attribution coverage over the WHOLE filtered range.
					-- Deliberately computed here and not by summing the
					-- project_breakdown branch: that branch is truncated to the
					-- top-N projects, so summing it would report full coverage
					-- while unmeasured rows sit outside the cut.
					SUM(CASE WHEN project_attribution_source IS NOT NULL THEN 1 ELSE 0 END) as attribution_measured,
					SUM(CASE WHEN project_attribution_source = 'none' THEN 1 ELSE 0 END) as attribution_none,
					SUM(CASE WHEN project_attribution_source = 'session_inherited' THEN 1 ELSE 0 END) as attribution_inherited,
					SUM(CASE WHEN project_attribution_source = 'session_ambiguous' THEN 1 ELSE 0 END) as attribution_ambiguous
				FROM filtered_requests
			`,
					[...queryParams, NO_ACCOUNT_ID],
				),
			);

			// Fixed-window burn-rate aggregates. Independent of the user's range
			// or filters so "Avg / day" and "Avg / week" stay stable when the
			// dashboard range filter changes. Divisor is clamped to the actual
			// age of the data so thin history (e.g. the proxy was started 3 days
			// ago) doesn't get padded with imaginary zero days.
			const dayMs = 24 * 60 * 60 * 1000;
			const nowMs = Date.now();
			const sevenDayStart = nowMs - 7 * dayMs;
			const thirtyDayStart = nowMs - 30 * dayMs;
			const burnRateResult = await runPhase("burn_rate", want("totals"), () =>
				db.get<{
					plan_cost_7d: number;
					api_cost_7d: number;
					plan_cost_30d: number;
					api_cost_30d: number;
					first_plan_ts: number | null;
					first_api_ts: number | null;
				}>(
					`
				SELECT
					SUM(CASE WHEN timestamp > ? AND billing_type = 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as plan_cost_7d,
					SUM(CASE WHEN timestamp > ? AND COALESCE(billing_type, 'api') != 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as api_cost_7d,
					SUM(CASE WHEN billing_type = 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as plan_cost_30d,
					SUM(CASE WHEN COALESCE(billing_type, 'api') != 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as api_cost_30d,
					MIN(CASE WHEN billing_type = 'plan' THEN timestamp ELSE NULL END) as first_plan_ts,
					MIN(CASE WHEN COALESCE(billing_type, 'api') != 'plan' THEN timestamp ELSE NULL END) as first_api_ts
				FROM requests
				WHERE timestamp > ? AND ${ratedOutcomeSql("requests")}
			`,
					[sevenDayStart, sevenDayStart, thirtyDayStart],
				),
			);
			const planCost7d = Number(burnRateResult?.plan_cost_7d) || 0;
			const apiCost7d = Number(burnRateResult?.api_cost_7d) || 0;
			const planCost30d = Number(burnRateResult?.plan_cost_30d) || 0;
			const apiCost30d = Number(burnRateResult?.api_cost_30d) || 0;
			const firstPlanTs =
				burnRateResult?.first_plan_ts != null
					? Number(burnRateResult.first_plan_ts)
					: null;
			const firstApiTs =
				burnRateResult?.first_api_ts != null
					? Number(burnRateResult.first_api_ts)
					: null;
			const avgDailyPlanCostUsd =
				planCost7d /
				effectiveBurnRateDays(firstPlanTs, sevenDayStart, 7, nowMs);
			const avgDailyApiCostUsd =
				apiCost7d / effectiveBurnRateDays(firstApiTs, sevenDayStart, 7, nowMs);
			const avgWeeklyPlanCostUsd =
				(planCost30d /
					effectiveBurnRateDays(firstPlanTs, thirtyDayStart, 30, nowMs)) *
				7;
			const avgWeeklyApiCostUsd =
				(apiCost30d /
					effectiveBurnRateDays(firstApiTs, thirtyDayStart, 30, nowMs)) *
				7;

			// Global output-speed percentiles for the headline tiles. Median (p50)
			// is the robust "typical" speed; p95 is the honest fast end. Both are
			// artifact-filtered via the sanity ceiling and computed with the same
			// PERCENT_RANK ranked-CTE pattern used for p95 response time below
			// (uses a PERCENT_RANK CTE rather than PERCENTILE_CONT).
			const speedTotals = await runPhase(
				"speed_totals",
				want("speedTotals"),
				() =>
					db.get<{
						median_tokens_per_second: number | null;
						p95_tokens_per_second: number | null;
					}>(
						`
				WITH filtered_speed AS (
					SELECT output_tokens_per_second AS otps
					FROM requests r
					WHERE ${whereClause}
						AND ${SPEED_IN_RANGE_SQL}
				),
				ranked_speed AS (
					SELECT otps, PERCENT_RANK() OVER (ORDER BY otps) AS pr
					FROM filtered_speed
				)
				SELECT
					MIN(CASE WHEN pr >= 0.5 THEN otps END) as median_tokens_per_second,
					MIN(CASE WHEN pr >= 0.95 THEN otps END) as p95_tokens_per_second
				FROM ranked_speed
			`,
						queryParams,
					),
			);
			const medianTokensPerSecond =
				speedTotals?.median_tokens_per_second != null
					? Number(speedTotals.median_tokens_per_second)
					: null;
			const p95TokensPerSecond =
				speedTotals?.p95_tokens_per_second != null
					? Number(speedTotals.p95_tokens_per_second)
					: null;

			// Get time series data
			const timeSeries = await runPhase("time_series", want("timeSeries"), () =>
				db.query<{
					ts: number;
					model?: string;
					requests: number;
					tokens: number;
					cost_usd: number;
					plan_cost_usd: number;
					api_cost_usd: number;
					success_rate: number;
					error_rate: number;
					cache_hit_rate: number;
					avg_response_time: number;
					avg_tokens_per_second: number | null;
				}>(
					`
				SELECT
					(timestamp / ?) * ? as ts,
					${includeModelBreakdown ? "model," : ""}
					COUNT(*) as requests,
					SUM(COALESCE(total_tokens, 0)) as tokens,
					SUM(COALESCE(cost_usd, 0)) as cost_usd,
					SUM(CASE WHEN billing_type = 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as plan_cost_usd,
					SUM(CASE WHEN COALESCE(billing_type, 'api') != 'plan' THEN COALESCE(cost_usd, 0) ELSE 0 END) as api_cost_usd,
					SUM(CASE WHEN success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					SUM(CASE WHEN success = FALSE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as error_rate,
					SUM(COALESCE(cache_read_input_tokens, 0)) * 100.0 /
						NULLIF(SUM(COALESCE(input_tokens, 0) + COALESCE(cache_read_input_tokens, 0) + COALESCE(cache_creation_input_tokens, 0)), 0) as cache_hit_rate,
					AVG(response_time_ms) as avg_response_time,
					AVG(CASE WHEN ${SPEED_IN_RANGE_SQL} THEN output_tokens_per_second END) as avg_tokens_per_second
				FROM requests r
				WHERE ${ratedWhereClause} ${includeModelBreakdown ? "AND model IS NOT NULL" : ""}
				GROUP BY ts${includeModelBreakdown ? ", model" : ""}
				ORDER BY ts${includeModelBreakdown ? ", model" : ""}
			`,
					[bucket.bucketMs, bucket.bucketMs, ...queryParams],
				),
			);

			// Additional data (model distribution, account performance, cost by
			// model, api key performance, account model usage, project breakdown).
			// Only the requested branches are emitted, and each contributes its own
			// binds in branch order — see AdditionalDataBranch.
			const additionalBranches = additionalDataBranches(
				whereClause,
				ratedWhereClause,
			).filter((branch) => want(branch.section));
			const additionalData =
				(await runPhase("additional_data", additionalBranches.length > 0, () =>
					db.query<AdditionalDataRow>(
						additionalBranches
							.map((branch) => branch.sql)
							.join("\n\n\t\t\tUNION ALL\n\n"),
						additionalBranches.flatMap((branch) => branch.binds(queryParams)),
					),
				)) ?? [];

			// Parse the combined results
			const modelDistribution = !want("modelDistribution")
				? undefined
				: foldSubstitutedModelRows(
						additionalData
							.filter((row) => row.data_type === "model_distribution")
							.map((row) => ({
								row: { model: row.name, count: Number(row.count) || 0 },
								packedOrigin: row.secondary_name,
							})),
						(into, from) => {
							into.count += from.count;
						},
					).sort((a, b) => b.count - a.count);

			const accountPerformance = !want("accountPerformance")
				? undefined
				: additionalData
						.filter((row) => row.data_type === "account_performance")
						.map((row) => ({
							name: row.name,
							requests: Number(row.requests) || 0,
							successRate: Number(row.success_rate) || 0,
							planCostUsd: Number(row.plan_cost_usd) || 0,
							apiCostUsd: Number(row.api_cost_usd) || 0,
							totalCostUsd: Number(row.total_cost_usd) || 0,
						}));

			const costByModel = !want("costByModel")
				? undefined
				: foldSubstitutedModelRows(
						additionalData
							.filter((row) => row.data_type === "cost_by_model")
							.map((row) => ({
								row: {
									model: row.name,
									costUsd: Number(row.cost_usd) || 0,
									requests: Number(row.requests) || 0,
									totalTokens: Number(row.total_tokens) || 0,
								},
								packedOrigin: row.secondary_name,
							})),
						(into, from) => {
							into.costUsd += from.costUsd;
							into.requests += from.requests;
							into.totalTokens += from.totalTokens;
						},
					).sort((a, b) => b.costUsd - a.costUsd);

			const apiKeyPerformance = !want("apiKeyPerformance")
				? undefined
				: additionalData
						.filter(
							// q4 selects r.api_key_id into secondary_name and its WHERE
							// excludes NULL ids, so this narrowing drops nothing — it keeps
							// `id` a string without inventing a value for a row the SQL
							// cannot produce.
							(row): row is AdditionalDataRow & { secondary_name: string } =>
								row.data_type === "api_key_performance" &&
								row.secondary_name !== null,
						)
						.map((row) => ({
							// The id is what the `apiKeys` filter matches on, and it
							// survives both a rename and a hard delete. `name` is the
							// display label only — it is NOT an identity.
							id: row.secondary_name,
							name: row.name,
							requests: Number(row.requests) || 0,
							successRate: Number(row.success_rate) || 0,
						}));

			const accountModelUsage = !want("accountModelUsage")
				? undefined
				: additionalData
						.filter((row) => row.data_type === "account_model_usage")
						.map((row) => ({
							account: row.name,
							model: row.secondary_name ?? "Unknown",
							count: Number(row.count) || 0,
						}));

			// Per-API-key × model request counts, STANDALONE rather than a UNION
			// branch: the shared UNION row shape carries two string columns (`name`,
			// `secondary_name`) and this section needs three — the key's id, its
			// display label, and the model.
			//
			// No LIMIT: the rows are bounded by keys × models (26 pairs over 7 days
			// on the live database), and truncating them would make the donut's
			// slices stop summing to the request count shown beside it. No
			// `model IS NOT NULL` either, for the same reason — ~1.2% of rows over
			// 7 days carry no model and they are real requests.
			//
			// Grouping on `r.api_key_id` collapses a renamed key onto one entry,
			// and NULL ids group together as the no-key bucket.
			const apiKeyModelUsageRows =
				(await runPhase("api_key_model_usage", want("apiKeyModelUsage"), () =>
					db.query<{
						api_key_id: string | null;
						name: string;
						model: string;
						count: number;
					}>(
						`SELECT
					r.api_key_id AS api_key_id,
					MAX(COALESCE(k.name, r.api_key_name, 'No key')) AS name,
					COALESCE(r.model, 'Unknown') AS model,
					COUNT(*) AS count
				FROM requests r
				LEFT JOIN api_keys k ON k.id = r.api_key_id
				WHERE ${ratedWhereClause}
				GROUP BY r.api_key_id, COALESCE(r.model, 'Unknown')
				ORDER BY count DESC`,
						queryParams,
					),
				)) ?? [];

			// One label per id, chosen from the id's biggest row (ties broken
			// lexicographically). A hard-deleted key keeps only the snapshot name
			// each request row happened to carry, and those can differ per model
			// ("retired-key" vs "retired-key-older"); without this the same key
			// would appear as two legend entries.
			const apiKeyModelUsage = !want("apiKeyModelUsage")
				? undefined
				: (() => {
						const labels = new Map<string, { label: string; count: number }>();
						for (const row of apiKeyModelUsageRows) {
							const key = row.api_key_id ?? "";
							const count = Number(row.count) || 0;
							const current = labels.get(key);
							if (
								!current ||
								count > current.count ||
								(count === current.count && row.name < current.label)
							) {
								labels.set(key, { label: row.name, count });
							}
						}
						return apiKeyModelUsageRows.map((row) => ({
							apiKeyId: row.api_key_id,
							apiKey: labels.get(row.api_key_id ?? "")?.label ?? row.name,
							model: row.model,
							count: Number(row.count) || 0,
						}));
					})();

			const toProjectRow = (row: (typeof additionalData)[number]) => ({
				// q6 selects the raw r.project column and q7 selects a literal
				// NULL, so unlike the other branches `name` can be SQL NULL here
				// (the no-project bucket).
				project: (row.name as string | null) ?? null,
				requests: Number(row.requests) || 0,
				successRate: Number(row.success_rate) || 0,
				planCostUsd: Number(row.plan_cost_usd) || 0,
				apiCostUsd: Number(row.api_cost_usd) || 0,
				totalCostUsd: Number(row.total_cost_usd) || 0,
				totalTokens: Number(row.total_tokens) || 0,
				measuredRequests: Number(row.measured_requests) || 0,
				inferredRequests: Number(row.inferred_requests) || 0,
				ambiguousRequests: Number(row.ambiguous_requests) || 0,
				tokenBreakdown: {
					inputTokens: Number(row.input_token_sum) || 0,
					cacheReadInputTokens: Number(row.cache_read_token_sum) || 0,
					cacheCreationInputTokens: Number(row.cache_write_token_sum) || 0,
					outputTokens: Number(row.output_token_sum) || 0,
				},
			});

			// The no-project bucket comes from its own untruncated branch (q7),
			// so it survives however many named projects the range holds. It is
			// merged back into the same array the dashboard already renders and
			// the combined rows are re-sorted, keeping the documented
			// "ordered by total tokens" contract that a plain append would break.
			const projectBreakdown = !want("projectBreakdown")
				? undefined
				: [
						...additionalData
							.filter((row) => row.data_type === "project_breakdown")
							.map(toProjectRow),
						...additionalData
							.filter((row) => row.data_type === "project_breakdown_none")
							.map(toProjectRow),
					].sort((a, b) => b.totalTokens - a.totalTokens);

			// Range-wide attribution coverage. Read from the totals query rather
			// than summed from projectBreakdown, which only carries the top-N
			// projects and would claim full coverage for a range whose unmeasured
			// rows fall outside the cut.
			const projectAttributionCoverage = !want("totals")
				? undefined
				: {
						total: Number(consolidatedResult?.total_requests) || 0,
						measured: Number(consolidatedResult?.attribution_measured) || 0,
						none: Number(consolidatedResult?.attribution_none) || 0,
						inherited: Number(consolidatedResult?.attribution_inherited) || 0,
						ambiguous: Number(consolidatedResult?.attribution_ambiguous) || 0,
					};

			// Get model performance metrics. Speed percentiles (median/p95) are
			// computed over a separately-filtered row set (plausible speeds only)
			// from the response-time percentiles, so artifact rows and rows
			// missing a speed sample never pollute each other's PERCENT_RANK
			// windows. The two aggregates are joined back per model and tier.
			const modelPerfData =
				(await runPhase("model_performance", want("modelPerformance"), () =>
					db.query<{
						model: string;
						service_tier: ServiceTierGroup;
						avg_response_time: number;
						max_response_time: number;
						total_requests: number;
						error_count: number;
						error_rate: number;
						p95_response_time: number | null;
						speed_sample_count: number | null;
						median_tokens_per_second: number | null;
						p95_tokens_per_second: number | null;
					}>(
						`
				-- MATERIALIZED: both percentile halves read the range once
				-- (pinned by analytics-query-plans.test.ts).
				WITH filtered AS MATERIALIZED (
					SELECT
						model,
						${SERVED_SERVICE_TIER} AS service_tier,
						response_time_ms,
						output_tokens_per_second,
						success
					FROM requests r
					WHERE ${whereClause}
						AND model IS NOT NULL
						AND response_time_ms IS NOT NULL
				),
				-- Rank MODELS, then keep every tier of each: a LIMIT over tier
				-- rows would let one model's priority row push another model out.
				top_models AS (
					SELECT model, COUNT(*) AS model_requests
					FROM filtered
					GROUP BY model
					ORDER BY model_requests DESC
					LIMIT 10
				),
				resp_ranked AS (
					SELECT
						model,
						service_tier,
						response_time_ms,
						success,
						PERCENT_RANK() OVER (
							PARTITION BY model, service_tier
							ORDER BY response_time_ms
						) AS pr_resp
					FROM filtered
				),
				speed_ranked AS (
					SELECT
						model,
						service_tier,
						output_tokens_per_second,
						PERCENT_RANK() OVER (
							PARTITION BY model, service_tier
							ORDER BY output_tokens_per_second
						) AS pr_speed
					FROM filtered
					WHERE ${SPEED_IN_RANGE_SQL}
				),
				resp_agg AS (
					SELECT
						model,
						service_tier,
						AVG(response_time_ms) as avg_response_time,
						MAX(response_time_ms) as max_response_time,
						COUNT(*) as total_requests,
						SUM(CASE WHEN success = FALSE THEN 1 ELSE 0 END) as error_count,
						SUM(CASE WHEN success = FALSE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as error_rate,
						MIN(CASE WHEN pr_resp >= 0.95 THEN response_time_ms END) as p95_response_time
					FROM resp_ranked
					GROUP BY model, service_tier
				),
				speed_agg AS (
					SELECT
						model,
						service_tier,
						COUNT(*) as speed_sample_count,
						-- PERCENT_RANK is 0 for a single-row partition, so the
						-- pr>=0.5 / pr>=0.95 selectors return NULL with <2 samples.
						-- Fall back to the lone value (MIN/MAX over the 1 row) so a
						-- model with a sample still shows a number, consistent with
						-- speed_sample_count > 0.
						COALESCE(MIN(CASE WHEN pr_speed >= 0.5 THEN output_tokens_per_second END), MIN(output_tokens_per_second)) as median_tokens_per_second,
						COALESCE(MIN(CASE WHEN pr_speed >= 0.95 THEN output_tokens_per_second END), MAX(output_tokens_per_second)) as p95_tokens_per_second
					FROM speed_ranked
					GROUP BY model, service_tier
				)
				SELECT
					ra.model,
					ra.service_tier,
					ra.avg_response_time,
					ra.max_response_time,
					ra.total_requests,
					ra.error_count,
					ra.error_rate,
					ra.p95_response_time,
					sa.speed_sample_count,
					sa.median_tokens_per_second,
					sa.p95_tokens_per_second
				FROM resp_agg ra
				JOIN top_models tm ON tm.model = ra.model
				LEFT JOIN speed_agg sa
					ON sa.model = ra.model AND sa.service_tier = ra.service_tier
				ORDER BY tm.model_requests DESC, ra.model,
					CASE ra.service_tier WHEN 'standard' THEN 0 ELSE 1 END
			`,
						queryParams,
					),
				)) ?? [];

			const modelPerformance = !want("modelPerformance")
				? undefined
				: modelPerfData.map((modelData) => ({
						model: modelData.model,
						serviceTier: modelData.service_tier,
						avgResponseTime: Number(modelData.avg_response_time) || 0,
						p95ResponseTime:
							Number(modelData.p95_response_time) ||
							Number(modelData.max_response_time) ||
							Number(modelData.avg_response_time) ||
							0,
						errorRate: Number(modelData.error_rate) || 0,
						medianTokensPerSecond:
							modelData.median_tokens_per_second != null
								? Number(modelData.median_tokens_per_second)
								: null,
						p95TokensPerSecond:
							modelData.p95_tokens_per_second != null
								? Number(modelData.p95_tokens_per_second)
								: null,
						speedSampleCount: Number(modelData.speed_sample_count) || 0,
					}));

			// Per-model output-speed-over-time: median (p50) tok/s per time bucket
			// per model, artifact-filtered. Always per-model and independent of the
			// main chart's modelBreakdown toggle. HAVING count >= 3 drops buckets
			// too thin for a meaningful median (a 1-2 sample p50 is just noise).
			const speedTimeSeriesData =
				(await runPhase("speed_time_series", want("speedTimeSeries"), () =>
					db.query<{
						ts: number;
						model: string;
						median_tps: number | null;
						sample_count: number;
					}>(
						`
				WITH bucketed AS (
					SELECT
						(timestamp / ?) * ? AS ts,
						model,
						output_tokens_per_second AS otps
					FROM requests r
					WHERE ${whereClause}
						AND model IS NOT NULL
						AND ${SPEED_IN_RANGE_SQL}
				),
				ranked AS (
					SELECT
						ts,
						model,
						otps,
						PERCENT_RANK() OVER (PARTITION BY ts, model ORDER BY otps) AS pr
					FROM bucketed
				)
				SELECT
					ts,
					model,
					MIN(CASE WHEN pr >= 0.5 THEN otps END) as median_tps,
					COUNT(*) as sample_count
				FROM ranked
				GROUP BY ts, model
				HAVING COUNT(*) >= 3
				ORDER BY ts, model
			`,
						[bucket.bucketMs, bucket.bucketMs, ...queryParams],
					),
				)) ?? [];

			const speedTimeSeries: SpeedTimePoint[] | undefined = !want(
				"speedTimeSeries",
			)
				? undefined
				: speedTimeSeriesData
						.filter((row) => row.median_tps != null)
						.map((row) => ({
							ts: Number(row.ts),
							model: row.model,
							medianTps: Number(row.median_tps),
						}));

			// Safety refusals and the fallback-credit retries that redeem them.
			//
			// Four statements rather than a UNION: they have three different shapes
			// (bucketed counts, a provider/category grouping that needs the accounts
			// join, and a model-pair grouping) and one scalar, and the partial index
			// idx_requests_refusal_fallback covers the first three exactly. The
			// eligibility count is deliberately NOT filtered to refusals — it is the
			// denominator for the share.
			const refusalFallbackData = await runPhase(
				"refusal_fallbacks",
				want("refusalFallbacks"),
				async () => {
					const [timeSeries, byCategory, byModelPair, eligible] =
						await Promise.all([
							db.query<{
								ts: number;
								refusals: number;
								fallback_retries: number;
							}>(
								`SELECT
					(timestamp / ?) * ? AS ts,
					SUM(refusal_category IS NOT NULL) AS refusals,
					SUM(fallback_credit_claimed = 1) AS fallback_retries
				FROM requests r
				WHERE ${ratedWhereClause}
					AND (refusal_category IS NOT NULL OR fallback_credit_claimed = 1)
				GROUP BY ts
				ORDER BY ts`,
								[bucket.bucketMs, bucket.bucketMs, ...queryParams],
							),
							db.query<{
								provider: string | null;
								category: string;
								count: number;
							}>(
								// Same accounts join the account-performance branch uses:
								// the refusal vocabulary is the PROVIDER's, so the category
								// is only readable next to the provider that named it.
								`SELECT a.provider AS provider, r.refusal_category AS category, COUNT(*) AS count
				FROM requests r
				LEFT JOIN accounts a ON a.id = r.account_used
				WHERE ${whereClause} AND r.refusal_category IS NOT NULL
				GROUP BY a.provider, r.refusal_category
				ORDER BY count DESC`,
								queryParams,
							),
							db.query<{
								from_model: string | null;
								to_model: string | null;
								count: number;
							}>(
								`SELECT fallback_from_model AS from_model, requested_model AS to_model, COUNT(*) AS count
				FROM requests r
				WHERE ${ratedWhereClause} AND fallback_credit_claimed = 1
				GROUP BY fallback_from_model, requested_model
				ORDER BY count DESC`,
								queryParams,
							),
							db.get<{ n: number }>(
								// The denominator: completed /v1/messages rows that
								// RECORDED a stop reason. Rows written before this feature
								// carry none and are excluded, so a range spanning the
								// deploy reports the share over the traffic it can actually
								// see rather than diluting it with history.
								`SELECT COUNT(*) AS n
				FROM requests r
				WHERE ${whereClause}
					AND path = '/v1/messages'
					AND status_code = 200
					AND stop_reason IS NOT NULL`,
								queryParams,
							),
						]);
					return { timeSeries, byCategory, byModelPair, eligible };
				},
			);

			const refusalFallbacks: RefusalFallbackAnalytics | undefined =
				!refusalFallbackData
					? undefined
					: (() => {
							const timeSeries = refusalFallbackData.timeSeries.map((row) => ({
								ts: Number(row.ts),
								refusals: Number(row.refusals) || 0,
								fallbackRetries: Number(row.fallback_retries) || 0,
							}));
							return {
								totals: {
									// Summed over the buckets rather than queried again: the
									// series already partitions exactly the rows that count,
									// so a separate aggregate could only ever disagree.
									refusals: timeSeries.reduce(
										(sum, point) => sum + point.refusals,
										0,
									),
									fallbackRetries: timeSeries.reduce(
										(sum, point) => sum + point.fallbackRetries,
										0,
									),
									eligibleRequests:
										Number(refusalFallbackData.eligible?.n) || 0,
								},
								timeSeries,
								byCategory: refusalFallbackData.byCategory.map((row) => ({
									provider: row.provider ?? null,
									category: row.category,
									count: Number(row.count) || 0,
								})),
								byModelPair: refusalFallbackData.byModelPair.map((row) => ({
									fromModel: row.from_model ?? null,
									toModel: row.to_model ?? null,
									count: Number(row.count) || 0,
								})),
							};
						})();

			// Distinct-active-sessions series, bucketed by requests.timestamp and
			// split by affinity scope.
			//
			// Bucket on r.timestamp (NOT rr.created_at): the shared whereClause
			// bounds the range on r.timestamp, and every other time series in this
			// handler buckets on r.timestamp too. request_routing.created_at is the
			// request START time while requests.timestamp is the persist/completion
			// time — for long agentic turns those differ by the whole request
			// duration, so bucketing on created_at could place a point outside the
			// filtered window and misalign this panel against the others. Using
			// r.timestamp keeps the time axis consistent with the range filter and
			// with every sibling chart.
			//
			// Base table is request_routing INNER JOIN requests (deliberately
			// asymmetric with the routing panels above, which LEFT JOIN so untracked
			// requests still show up as an "untracked" account flow): a request with
			// no affinity_key_hash was never a tracked session, so it must not count
			// toward any session gauge. The JOIN back to requests is what makes the
			// shared whereClause (range + account/model/apiKey/project/status)
			// apply identically to this panel — filtering the same rows every other
			// panel filters.
			//
			// Per-bucket PRESENCE semantics: a session whose requests span multiple
			// buckets is counted once in EACH bucket it touches (COUNT(DISTINCT hash)
			// GROUP BY bucket), so the series is NOT summable to a range total. The
			// 'total' row is a separate COUNT(DISTINCT hash) across the whole filtered
			// range, counting each session exactly once — that is the honest headline.
			//
			// Param order: queryParams and the rated-routing bind (both inside the
			// CTE, which is emitted first in the SQL string) precede the two bucket
			// placeholders (the bucket sub-select comes after the CTE).
			//
			// The CTE is MATERIALIZED: both the total and the buckets read it, and
			// inlined into each UNION branch the join ran twice.
			//
			// JOIN ORDER IS PINNED, CONDITIONALLY. `CROSS JOIN` in SQLite is not a
			// cartesian product: it is the documented way to force the left table to
			// be the outer loop. Only that freedom differs — the join order written
			// in the text is identical either way.
			//
			// Why pin: the live DB's `sqlite_stat1` lags `request_routing`'s real
			// size (71 rows against 362k when this was written). On such numbers a
			// plain JOIN is planned as `SCAN rr` plus a per-row probe into `requests`,
			// which is the wrong way round once a selective `r.timestamp > ?` exists.
			//
			// Why conditional: measured on the live DB, 6h range vs range=all —
			//   active_sessions (total + buckets):  2.31s -> 0.117s | 3.96s -> 4.16s
			//   active_sessions_by_account:         1.94s -> 0.108s | 2.12s -> 2.63s
			// ~20x faster bounded, 5-24% SLOWER at range=all where no `requests`
			// predicate is selective and the planner should be left free. Results were
			// byte-identical in every pair. Do not make this unconditional, and do not
			// "simplify" it back to a plain JOIN.
			const activeSessionRows =
				(await runPhase("active_sessions", want("activeSessions"), () =>
					db.query<{
						row_type: string;
						ts: number | null;
						scope: string | null;
						sessions: number;
					}>(
						`
				WITH session_requests AS MATERIALIZED (
					SELECT
						rr.affinity_key_hash AS hash,
						rr.affinity_scope AS scope,
						r.timestamp AS ts_source
					FROM requests r ${pinRequestsFirst ? "CROSS JOIN" : "JOIN"} request_routing rr ON rr.request_id = r.id
					WHERE rr.affinity_key_hash IS NOT NULL AND ${whereClause}
						AND ${ratedRoutingClause}
				)
				SELECT
					'total' AS row_type,
					CAST(NULL AS INTEGER) AS ts,
					CAST(NULL AS TEXT) AS scope,
					COUNT(DISTINCT hash) AS sessions
				FROM session_requests

				UNION ALL

				SELECT * FROM (
					SELECT
						'bucket' AS row_type,
						(ts_source / ?) * ? AS ts,
						scope,
						COUNT(DISTINCT hash) AS sessions
					FROM session_requests
					WHERE scope IS NOT NULL
					GROUP BY ts, scope
					ORDER BY ts, scope
				)
			`,
						[
							...queryParams,
							ratedRoutingBind,
							bucket.bucketMs,
							bucket.bucketMs,
						],
					),
				)) ?? [];

			// Per-account distinct-session breakdown for the "Active Sessions by
			// account" bar list, across the WHOLE filtered range.
			//
			// Kept as a STANDALONE query rather than a 3rd branch of the
			// activeSessionRows UNION on purpose: that UNION is shaped as
			// (row_type, ts, scope, sessions) for the time-bucketed presence series,
			// whereas this breakdown groups by account (a different key and output
			// shape). Widening the UNION to carry an account column would force NULL
			// account placeholders into the 'total'/'bucket' rows and NULL ts/scope
			// placeholders into these — muddying both. A sibling query is clearer and
			// the JOIN back to requests still applies the identical shared whereClause.
			//
			// PRESENCE, not partition: a session that failed over between two accounts
			// has request_routing rows with different selected_account_id but the same
			// affinity_key_hash, so it is counted under EACH account. This breakdown
			// therefore does NOT sum to totalDistinctSessions — same caveat as
			// timeSeries. NULL selected_account_id collapses to the NO_ACCOUNT_ID
			// sentinel for both id and name.
			//
			// Same conditional `CROSS JOIN` pin as the CTE above, for the same
			// reason and off the same flag — see the measured numbers there.
			const activeSessionsByAccountRows =
				(await runPhase(
					"active_sessions_by_account",
					want("activeSessionsByAccount"),
					() =>
						db.query<{
							account_id: string;
							account_name: string;
							sessions: number;
						}>(
							`SELECT
					COALESCE(rr.selected_account_id, ?) AS account_id,
					COALESCE(a.name, rr.selected_account_id, ?) AS account_name,
					COUNT(DISTINCT rr.affinity_key_hash) AS sessions
				FROM requests r ${pinRequestsFirst ? "CROSS JOIN" : "JOIN"} request_routing rr ON rr.request_id = r.id
				LEFT JOIN accounts a ON a.id = rr.selected_account_id
				WHERE rr.affinity_key_hash IS NOT NULL AND ${whereClause}
					AND ${ratedRoutingClause}
				GROUP BY rr.selected_account_id, a.name
				ORDER BY sessions DESC
				LIMIT ${ACTIVE_SESSIONS_BY_ACCOUNT_LIMIT}`,
							[NO_ACCOUNT_ID, NO_ACCOUNT_ID, ...queryParams, ratedRoutingBind],
						),
				)) ?? [];

			// `activeSessionsByAccount` implies `activeSessions` (see
			// analytics-sections.ts), so perAccount can only be present when the
			// enclosing object is — never a perAccount-only object, which the
			// dashboard's ActiveSessionsPanel would crash on.
			const activeSessions: ActiveSessionsAnalytics | undefined = !want(
				"activeSessions",
			)
				? undefined
				: {
						totalDistinctSessions:
							Number(
								activeSessionRows.find((row) => row.row_type === "total")
									?.sessions,
							) || 0,
						timeSeries: activeSessionRows
							.filter(
								(row) =>
									row.row_type === "bucket" &&
									row.ts != null &&
									row.scope != null,
							)
							.map(
								(row): ActiveSessionsTimePoint => ({
									ts: Number(row.ts),
									scope: row.scope as ActiveSessionsTimePoint["scope"],
									sessions: Number(row.sessions) || 0,
								}),
							),
						...(want("activeSessionsByAccount") && {
							perAccount: activeSessionsByAccountRows.map((row) => ({
								accountId: String(row.account_id),
								accountName: String(row.account_name),
								sessions: Number(row.sessions) || 0,
							})),
						}),
					};

			// Routing analytics: "why did this account get selected?"
			// Requests without request_routing rows predate telemetry and are
			// labeled "untracked" so the overview still shows account flow.
			const routingRows = await runPhase(
				"routing",
				want("routing"),
				async () => {
					const flow = await db.query<{
						strategy: string;
						decision: string;
						account_id: string;
						account_name: string;
						outcome: "success" | "rate_limited" | "error";
						requests: number;
						success_rate: number;
						failover_attempts: number;
					}>(
						`
				SELECT
					COALESCE(rr.strategy, 'untracked') as strategy,
					COALESCE(rr.decision, 'untracked') as decision,
					COALESCE(rr.selected_account_id, r.account_used, ?) as account_id,
					COALESCE(sa.name, ua.name, rr.selected_account_id, r.account_used, ?) as account_name,
					CASE
						WHEN r.success = TRUE THEN 'success'
						WHEN r.status_code = 429 THEN 'rate_limited'
						ELSE 'error'
					END as outcome,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					SUM(COALESCE(rr.failover_attempts, 0)) as failover_attempts
				FROM requests r
				LEFT JOIN request_routing rr ON rr.request_id = r.id
				LEFT JOIN accounts sa ON sa.id = rr.selected_account_id
				LEFT JOIN accounts ua ON ua.id = r.account_used
				WHERE ${ratedWhereClause}
				GROUP BY strategy, decision, account_id, account_name, outcome
				ORDER BY requests DESC
				LIMIT 120
			`,
						[NO_ACCOUNT_ID, NO_ACCOUNT_ID, ...queryParams],
					);

					const decisions = await db.query<{
						strategy: string;
						decision: string;
						requests: number;
						success_rate: number;
						failover_attempts: number;
					}>(
						`
				SELECT
					COALESCE(rr.strategy, 'untracked') as strategy,
					COALESCE(rr.decision, 'untracked') as decision,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					SUM(COALESCE(rr.failover_attempts, 0)) as failover_attempts
				FROM requests r
				LEFT JOIN request_routing rr ON rr.request_id = r.id
				WHERE ${ratedWhereClause}
				GROUP BY strategy, decision
				ORDER BY requests DESC
				LIMIT 20
			`,
						queryParams,
					);

					const accountSplit = await db.query<{
						account_id: string;
						account_name: string;
						requests: number;
						success_rate: number;
						failover_attempts: number;
					}>(
						`
				SELECT
					COALESCE(rr.selected_account_id, r.account_used, ?) as account_id,
					COALESCE(sa.name, ua.name, rr.selected_account_id, r.account_used, ?) as account_name,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate,
					SUM(COALESCE(rr.failover_attempts, 0)) as failover_attempts
				FROM requests r
				LEFT JOIN request_routing rr ON rr.request_id = r.id
				LEFT JOIN accounts sa ON sa.id = rr.selected_account_id
				LEFT JOIN accounts ua ON ua.id = r.account_used
				WHERE ${ratedWhereClause}
				GROUP BY account_id, account_name
				ORDER BY requests DESC
				LIMIT 12
			`,
						[NO_ACCOUNT_ID, NO_ACCOUNT_ID, ...queryParams],
					);

					const timeline = await db.query<{
						ts: number;
						account_id: string;
						account_name: string;
						decision: string;
						requests: number;
						success_rate: number;
					}>(
						`
				SELECT
					(r.timestamp / ?) * ? as ts,
					COALESCE(rr.selected_account_id, r.account_used, ?) as account_id,
					COALESCE(sa.name, ua.name, rr.selected_account_id, r.account_used, ?) as account_name,
					COALESCE(rr.decision, 'untracked') as decision,
					COUNT(*) as requests,
					SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(*), 0) as success_rate
				FROM requests r
				LEFT JOIN request_routing rr ON rr.request_id = r.id
				LEFT JOIN accounts sa ON sa.id = rr.selected_account_id
				LEFT JOIN accounts ua ON ua.id = r.account_used
				WHERE ${ratedWhereClause}
				GROUP BY ts, account_id, account_name, decision
				ORDER BY ts ASC, requests DESC
				LIMIT 1000
			`,
						[
							bucket.bucketMs,
							bucket.bucketMs,
							NO_ACCOUNT_ID,
							NO_ACCOUNT_ID,
							...queryParams,
						],
					);
					return { flow, decisions, accountSplit, timeline };
				},
			);
			const routingFlowRows = routingRows?.flow ?? [];
			const routingDecisionRows = routingRows?.decisions ?? [];
			const routingAccountRows = routingRows?.accountSplit ?? [];
			const routingTimelineRows = routingRows?.timeline ?? [];

			// Cache token flow: per-(model, account) sums of the three disjoint
			// input buckets (cache reads, cache writes, uncached input). Feeds
			// the Cache Flow graph on the dashboard.
			const cacheFlowRows =
				(await runPhase("cache_flow", want("cacheFlow"), () =>
					db.query<{
						model: string;
						account_name: string;
						cache_read_tokens: number;
						cache_write_tokens: number;
						uncached_tokens: number;
					}>(
						`
				SELECT
					COALESCE(r.model, 'unknown') as model,
					COALESCE(a.name, r.account_used, ?) as account_name,
					SUM(COALESCE(r.cache_read_input_tokens, 0)) as cache_read_tokens,
					SUM(COALESCE(r.cache_creation_input_tokens, 0)) as cache_write_tokens,
					SUM(COALESCE(r.input_tokens, 0)) as uncached_tokens
				FROM requests r
				LEFT JOIN accounts a ON a.id = r.account_used
				WHERE ${ratedWhereClause}
				-- Positional: "GROUP BY model" would bind to the raw r.model column
				-- (SQLite prefers source columns over aliases), splitting NULL
				-- models from the 'unknown' label they coalesce into.
				GROUP BY 1, 2
				ORDER BY (cache_read_tokens + cache_write_tokens + uncached_tokens) DESC
				LIMIT 100
			`,
						[NO_ACCOUNT_ID, ...queryParams],
					),
				)) ?? [];

			const cacheFlow: CacheFlowPoint[] | undefined = !want("cacheFlow")
				? undefined
				: cacheFlowRows.map((row) => ({
						model: row.model,
						accountName: row.account_name,
						cacheReadTokens: Number(row.cache_read_tokens) || 0,
						cacheWriteTokens: Number(row.cache_write_tokens) || 0,
						uncachedTokens: Number(row.uncached_tokens) || 0,
					}));

			// Per-client efficiency, at the (API key × RESOLVED harness) grain.
			//
			// The harness is resolved in three tiers, first non-NULL wins:
			//   1. `client_harness` — OBSERVED from the request's own headers.
			//   2. a `session_key` — only Claude Code's metadata.user_id produces
			//      one, so its presence identifies the harness on rows written
			//      before the column existed.
			//   3. the key's configured `client_profiles.application`, excluding
			//      'generic' (which declares nothing).
			//
			// Tiers 2 and 3 are inferences and are never written back to the row;
			// the per-source counts below are what lets the dashboard mark them as
			// such. Two standalone queries rather than UNION branches: the shared
			// 18-column contract carries two string columns and this grain needs
			// far more.
			const clientEfficiencyRows =
				(await runPhase("client_efficiency", want("clientEfficiency"), () =>
					db.query<
						CostCoverageRow & {
							api_key_id: string | null;
							api_key_name: string;
							resolved_harness: string | null;
							declared_application: string | null;
							requests: number;
							successful_requests: number;
							observed_requests: number;
							inferred_session_requests: number;
							inferred_declared_requests: number;
							input_tokens: number | null;
							output_tokens: number | null;
							cache_read_tokens: number | null;
							cache_creation_tokens: number | null;
							context_covered_requests: number;
							context_tokens_sum: number | null;
							context_tools_chars_sum: number | null;
							context_system_chars_sum: number | null;
							context_tool_count_sum: number | null;
							breakdown_covered_requests: number;
							breakdown_system_chars_sum: number | null;
							breakdown_tools_chars_sum: number | null;
							breakdown_tool_result_chars_sum: number | null;
							breakdown_other_messages_chars_sum: number | null;
							breakdown_message_count_sum: number | null;
						}
					>(
						`
				WITH resolved AS (
					SELECT
						r.api_key_id AS api_key_id,
						r.api_key_name AS api_key_name,
						r.success AS success,
						r.client_harness AS client_harness,
						r.session_key AS session_key,
						r.input_tokens AS input_tokens,
						r.output_tokens AS output_tokens,
						r.cache_read_input_tokens AS cache_read_input_tokens,
						r.cache_creation_input_tokens AS cache_creation_input_tokens,
						r.cost_usd AS cost_usd,
						r.cost_source AS cost_source,
						r.context_messages_chars AS context_messages_chars,
						r.context_tools_chars AS context_tools_chars,
						r.context_system_chars AS context_system_chars,
						r.context_tool_count AS context_tool_count,
						r.context_tool_result_chars AS context_tool_result_chars,
						r.context_message_count AS context_message_count,
						(r.context_system_chars IS NOT NULL
							AND r.context_tools_chars IS NOT NULL
							AND r.context_messages_chars IS NOT NULL
							AND r.context_tool_result_chars IS NOT NULL
							AND r.context_message_count IS NOT NULL) AS breakdown_covered,
						-- Computed HERE, where the \`r\` alias exists, so the shared
						-- token definition is not copied a fourth time.
						${CONTEXT_TOKENS_SQL} AS context_tokens,
						cp.application AS declared_application,
						COALESCE(
							r.client_harness,
							CASE WHEN r.session_key IS NOT NULL THEN 'claude-code' END,
							CASE WHEN cp.application IS NOT NULL AND cp.application <> 'generic'
								THEN cp.application END
						) AS resolved_harness
					FROM requests r
					-- client_profiles.api_key_id is that table's PRIMARY KEY, so this
					-- join can never multiply a request row.
					LEFT JOIN client_profiles cp ON cp.api_key_id = r.api_key_id
					WHERE ${ratedWhereClause}
				)
				SELECT
					resolved.api_key_id AS api_key_id,
					MAX(COALESCE(k.name, resolved.api_key_name, 'No key')) AS api_key_name,
					resolved.resolved_harness AS resolved_harness,
					MAX(resolved.declared_application) AS declared_application,
					COUNT(*) AS requests,
					SUM(CASE WHEN resolved.success = TRUE THEN 1 ELSE 0 END) AS successful_requests,
					SUM(CASE WHEN resolved.client_harness IS NOT NULL THEN 1 ELSE 0 END) AS observed_requests,
					SUM(CASE WHEN resolved.client_harness IS NULL AND resolved.session_key IS NOT NULL
						THEN 1 ELSE 0 END) AS inferred_session_requests,
					SUM(CASE WHEN resolved.client_harness IS NULL AND resolved.session_key IS NULL
						AND resolved.resolved_harness IS NOT NULL THEN 1 ELSE 0 END) AS inferred_declared_requests,
					SUM(COALESCE(resolved.input_tokens, 0)) AS input_tokens,
					SUM(COALESCE(resolved.output_tokens, 0)) AS output_tokens,
					SUM(COALESCE(resolved.cache_read_input_tokens, 0)) AS cache_read_tokens,
					SUM(COALESCE(resolved.cache_creation_input_tokens, 0)) AS cache_creation_tokens,
					${costCoverageSql()},
					COUNT(resolved.context_messages_chars) AS context_covered_requests,
					SUM(CASE WHEN resolved.context_messages_chars IS NOT NULL
						THEN resolved.context_tokens END) AS context_tokens_sum,
					SUM(resolved.context_tools_chars) AS context_tools_chars_sum,
					SUM(resolved.context_system_chars) AS context_system_chars_sum,
					SUM(resolved.context_tool_count) AS context_tool_count_sum,
					SUM(resolved.breakdown_covered) AS breakdown_covered_requests,
					SUM(CASE WHEN resolved.breakdown_covered THEN resolved.context_system_chars END)
						AS breakdown_system_chars_sum,
					SUM(CASE WHEN resolved.breakdown_covered THEN resolved.context_tools_chars END)
						AS breakdown_tools_chars_sum,
					SUM(CASE WHEN resolved.breakdown_covered THEN resolved.context_tool_result_chars END)
						AS breakdown_tool_result_chars_sum,
					SUM(CASE WHEN resolved.breakdown_covered
						THEN resolved.context_messages_chars - resolved.context_tool_result_chars END)
						AS breakdown_other_messages_chars_sum,
					SUM(CASE WHEN resolved.breakdown_covered THEN resolved.context_message_count END)
						AS breakdown_message_count_sum
				FROM resolved
				LEFT JOIN api_keys k ON k.id = resolved.api_key_id
				GROUP BY resolved.api_key_id, resolved.resolved_harness
				ORDER BY COUNT(*) DESC
				LIMIT ${CLIENT_EFFICIENCY_ROW_LIMIT}
			`,
						queryParams,
					),
				)) ?? [];

			// Within-model comparison: the same two clients on the SAME model, the
			// only comparison a difference in model mix cannot confound.
			const clientModelEfficiencyRows =
				(await runPhase(
					"client_model_efficiency",
					want("clientEfficiency"),
					() =>
						db.query<
							CostCoverageRow & {
								api_key_id: string | null;
								api_key_name: string;
								model: string;
								requests: number;
								input_tokens: number | null;
								output_tokens: number | null;
								cache_read_tokens: number | null;
								cache_creation_tokens: number | null;
							}
						>(
							`
				SELECT
					r.api_key_id AS api_key_id,
					MAX(COALESCE(k.name, r.api_key_name, 'No key')) AS api_key_name,
					COALESCE(r.model, 'Unknown') AS model,
					COUNT(*) AS requests,
					SUM(COALESCE(r.input_tokens, 0)) AS input_tokens,
					SUM(COALESCE(r.output_tokens, 0)) AS output_tokens,
					SUM(COALESCE(r.cache_read_input_tokens, 0)) AS cache_read_tokens,
					SUM(COALESCE(r.cache_creation_input_tokens, 0)) AS cache_creation_tokens,
					${costCoverageSql()}
				FROM requests r
				LEFT JOIN api_keys k ON k.id = r.api_key_id
				WHERE ${ratedWhereClause} AND r.api_key_id IS NOT NULL
				GROUP BY r.api_key_id, COALESCE(r.model, 'Unknown')
				HAVING COUNT(*) >= ${CLIENT_MODEL_EFFICIENCY_MIN_REQUESTS}
				ORDER BY COUNT(*) DESC
				LIMIT ${CLIENT_MODEL_EFFICIENCY_ROW_LIMIT}
			`,
							queryParams,
						),
				)) ?? [];

			/** Priced-only cost: the three cost_source buckets summed. */
			const coveredCostUsd = (row: CostCoverageRow): number => {
				const coverage = toCostCoverage(row);
				return (
					coverage.reportedUsd +
					coverage.estimatedUsd +
					coverage.unknownSourceUsd
				);
			};

			const clientEfficiency = !want("clientEfficiency")
				? undefined
				: {
						truncated:
							clientEfficiencyRows.length >= CLIENT_EFFICIENCY_ROW_LIMIT,
						rows: clientEfficiencyRows.map(
							(row): ClientEfficiencyRow => ({
								apiKeyId: row.api_key_id,
								apiKey: row.api_key_name,
								harness: row.resolved_harness,
								declaredApplication: row.declared_application,
								requests: Number(row.requests) || 0,
								successfulRequests: Number(row.successful_requests) || 0,
								observedRequests: Number(row.observed_requests) || 0,
								inferredSessionRequests:
									Number(row.inferred_session_requests) || 0,
								inferredDeclaredRequests:
									Number(row.inferred_declared_requests) || 0,
								inputTokens: Number(row.input_tokens) || 0,
								outputTokens: Number(row.output_tokens) || 0,
								cacheReadTokens: Number(row.cache_read_tokens) || 0,
								cacheCreationTokens: Number(row.cache_creation_tokens) || 0,
								costUsd: coveredCostUsd(row),
								pricedRequests: Number(row.priced_requests) || 0,
								unpricedRequests: Number(row.unpriced_requests) || 0,
								contextCoveredRequests:
									Number(row.context_covered_requests) || 0,
								contextTokensSum: Number(row.context_tokens_sum) || 0,
								contextToolsCharsSum: Number(row.context_tools_chars_sum) || 0,
								contextSystemCharsSum:
									Number(row.context_system_chars_sum) || 0,
								contextToolCountSum: Number(row.context_tool_count_sum) || 0,
								contextBreakdown: {
									coveredRequests: Number(row.breakdown_covered_requests) || 0,
									systemCharsSum: Number(row.breakdown_system_chars_sum) || 0,
									toolsCharsSum: Number(row.breakdown_tools_chars_sum) || 0,
									toolResultCharsSum:
										Number(row.breakdown_tool_result_chars_sum) || 0,
									otherMessagesCharsSum:
										Number(row.breakdown_other_messages_chars_sum) || 0,
									messageCountSum: Number(row.breakdown_message_count_sum) || 0,
								},
							}),
						),
					};

			const clientModelEfficiency = !want("clientEfficiency")
				? undefined
				: clientModelEfficiencyRows.map(
						(row): ClientModelEfficiencyRow => ({
							apiKeyId: row.api_key_id,
							apiKey: row.api_key_name,
							model: row.model,
							requests: Number(row.requests) || 0,
							inputTokens: Number(row.input_tokens) || 0,
							outputTokens: Number(row.output_tokens) || 0,
							cacheReadTokens: Number(row.cache_read_tokens) || 0,
							cacheCreationTokens: Number(row.cache_creation_tokens) || 0,
							costUsd: coveredCostUsd(row),
							pricedRequests: Number(row.priced_requests) || 0,
							unpricedRequests: Number(row.unpriced_requests) || 0,
						}),
					);

			// Context composition (1/3): char-bucket totals/averages plus the
			// per-project split, over COVERED rows only (context columns recorded
			// at ingest; NULL = not recorded). One UNION query with a shared
			// covered-only CTE — the discriminator column separates the single
			// totals row from the grouped project rows.
			const compositionRows =
				(await runPhase("context_composition", want("contextComposition"), () =>
					db.query<{
						row_type: string;
						project: string | null;
						requests: number;
						sum_system_chars: number | null;
						sum_tools_chars: number | null;
						sum_messages_chars: number | null;
						sum_tool_result_chars: number | null;
						sum_binary_chars: number | null;
						sum_context_tokens: number | null;
						avg_context_tokens: number | null;
						avg_system_chars: number | null;
						avg_tools_chars: number | null;
						avg_messages_chars: number | null;
						avg_binary_chars: number | null;
						avg_message_count: number | null;
					}>(
						`
				WITH covered AS (
					SELECT
						r.project as project,
						COALESCE(r.context_system_chars, 0) as system_chars,
						COALESCE(r.context_tools_chars, 0) as tools_chars,
						COALESCE(r.context_messages_chars, 0) as messages_chars,
						COALESCE(r.context_tool_result_chars, 0) as tool_result_chars,
						COALESCE(r.context_binary_chars, 0) as binary_chars,
						COALESCE(r.context_message_count, 0) as message_count,
						${CONTEXT_TOKENS_SQL} as context_tokens
					FROM requests r
					WHERE ${whereClause} AND r.context_messages_chars IS NOT NULL
				)
				SELECT
					'totals' as row_type,
					CAST(NULL AS TEXT) as project,
					COUNT(*) as requests,
					SUM(system_chars) as sum_system_chars,
					SUM(tools_chars) as sum_tools_chars,
					SUM(messages_chars) as sum_messages_chars,
					SUM(tool_result_chars) as sum_tool_result_chars,
					SUM(binary_chars) as sum_binary_chars,
					SUM(context_tokens) as sum_context_tokens,
					AVG(context_tokens) as avg_context_tokens,
					AVG(system_chars) as avg_system_chars,
					AVG(tools_chars) as avg_tools_chars,
					AVG(messages_chars) as avg_messages_chars,
					AVG(binary_chars) as avg_binary_chars,
					AVG(message_count) as avg_message_count
				FROM covered

				UNION ALL

				SELECT * FROM (
					SELECT
						'project' as row_type,
						project,
						COUNT(*) as requests,
						CAST(NULL AS BIGINT) as sum_system_chars,
						CAST(NULL AS BIGINT) as sum_tools_chars,
						CAST(NULL AS BIGINT) as sum_messages_chars,
						CAST(NULL AS BIGINT) as sum_tool_result_chars,
						CAST(NULL AS BIGINT) as sum_binary_chars,
						CAST(NULL AS BIGINT) as sum_context_tokens,
						AVG(context_tokens) as avg_context_tokens,
						AVG(system_chars) as avg_system_chars,
						AVG(tools_chars) as avg_tools_chars,
						AVG(messages_chars) as avg_messages_chars,
						AVG(binary_chars) as avg_binary_chars,
						CAST(NULL AS DOUBLE PRECISION) as avg_message_count
					FROM covered
					GROUP BY project
					ORDER BY requests DESC
					LIMIT ${CONTEXT_BY_PROJECT_LIMIT}
				)
			`,
						queryParams,
					),
				)) ?? [];

			// Context composition (2/3): growth curve over ALL filtered rows (no
			// composition predicate — token columns exist for full history),
			// bucketed like timeSeries, restricted to the top projects by
			// request count in range. The NULL "project" needs its own branch:
			// IN (...) never matches SQL NULL.
			const growthCurveRows =
				(await runPhase(
					"context_growth_curve",
					want("contextComposition"),
					() =>
						db.query<{
							ts: number;
							project: string | null;
							avg_context_tokens: number | null;
							max_context_tokens: number | null;
							requests: number;
						}>(
							`
				WITH top_projects AS (
					SELECT r.project as project
					FROM requests r
					WHERE ${ratedWhereClause}
					GROUP BY r.project
					ORDER BY COUNT(*) DESC
					LIMIT ${GROWTH_CURVE_PROJECT_LIMIT}
				)
				SELECT
					(r.timestamp / ?) * ? as ts,
					r.project as project,
					AVG(${CONTEXT_TOKENS_SQL}) as avg_context_tokens,
					MAX(${CONTEXT_TOKENS_SQL}) as max_context_tokens,
					COUNT(*) as requests
				FROM requests r
				WHERE ${ratedWhereClause}
					AND (
						r.project IN (SELECT project FROM top_projects WHERE project IS NOT NULL)
						OR (r.project IS NULL AND EXISTS (SELECT 1 FROM top_projects WHERE project IS NULL))
					)
				GROUP BY ts, r.project
				ORDER BY ts
				LIMIT ${GROWTH_CURVE_POINT_LIMIT}
			`,
							[
								...queryParams,
								bucket.bucketMs,
								bucket.bucketMs,
								...queryParams,
							],
						),
				)) ?? [];

			// Context composition (3/3): biggest single tool results — the
			// actionable "what to trim" list. > 0 excludes both NULL (not
			// recorded) and zero (no tool results in the request).
			const topToolRows =
				(await runPhase("context_top_tools", want("contextComposition"), () =>
					db.query<{
						id: string;
						timestamp: number;
						project: string | null;
						model: string | null;
						context_largest_tool_name: string | null;
						context_largest_tool_chars: number;
					}>(
						`
				SELECT
					r.id,
					r.timestamp,
					r.project,
					r.model,
					r.context_largest_tool_name,
					r.context_largest_tool_chars
				FROM requests r
				WHERE ${whereClause} AND r.context_largest_tool_chars > 0
				ORDER BY r.context_largest_tool_chars DESC
				LIMIT ${TOP_TOOL_CONTRIBUTORS_LIMIT}
			`,
						queryParams,
					),
				)) ?? [];

			// Tool-call error analytics (1/3): per-tool call/error totals over the
			// filtered range. Tool rows join back to requests so the shared
			// whereClause (range + account/model/key/project/status filters)
			// applies identically to every block. Pin only windows up to the measured
			// 24h range: request-first joins cut seconds off that view, but the 30d
			// top-messages query regressed 3–7x. Leave wider ranges to SQLite, even
			// with filters; their selectivity has not been measured.
			const pinToolRequestsFirst =
				bucket.windowMs !== null && bucket.windowMs <= dayMs;
			const toolErrorRows = await runPhase(
				"tool_errors",
				want("toolCallErrors"),
				async () => {
					const byTool = await db.query<{
						tool_name: string;
						total_calls: number;
						total_errors: number;
						error_rate_pct: number | null;
					}>(
						`
				SELECT
					tc.tool_name,
					SUM(tc.call_count) as total_calls,
					SUM(tc.error_count) as total_errors,
					SUM(tc.error_count) * 100.0 / NULLIF(SUM(tc.call_count), 0) as error_rate_pct
				FROM requests r ${pinToolRequestsFirst ? "CROSS JOIN" : "JOIN"} request_tool_calls tc ON tc.request_id = r.id
				WHERE ${whereClause}
				GROUP BY tc.tool_name
				ORDER BY total_errors DESC, total_calls DESC
				LIMIT ${TOOL_ERROR_BY_TOOL_LIMIT}
			`,
						queryParams,
					);

					// Tool-call error analytics (2/3): bucketed calls/errors over time,
					// restricted to the top tools by error count within the same filtered
					// window so the chart stays readable. Params: the CTE consumes one
					// whereClause pass first, then the bucket pair, then the outer pass —
					// same ordering convention as growthCurveRows above.
					const timeSeries = await db.query<{
						ts: number;
						tool_name: string;
						calls: number;
						errors: number;
					}>(
						`
				WITH top_error_tools AS (
					SELECT tc.tool_name as tool_name
					FROM requests r ${pinToolRequestsFirst ? "CROSS JOIN" : "JOIN"} request_tool_calls tc ON tc.request_id = r.id
					WHERE ${whereClause}
					GROUP BY tc.tool_name
					ORDER BY SUM(tc.error_count) DESC, SUM(tc.call_count) DESC
					LIMIT ${TOOL_ERROR_TIME_SERIES_TOOL_LIMIT}
				)
				SELECT
					(r.timestamp / ?) * ? as ts,
					tc.tool_name,
					SUM(tc.call_count) as calls,
					SUM(tc.error_count) as errors
				FROM requests r ${pinToolRequestsFirst ? "CROSS JOIN" : "JOIN"} request_tool_calls tc ON tc.request_id = r.id
				WHERE ${whereClause}
					AND tc.tool_name IN (SELECT tool_name FROM top_error_tools)
				GROUP BY ts, tc.tool_name
				ORDER BY ts, tc.tool_name
				LIMIT ${TOOL_ERROR_TIME_SERIES_POINT_LIMIT}
			`,
						[...queryParams, bucket.bucketMs, bucket.bucketMs, ...queryParams],
					);

					// Tool-call error analytics (3/3): most frequent distinct error texts
					// per tool. error_text is pre-truncated at ingest (≤500 chars) so
					// grouping on it is bounded; NULL texts carry no signal and are skipped.
					// A window function caps each tool at TOOL_ERROR_MESSAGES_PER_TOOL_LIMIT
					// rows before the global limit so one noisy tool cannot crowd out the
					// rest of the fleet.
					const topMessages = await db.query<{
						tool_name: string;
						error_text: string;
						occurrences: number;
					}>(
						`
				WITH ranked AS (
					SELECT
						te.tool_name,
						te.error_text,
						COUNT(*) as occurrences,
						ROW_NUMBER() OVER (
							PARTITION BY te.tool_name
							ORDER BY COUNT(*) DESC
						) as rn
					FROM requests r ${pinToolRequestsFirst ? "CROSS JOIN" : "JOIN"} request_tool_errors te ON te.request_id = r.id
					WHERE ${whereClause} AND te.error_text IS NOT NULL
					GROUP BY te.tool_name, te.error_text
				)
				SELECT tool_name, error_text, occurrences
				FROM ranked
				WHERE rn <= ${TOOL_ERROR_MESSAGES_PER_TOOL_LIMIT}
				ORDER BY occurrences DESC
				LIMIT ${TOOL_ERROR_TOP_MESSAGES_LIMIT}
			`,
						queryParams,
					);
					return { byTool, timeSeries, topMessages };
				},
			);

			const toolCallErrors = !toolErrorRows
				? undefined
				: {
						byTool: toolErrorRows.byTool.map((row) => ({
							toolName: row.tool_name,
							totalCalls: Number(row.total_calls) || 0,
							totalErrors: Number(row.total_errors) || 0,
							errorRatePct: Number(row.error_rate_pct) || 0,
						})),
						timeSeries: toolErrorRows.timeSeries.map((row) => ({
							ts: Number(row.ts),
							toolName: row.tool_name,
							calls: Number(row.calls) || 0,
							errors: Number(row.errors) || 0,
						})),
						topMessages: toolErrorRows.topMessages.map((row) => ({
							toolName: row.tool_name,
							errorText: row.error_text,
							occurrences: Number(row.occurrences) || 0,
						})),
					};

			const compositionTotalsRow = compositionRows.find(
				(row) => row.row_type === "totals",
			);
			const contextComposition = !want("contextComposition")
				? undefined
				: {
						coverage: {
							withComposition: Number(compositionTotalsRow?.requests) || 0,
							// Reuse the consolidated all-rows total — same whereClause,
							// already computed; recounting would just burn a scan.
							totalRequests: Number(consolidatedResult?.total_requests) || 0,
						},
						totals: {
							systemChars: Number(compositionTotalsRow?.sum_system_chars) || 0,
							toolsChars: Number(compositionTotalsRow?.sum_tools_chars) || 0,
							messagesChars:
								Number(compositionTotalsRow?.sum_messages_chars) || 0,
							toolResultChars:
								Number(compositionTotalsRow?.sum_tool_result_chars) || 0,
							binaryChars: Number(compositionTotalsRow?.sum_binary_chars) || 0,
							contextTokens:
								Number(compositionTotalsRow?.sum_context_tokens) || 0,
							avgContextTokens:
								Number(compositionTotalsRow?.avg_context_tokens) || 0,
						},
						avgPerRequest: {
							systemChars: Number(compositionTotalsRow?.avg_system_chars) || 0,
							toolsChars: Number(compositionTotalsRow?.avg_tools_chars) || 0,
							messagesChars:
								Number(compositionTotalsRow?.avg_messages_chars) || 0,
							binaryChars: Number(compositionTotalsRow?.avg_binary_chars) || 0,
							messageCount:
								Number(compositionTotalsRow?.avg_message_count) || 0,
						},
						byProject: compositionRows
							.filter((row) => row.row_type === "project")
							.map((row) => ({
								project: row.project ?? null,
								requests: Number(row.requests) || 0,
								avgContextTokens: Number(row.avg_context_tokens) || 0,
								avgSystemChars: Number(row.avg_system_chars) || 0,
								avgToolsChars: Number(row.avg_tools_chars) || 0,
								avgMessagesChars: Number(row.avg_messages_chars) || 0,
								avgBinaryChars: Number(row.avg_binary_chars) || 0,
							})),
						growthCurve: growthCurveRows.map((row) => ({
							ts: Number(row.ts),
							project: row.project ?? null,
							avgContextTokens: Number(row.avg_context_tokens) || 0,
							maxContextTokens: Number(row.max_context_tokens) || 0,
							requests: Number(row.requests) || 0,
						})),
						topToolContributors: topToolRows.map((row) => ({
							requestId: row.id,
							ts: Number(row.timestamp),
							project: row.project ?? null,
							model: row.model ?? null,
							toolName: row.context_largest_tool_name ?? null,
							chars: Number(row.context_largest_tool_chars) || 0,
						})),
					};

			const routingTotalRequests = routingDecisionRows.reduce(
				(total, row) => total + (Number(row.requests) || 0),
				0,
			);

			const topDecisionByAccount = new Map<string, string>();
			for (const row of routingFlowRows) {
				if (!topDecisionByAccount.has(row.account_id)) {
					topDecisionByAccount.set(row.account_id, row.decision);
				}
			}

			const routing = !want("routing")
				? undefined
				: {
						totalRequests: routingTotalRequests,
						flow: routingFlowRows.map((row) => ({
							strategy: row.strategy,
							decision: row.decision,
							accountId: row.account_id,
							accountName: row.account_name,
							outcome: row.outcome,
							requests: Number(row.requests) || 0,
							successRate: Number(row.success_rate) || 0,
							failoverAttempts: Number(row.failover_attempts) || 0,
						})),
						timeline: routingTimelineRows.map((row) => ({
							ts: Number(row.ts),
							accountId: row.account_id,
							accountName: row.account_name,
							decision: row.decision,
							requests: Number(row.requests) || 0,
							successRate: Number(row.success_rate) || 0,
						})),
						decisionBreakdown: routingDecisionRows.map((row) => {
							const requests = Number(row.requests) || 0;
							return {
								strategy: row.strategy,
								decision: row.decision,
								requests,
								percentage:
									routingTotalRequests > 0
										? (requests / routingTotalRequests) * 100
										: 0,
								successRate: Number(row.success_rate) || 0,
								failoverAttempts: Number(row.failover_attempts) || 0,
							};
						}),
						accountSplit: routingAccountRows.map((row) => {
							const requests = Number(row.requests) || 0;
							return {
								accountId: row.account_id,
								accountName: row.account_name,
								requests,
								percentage:
									routingTotalRequests > 0
										? (requests / routingTotalRequests) * 100
										: 0,
								successRate: Number(row.success_rate) || 0,
								failoverAttempts: Number(row.failover_attempts) || 0,
								topDecision: topDecisionByAccount.get(row.account_id) ?? null,
							};
						}),
					};

			// Transform timeSeries data. `timeSeries` is undefined when the section
			// was not requested; the cumulative transform below then runs over an
			// empty array and the field is omitted from the response entirely.
			let transformedTimeSeries = (timeSeries ?? []).map((point) => ({
				ts: Number(point.ts),
				...(point.model && { model: point.model }),
				requests: Number(point.requests) || 0,
				tokens: Number(point.tokens) || 0,
				costUsd: Number(point.cost_usd) || 0,
				planCostUsd: Number(point.plan_cost_usd) || 0,
				apiCostUsd: Number(point.api_cost_usd) || 0,
				successRate: Number(point.success_rate) || 0,
				errorRate: Number(point.error_rate) || 0,
				cacheHitRate: Number(point.cache_hit_rate) || 0,
				avgResponseTime: Number(point.avg_response_time) || 0,
				avgTokensPerSecond:
					point.avg_tokens_per_second != null
						? Number(point.avg_tokens_per_second)
						: null,
			}));

			// Apply cumulative transformation if requested
			if (isCumulative && !includeModelBreakdown) {
				let runningRequests = 0;
				let runningTokens = 0;
				let runningCostUsd = 0;

				transformedTimeSeries = transformedTimeSeries.map((point) => {
					runningRequests += point.requests;
					runningTokens += point.tokens;
					runningCostUsd += point.costUsd;

					return {
						...point,
						requests: runningRequests,
						tokens: runningTokens,
						costUsd: runningCostUsd,
						// Keep rates as-is (not cumulative)
					};
				});
			} else if (isCumulative && includeModelBreakdown) {
				// For per-model cumulative, track running totals per model
				const runningTotals = new Map<
					string,
					{ requests: number; tokens: number; costUsd: number }
				>();

				transformedTimeSeries = transformedTimeSeries.map((point) => {
					if (point.model) {
						let totals = runningTotals.get(point.model);
						if (!totals) {
							totals = { requests: 0, tokens: 0, costUsd: 0 };
							runningTotals.set(point.model, totals);
						}
						totals.requests += point.requests;
						totals.tokens += point.tokens;
						totals.costUsd += point.costUsd;
						return { ...point, ...totals };
					}
					return point;
				});
			}

			const response: AnalyticsResponse = {
				meta: {
					range,
					bucket: bucket.displayName,
					cumulative: isCumulative,
					// The RESOLVED set (requested sections + implied dependencies), so
					// a caller can tell "you didn't ask for this" apart from "no data
					// in range". Always emitted, including on the unscoped path.
					sections: resolvedSections,
				},
				// Section-owned fields are OMITTED, never zero-filled, when their
				// phase did not run: each is `undefined` here, which JSON.stringify
				// drops from the wire.
				...(want("totals") && {
					totals: {
						requests: Number(consolidatedResult?.total_requests) || 0,
						successRate: Number(consolidatedResult?.success_rate) || 0,
						activeAccounts: Number(consolidatedResult?.active_accounts) || 0,
						avgResponseTime: Number(consolidatedResult?.avg_response_time) || 0,
						totalTokens: Number(consolidatedResult?.total_tokens) || 0,
						totalCostUsd: Number(consolidatedResult?.total_cost_usd) || 0,
						planCostUsd: Number(consolidatedResult?.plan_cost_usd) || 0,
						apiCostUsd: Number(consolidatedResult?.api_cost_usd) || 0,
						apiCostCoverage: toCostCoverage(consolidatedResult),
						cacheHitRate: Number(consolidatedResult?.cache_hit_rate) || 0,
						avgTokensPerSecond:
							consolidatedResult?.avg_tokens_per_second != null
								? Number(consolidatedResult.avg_tokens_per_second)
								: null,
						// The two speed percentiles are the `speedTotals` section's ONLY
						// output; they live inside `totals`, which is why speedTotals
						// implies totals.
						...(want("speedTotals") && {
							medianTokensPerSecond,
							p95TokensPerSecond,
						}),
						avgDailyPlanCostUsd,
						avgWeeklyPlanCostUsd,
						avgDailyApiCostUsd,
						avgWeeklyApiCostUsd,
					},
					tokenBreakdown: {
						inputTokens: Number(consolidatedResult?.input_tokens) || 0,
						cacheReadInputTokens:
							Number(consolidatedResult?.cache_read_input_tokens) || 0,
						cacheCreationInputTokens:
							Number(consolidatedResult?.cache_creation_input_tokens) || 0,
						outputTokens: Number(consolidatedResult?.output_tokens) || 0,
					},
				}),
				...(want("timeSeries") && { timeSeries: transformedTimeSeries }),
				modelDistribution,
				accountPerformance,
				apiKeyPerformance,
				costByModel,
				accountModelUsage,
				apiKeyModelUsage,
				modelPerformance,
				speedTimeSeries,
				routing,
				cacheFlow,
				clientEfficiency,
				clientModelEfficiency,
				projectBreakdown,
				projectAttributionCoverage,
				contextComposition,
				toolCallErrors,
				activeSessions,
				refusalFallbacks,
			};

			logAnalyticsTimings(phaseTimings, analyticsStartedAt);
			// The unscoped path must still emit every field. assertFullResponse
			// re-checks that at runtime; FULL_RESPONSE_FIELDS makes forgetting a
			// newly-added section field a compile error.
			return jsonResponse(isUnscoped ? assertFullResponse(response) : response);
		} catch (error) {
			log.error("Analytics error:", error);
			return errorResponse(
				InternalServerError("Failed to fetch analytics data"),
			);
		}
	};
}
