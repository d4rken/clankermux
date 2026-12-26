import { MODEL_SUBSTITUTION_SUPPRESSION_REASON } from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import type {
	CachePrefixCapture,
	ContextComposition,
	GatewayHintMetadata,
	ProjectAttributionSource,
	ServiceTierGroup,
	ToolCallStat,
	UsageSource,
} from "@clankermux/types";
import { type CostSource, resolveCostSource } from "@clankermux/types";
import { APPLIED_REQUEST_CUTOFF_SQL } from "../applied-request-cutoff";
import {
	decodeStoredPayload,
	decodeStoredPayloadText,
	encodePayloadBlob,
	type StoredPayloadRow,
} from "../payload-encryption";
import { BaseRepository } from "./base.repository";
import {
	buildRequestFilterConditions,
	hasRequestFilters,
	type RequestFilters,
	ratedOutcomeSql,
	withoutUnratedRequestSinceSql,
} from "./request-filters";

const log = new Logger("RequestRepository");

/**
 * Decode a stored payload for a list endpoint, swallowing per-row errors
 * so a single corrupted/tampered row cannot take down the whole list.
 *
 * The error is logged so misconfiguration is still observable, and a JSON
 * placeholder is substituted that the dashboard can render as "unreadable".
 *
 * Single-row reads (`getPayload`) MUST stay strict and let the error
 * propagate — there's no fallback that makes sense for a single row.
 */
async function decodeForList(
	id: string,
	row: StoredPayloadRow,
): Promise<string | null> {
	try {
		return await decodeStoredPayloadText(row);
	} catch (err) {
		log.error(`Failed to decode payload ${id}:`, err);
		return JSON.stringify({
			error: "Payload could not be decoded",
			id,
		});
	}
}

export interface RequestData extends GatewayHintMetadata {
	id: string;
	method: string;
	path: string;
	accountUsed: string | null;
	statusCode: number | null;
	/**
	 * NULL when the request has no outcome: its client left before any
	 * response started. See {@link ratedOutcomeSql}.
	 */
	success: boolean | null;
	errorMessage: string | null;
	responseTime: number;
	failoverAttempts: number;
	apiKeyId?: string;
	apiKeyName?: string;
	project?: string | null;
	/**
	 * Which attribution tier produced `project`. REQUIRED — every caller must
	 * state it, explicitly passing `null` when the request was never eligible
	 * for attribution.
	 *
	 * `null` writes SQL NULL = "not recorded", which is distinct from the
	 * recorded value `"none"` ("eligible request, no tier fired"). Because a
	 * NULL is indistinguishable from a legacy pre-column row, an accidentally
	 * omitted field would silently deflate `measured_requests` — the only
	 * honest denominator for attribution coverage — so omission has to be a
	 * compile error rather than a quiet NULL write.
	 */
	projectAttributionSource: ProjectAttributionSource | null;
	billingType?: string;
	comboName?: string | null;
	reasoningEffort?: string | null;
	/** Model named at ingress; independent of provider-reported usage.model. */
	requestedModel?: string | null;
	/**
	 * Ingest-time context composition (the requests.context_* columns).
	 * Absent/null = "not recorded" → columns stay NULL; 0 is a valid recorded
	 * value and must be bound with `?? null` (never `|| null`).
	 */
	contextComposition?: ContextComposition | null;
	usage?: {
		model?: string;
		promptTokens?: number;
		completionTokens?: number;
		totalTokens?: number;
		costUsd?: number;
		estimatedCostUsd?: number;
		costSource?: CostSource;
		costIsByok?: boolean;
		inputTokens?: number;
		cacheReadInputTokens?: number;
		cacheCreationInputTokens?: number;
		/** The 1-hour-TTL part of `cacheCreationInputTokens`. */
		cacheCreation1hInputTokens?: number;
		outputTokens?: number;
		tokensPerSecond?: number;
		tokensPerSecondApproximate?: boolean;
	};
	/**
	 * Ms epoch at which a persistable token vector first became known for the
	 * request — NOT when the row was written. Null/absent = never (usage waived,
	 * or a summary with no model). Never overwritten once set: both the upsert
	 * and {@link RequestRepository.updateUsage} COALESCE the stored value first,
	 * so the EARLIEST stamp survives a late patch.
	 */
	usageFinalizedAt?: number | null;
	/**
	 * Cache-measurement capture, both ingress-derived facts (absent on the
	 * usage-patch re-upsert, so both COALESCE stored-value-preserving):
	 * `sessionKey` is `<apiKeyId|anon>:<Claude Code session uuid>`;
	 * `cachePrefixHashes` is the per-breakpoint prefix digest array, stored as
	 * its JSON text.
	 */
	sessionKey?: string | null;
	cachePrefixHashes?: CachePrefixCapture | null;
	/**
	 * The provider's terminal `stop_reason`, raw, for every provider and every
	 * reason. Absent/null = the response carried none (errors, aborted streams,
	 * native Responses passthrough) and the column stays NULL.
	 */
	stopReason?: string | null;
	/**
	 * Set if and only if `stopReason` is `"refusal"`: the provider's
	 * `stop_details.category`, or the literal `"unknown"` when it named none.
	 * The marker every safety-refusal predicate keys on.
	 */
	refusalCategory?: string | null;
	/** True when the request body carried a non-empty `fallback_credit_token`. */
	fallbackCreditClaimed?: boolean;
	/** The model whose refusal this retry redeems; null when unresolved. */
	fallbackFromModel?: string | null;
	/**
	 * Inbound client identity, both ingress-derived and both absent on the
	 * usage-patch re-upsert — so both COALESCE the stored value, like
	 * `sessionKey`. `clientUserAgent` is the sanitized `user-agent`;
	 * `clientHarness` is the harness OBSERVED from the request's own headers and
	 * is never an inferred label.
	 */
	clientUserAgent?: string | null;
	clientHarness?: string | null;
	/**
	 * The client's `x-clankermux-correlation-tag`, verbatim. Ingress-derived and
	 * absent on the usage-patch re-upsert, so it COALESCEs EXCLUDED first like
	 * `sessionKey` — a later usage write must not null it.
	 */
	correlationTag?: string | null;
	/**
	 * The client's `x-clankermux-voice-session`, verbatim. Ingress-derived,
	 * so it COALESCEs EXCLUDED first like `correlationTag`.
	 */
	voiceSessionId?: string | null;
	/**
	 * Provenance of the row's token vector. WRITE-ONCE: both the upsert and
	 * {@link RequestRepository.updateUsage} COALESCE the STORED value first, so
	 * a value that is already there survives every later write.
	 *
	 * That immutability is the column's whole purpose — a reader treats a
	 * non-NULL value as a guarantee that accounting for the row is finished and
	 * will not change. Absent/null leaves the column NULL, which says the
	 * opposite: not finished yet.
	 */
	usageSource?: UsageSource | null;
	/**
	 * The SDK bridge turn this row is an inner model call of. Ingress-derived and
	 * absent on the usage-patch re-upsert, so it COALESCEs EXCLUDED first. Not a
	 * foreign key: the turn may already be gone when a late write lands.
	 */
	sdkBridgeTurnId?: string | null;
	/** The leg the inner call was admitted under; carried like `sdkBridgeTurnId`. */
	sdkBridgeLegId?: string | null;
	/**
	 * 'standard' | 'priority' from the request's latest upstream attempt; NULL
	 * when nothing reached upstream. Absent on the usage-patch re-upsert, so it
	 * COALESCEs EXCLUDED first.
	 */
	servedServiceTier?: ServiceTierGroup | null;
}

/** Fails to compile unless `T` is exactly `true`. */
type Assert<T extends true> = T;

/**
 * Compile-time guard: `RequestData.projectAttributionSource` must stay
 * REQUIRED. `Record<never, never>` (the empty object type) only extends
 * `Pick<T, K>` when `K` is optional, so re-adding a `?` flips the operand to
 * `false` and breaks the `extends true` constraint below. Type-only — no
 * runtime footprint.
 */
export type ProjectAttributionSourceIsRequired = Assert<
	Record<never, never> extends Pick<RequestData, "projectAttributionSource">
		? false
		: true
>;

export interface RequestRoutingData {
	requestId: string;
	strategy: string;
	decision: string;
	affinityScope?: string | null;
	affinityKeyHash?: string | null;
	selectedAccountId?: string | null;
	previousAccountId?: string | null;
	candidatesCount?: number | null;
	failoverAttempts?: number | null;
	failoverReason?: string | null;
	createdAt?: number;
}

/**
 * Sanitized header sets for one request. Both sides are already stripped of
 * auth, session and high-cardinality noise before they reach here — see
 * `sanitizeRequestHeaders` / `sanitizeResponseHeadersForStorage`.
 */
export interface RequestHeadersData {
	requestId: string;
	requestHeaders: Record<string, string> | null;
	responseHeaders: Record<string, string> | null;
	createdAt: number;
}

/**
 * The columns `/client/v1/requests/*` publishes, and no others.
 *
 * An ALLOWLIST rather than `SELECT *`: these rows leave the process on a
 * credential-scoped wire, so a column added to `requests` later is published
 * by someone deciding to publish it, not by inheriting the star.
 *
 * A row is one of two sources. `request` is a `requests` row. `sdk_bridge_leg`
 * is a request the SDK bridge served: its leg row, with the token columns
 * summed over the inner rows begun under it, and the `leg_*` facts the
 * caller decides finality from. Both `id`s are the client's
 * `x-clankermux-request-id`.
 */
export interface ClientRequestRow {
	source: "request" | "sdk_bridge_leg";
	id: string;
	/** A request row's write time; a leg's `finished_at`. */
	timestamp: number;
	status_code: number | null;
	error_message: string | null;
	model: string | null;
	requested_model: string | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_input_tokens: number | null;
	cache_creation_input_tokens: number | null;
	total_tokens: number | null;
	usage_finalized_at: number | null;
	usage_source: string | null;
	failover_attempts: number | null;
	project: string | null;
	/** Non-null by construction: both queries scope to one key. */
	api_key_id: string;
	correlation_tag: string | null;
	/**
	 * Attempts of this request whose answer the proxy threw away because the
	 * upstream served a different model than it was sent.
	 *
	 * Derived per read rather than stored: `routing_attempts` already holds one
	 * row per attempt and is deleted only with its request, so there is nothing
	 * a column would add except a second place for the same fact to be wrong.
	 */
	model_substitution_discards: number;
	/** 1 once no inner row can begin under the leg; null on a request row. */
	leg_settled: number | null;
	/** Inner rows the bridge counted as begun under the leg. */
	leg_expected_calls: number | null;
	/** Inner rows of the leg that exist now. */
	leg_inner_rows: number | null;
	/** Of those, the ones whose accounting is finished. */
	leg_inner_finalized: number | null;
	/** Of those, the ones whose usage source reads `approximate`. */
	leg_inner_approximate: number | null;
	/** Of those, the ones whose usage source is `provider`. */
	leg_inner_provider: number | null;
}

/**
 * SQL twin of `isClientRequestFinalized` over the `requests` row aliased `r`.
 * The two are pinned equal by a parity test next to the DTO.
 */
export function clientRowFinalizedSql(r: string): string {
	return `(${r}.usage_source IS NOT NULL OR ${r}.usage_finalized_at IS NOT NULL OR ${r}.model IS NOT NULL OR ${r}.total_tokens IS NOT NULL)`;
}

/** SQL twin of `toClientUsageSource(row) === "approximate"`, as above. */
export function clientRowApproximateSql(r: string): string {
	return `(CASE WHEN ${r}.usage_source IS NULL THEN ${clientRowFinalizedSql(r)} ELSE ${r}.usage_source NOT IN ('provider', 'none') END)`;
}

/**
 * Counted rather than stored. `kind` matters as much as the reason: a local
 * rejection never reached an upstream, so it discarded nothing.
 *
 * The reason is interpolated, not bound. The queries below take POSITIONAL
 * parameters, so a `?` inside a shared fragment would silently shift every
 * binding after it. What makes that safe is a property of the fragment, and
 * it is pinned as a test.
 */
export function modelSubstitutionDiscardsSql(requestId: string): string {
	return `(SELECT COUNT(*) FROM routing_attempts ra
		WHERE ra.request_id = ${requestId}
			AND ra.kind = 'upstream_send'
			AND ra.error = '${MODEL_SUBSTITUTION_SUPPRESSION_REASON}')`;
}

const CLIENT_REQUEST_COLUMNS = `'request' AS source, id, timestamp,
	status_code, error_message, model, requested_model, input_tokens,
	output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
	total_tokens, usage_finalized_at, usage_source, failover_attempts, project,
	api_key_id, correlation_tag,
	${modelSubstitutionDiscardsSql("requests.id")} AS model_substitution_discards,
	NULL AS leg_settled, NULL AS leg_expected_calls, NULL AS leg_inner_rows,
	NULL AS leg_inner_finalized, NULL AS leg_inner_approximate,
	NULL AS leg_inner_provider`;

const LEG_INNER_COLUMNS = `p.id AS leg_id, r.id, r.timestamp, r.model,
	r.input_tokens, r.output_tokens, r.cache_read_input_tokens,
	r.cache_creation_input_tokens, r.total_tokens, r.usage_finalized_at,
	r.usage_source, r.failover_attempts`;

/**
 * The bridged arm of a client read: the selected legs (`legs_page`), their
 * inner rows and the sums over them, as CTEs ahead of the final SELECT.
 *
 * `selector` picks legs and binds its own parameters first; then come the
 * retention bound, the key twice and the page limit.
 *
 * A leg is published once finished, unless the proxy failed over from it or
 * a `requests` row carries its id (that row is the request's answer). It
 * belongs to the key that sent its outer request. A leg written before that
 * was recorded is resolvable only as its turn's single start leg, which is
 * the turn owner's: such a leg counts its turn's inner rows, and attributing
 * a multi-leg turn's rows to its legs by time would be guesswork.
 *
 * CROSS JOIN keeps the selected legs the outer loop and INDEXED BY probes
 * their inner rows through the partial leg and turn indexes: left to itself
 * the planner walks every inner row ever retained, or every row of the key.
 *
 * A leg stays readable only while it started inside request retention, and
 * at or after the newest cutoff a cleanup pass applied (a retention raised
 * since then does not bring back rows that pass deleted). Its inner rows are
 * written at or after its start and age out on the same cutoff, so a readable
 * leg still has every one of them, and a published sum never shrinks; the
 * turn row itself can outlive the cutoff.
 */
function legCtes(selector: string): string {
	return `WITH legs_page AS (
		SELECT l.id, l.turn_id, l.finished_at, l.http_status, l.error_message,
			l.correlation_tag, l.settled_at, l.requested_model,
			l.project AS leg_project, l.inner_call_count AS leg_calls,
			t.inner_call_count AS turn_calls, t.finished_at AS turn_finished_at,
			t.project AS turn_project, t.model AS turn_model,
			COALESCE(l.api_key_id, t.api_key_id) AS owner
		FROM sdk_bridge_turn_legs l
		CROSS JOIN sdk_bridge_turns t ON t.id = l.turn_id
		WHERE ${selector}
			AND l.finished_at IS NOT NULL
			AND l.failed_over = 0
			AND l.started_at >= MAX(?, ${APPLIED_REQUEST_CUTOFF_SQL})
			AND NOT EXISTS (SELECT 1 FROM requests d WHERE d.id = l.id)
			AND (l.api_key_id = ?
				OR (l.api_key_id IS NULL AND l.inner_call_count IS NULL
					AND l.kind = 'start' AND t.leg_count = 1 AND t.api_key_id = ?))
		ORDER BY l.finished_at, l.id
		LIMIT ?
	),
	leg_inner AS (
		SELECT ${LEG_INNER_COLUMNS}
		FROM legs_page p
		CROSS JOIN requests r INDEXED BY idx_requests_sdk_bridge_leg
			ON r.sdk_bridge_leg_id = p.id AND r.api_key_id = p.owner
		WHERE p.leg_calls IS NOT NULL
		UNION ALL
		SELECT ${LEG_INNER_COLUMNS}
		FROM legs_page p
		CROSS JOIN requests r INDEXED BY idx_requests_sdk_bridge_turn
			ON r.sdk_bridge_turn_id = p.turn_id AND r.api_key_id = p.owner
		WHERE p.leg_calls IS NULL
	),
	leg_agg AS (
		SELECT i.leg_id,
			COUNT(*) AS n,
			SUM(i.input_tokens) AS input_tokens,
			SUM(i.output_tokens) AS output_tokens,
			SUM(i.cache_read_input_tokens) AS cache_read_input_tokens,
			SUM(i.cache_creation_input_tokens) AS cache_creation_input_tokens,
			SUM(i.total_tokens) AS total_tokens,
			MAX(i.failover_attempts) AS failover_attempts,
			SUM(${clientRowFinalizedSql("i")}) AS finalized,
			SUM(${clientRowApproximateSql("i")}) AS approximate,
			SUM(i.usage_source = 'provider') AS provider,
			SUM(${modelSubstitutionDiscardsSql("i.id")}) AS discards
		FROM leg_inner i
		GROUP BY i.leg_id
	)`;
}

/** The final SELECT's bridged arm, over {@link legCtes}. */
const LEG_ROWS = `SELECT 'sdk_bridge_leg' AS source, p.id,
		p.finished_at AS timestamp,
		p.http_status AS status_code,
		p.error_message,
		(SELECT i.model FROM leg_inner i
			WHERE i.leg_id = p.id AND i.model IS NOT NULL
			ORDER BY i.timestamp DESC, i.id DESC LIMIT 1) AS model,
		CASE WHEN p.leg_calls IS NOT NULL THEN p.requested_model
			ELSE COALESCE(
				(SELECT ra.requested_model FROM routing_attempts ra
					WHERE ra.request_id = p.id
					ORDER BY ra.started_at, ra.id LIMIT 1),
				p.turn_model)
		END AS requested_model,
		a.input_tokens, a.output_tokens, a.cache_read_input_tokens,
		a.cache_creation_input_tokens, a.total_tokens,
		NULL AS usage_finalized_at, NULL AS usage_source,
		a.failover_attempts,
		CASE WHEN p.leg_calls IS NOT NULL THEN p.leg_project ELSE p.turn_project END AS project,
		p.owner AS api_key_id,
		p.correlation_tag,
		${modelSubstitutionDiscardsSql("p.id")} + COALESCE(a.discards, 0) AS model_substitution_discards,
		CASE WHEN p.leg_calls IS NOT NULL THEN p.settled_at IS NOT NULL
			ELSE p.turn_finished_at IS NOT NULL END AS leg_settled,
		COALESCE(p.leg_calls, p.turn_calls) AS leg_expected_calls,
		COALESCE(a.n, 0) AS leg_inner_rows,
		COALESCE(a.finalized, 0) AS leg_inner_finalized,
		COALESCE(a.approximate, 0) AS leg_inner_approximate,
		COALESCE(a.provider, 0) AS leg_inner_provider
	FROM legs_page p
	LEFT JOIN leg_agg a ON a.leg_id = p.id`;

/**
 * `GET /client/v1/requests/{id}`. Parameters: id, retention bound, key, key,
 * then id and key for the request arm.
 */
export const CLIENT_REQUEST_BY_ID_SQL = `${legCtes("l.id = ?")}
	SELECT * FROM (
		SELECT ${CLIENT_REQUEST_COLUMNS} FROM requests
		WHERE id = ? AND api_key_id = ? AND sdk_bridge_turn_id IS NULL
	)
	UNION ALL
	${LEG_ROWS}`;

/**
 * `GET /client/v1/requests?tag=`: each arm walks its own tag index from the
 * cursor and is cut at the page size, then the two merge in (timestamp, id)
 * order. Request ids and leg ids never collide (a leg whose id has a row is
 * left out), so the pair stays a total order across both.
 */
export function clientRequestsByTagSql(withCursor: boolean): string {
	const legKeyset = withCursor
		? " AND (l.finished_at > ? OR (l.finished_at = ? AND l.id > ?))"
		: "";
	const keyset = withCursor
		? " AND (timestamp > ? OR (timestamp = ? AND id > ?))"
		: "";
	return `${legCtes(`l.correlation_tag = ? AND l.api_key_id = ?${legKeyset}`)}
	SELECT * FROM (
		SELECT ${CLIENT_REQUEST_COLUMNS} FROM requests
		WHERE correlation_tag = ? AND api_key_id = ?${keyset}
			AND sdk_bridge_turn_id IS NULL
		ORDER BY timestamp ASC, id ASC
		LIMIT ?
	)
	UNION ALL
	${LEG_ROWS}
	ORDER BY timestamp ASC, id ASC
	LIMIT ?`;
}

export class RequestRepository extends BaseRepository<RequestData> {
	async save(data: RequestData): Promise<void> {
		const { usage } = data;
		const comp = data.contextComposition ?? null;
		await this.run(
			`
				INSERT INTO requests (
					id, timestamp, method, path, account_used,
					status_code, success, error_message, response_time_ms, failover_attempts,
					model, requested_model, prompt_tokens, completion_tokens, total_tokens, cost_usd,
					input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens,
					output_tokens_per_second, output_tokens_per_second_approx,
					api_key_id, api_key_name, project, project_attribution_source,
					billing_type, combo_name, reasoning_effort,
					context_system_chars, context_tools_chars, context_tool_count,
					context_messages_chars, context_message_count, context_tool_result_chars,
					context_largest_tool_chars, context_largest_tool_name,
					context_binary_chars, usage_finalized_at,
					session_key, cache_prefix_hashes,
					client_user_agent, client_harness,
					stop_reason, refusal_category, fallback_credit_claimed,
					fallback_from_model, estimated_cost_usd, cost_source, cost_is_byok,
					gateway_hint_request_class, gateway_hint_agent_type, gateway_hint_prev_tool_durations, gateway_hint_compaction, gateway_hint_context_compacted, gateway_hint_prompt_id,
					correlation_tag, usage_source, cache_creation_1h_input_tokens,
					sdk_bridge_turn_id, service_tier, sdk_bridge_leg_id, voice_session_id
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (id) DO UPDATE SET
				timestamp = EXCLUDED.timestamp,
				method = EXCLUDED.method,
				path = EXCLUDED.path,
				account_used = EXCLUDED.account_used,
				status_code = EXCLUDED.status_code,
				success = EXCLUDED.success,
				error_message = EXCLUDED.error_message,
				response_time_ms = EXCLUDED.response_time_ms,
				failover_attempts = EXCLUDED.failover_attempts,
				model = COALESCE(EXCLUDED.model, requests.model),
				requested_model = COALESCE(EXCLUDED.requested_model, requests.requested_model),
				prompt_tokens = EXCLUDED.prompt_tokens,
				completion_tokens = EXCLUDED.completion_tokens,
				total_tokens = EXCLUDED.total_tokens,
				cost_usd = CASE WHEN requests.cost_source = 'reported' THEN requests.cost_usd ELSE COALESCE(EXCLUDED.cost_usd, requests.cost_usd) END,
				estimated_cost_usd = COALESCE(EXCLUDED.estimated_cost_usd, requests.estimated_cost_usd),
				cost_source = CASE WHEN requests.cost_source = 'reported' OR EXCLUDED.cost_usd IS NULL THEN requests.cost_source ELSE EXCLUDED.cost_source END,
				cost_is_byok = CASE WHEN requests.cost_source = 'reported' THEN COALESCE(requests.cost_is_byok, EXCLUDED.cost_is_byok) ELSE COALESCE(EXCLUDED.cost_is_byok, requests.cost_is_byok) END,
				input_tokens = EXCLUDED.input_tokens,
				cache_read_input_tokens = EXCLUDED.cache_read_input_tokens,
				cache_creation_input_tokens = EXCLUDED.cache_creation_input_tokens,
				cache_creation_1h_input_tokens = EXCLUDED.cache_creation_1h_input_tokens,
				output_tokens = EXCLUDED.output_tokens,
				output_tokens_per_second = EXCLUDED.output_tokens_per_second,
				output_tokens_per_second_approx = EXCLUDED.output_tokens_per_second_approx,
				api_key_id = EXCLUDED.api_key_id,
				api_key_name = EXCLUDED.api_key_name,
				project = COALESCE(EXCLUDED.project, requests.project),
				project_attribution_source = COALESCE(EXCLUDED.project_attribution_source, requests.project_attribution_source),
				billing_type = COALESCE(EXCLUDED.billing_type, requests.billing_type),
				combo_name = COALESCE(EXCLUDED.combo_name, requests.combo_name),
				reasoning_effort = COALESCE(EXCLUDED.reasoning_effort, requests.reasoning_effort),
				context_system_chars = COALESCE(EXCLUDED.context_system_chars, requests.context_system_chars),
				context_tools_chars = COALESCE(EXCLUDED.context_tools_chars, requests.context_tools_chars),
				context_tool_count = COALESCE(EXCLUDED.context_tool_count, requests.context_tool_count),
				context_messages_chars = COALESCE(EXCLUDED.context_messages_chars, requests.context_messages_chars),
				context_message_count = COALESCE(EXCLUDED.context_message_count, requests.context_message_count),
				context_tool_result_chars = COALESCE(EXCLUDED.context_tool_result_chars, requests.context_tool_result_chars),
				context_largest_tool_chars = COALESCE(EXCLUDED.context_largest_tool_chars, requests.context_largest_tool_chars),
				context_largest_tool_name = COALESCE(EXCLUDED.context_largest_tool_name, requests.context_largest_tool_name),
				context_binary_chars = COALESCE(EXCLUDED.context_binary_chars, requests.context_binary_chars),
				-- Stored value FIRST: the earliest moment a usable usage vector
				-- existed is the fact this column records, so a re-upsert (or a
				-- later patch) must never move it forward.
				usage_finalized_at = COALESCE(requests.usage_finalized_at, EXCLUDED.usage_finalized_at),
				session_key = COALESCE(EXCLUDED.session_key, requests.session_key),
				cache_prefix_hashes = COALESCE(EXCLUDED.cache_prefix_hashes, requests.cache_prefix_hashes),
				client_user_agent = COALESCE(EXCLUDED.client_user_agent, requests.client_user_agent),
				client_harness = COALESCE(EXCLUDED.client_harness, requests.client_harness),
				-- All four are facts that, once known, never become unknown again:
				-- the usage-patch re-upsert carries no ingress facts and the ingress
				-- upsert carries no response facts, so each side must preserve what
				-- the other already wrote.
				stop_reason = COALESCE(EXCLUDED.stop_reason, requests.stop_reason),
				refusal_category = COALESCE(EXCLUDED.refusal_category, requests.refusal_category),
				fallback_credit_claimed = COALESCE(EXCLUDED.fallback_credit_claimed, requests.fallback_credit_claimed),
				fallback_from_model = COALESCE(EXCLUDED.fallback_from_model, requests.fallback_from_model),
				gateway_hint_request_class = COALESCE(EXCLUDED.gateway_hint_request_class, requests.gateway_hint_request_class),
				gateway_hint_agent_type = COALESCE(EXCLUDED.gateway_hint_agent_type, requests.gateway_hint_agent_type),
				gateway_hint_prev_tool_durations = COALESCE(EXCLUDED.gateway_hint_prev_tool_durations, requests.gateway_hint_prev_tool_durations),
				gateway_hint_compaction = COALESCE(EXCLUDED.gateway_hint_compaction, requests.gateway_hint_compaction),
				gateway_hint_context_compacted = COALESCE(EXCLUDED.gateway_hint_context_compacted, requests.gateway_hint_context_compacted),
				gateway_hint_prompt_id = COALESCE(EXCLUDED.gateway_hint_prompt_id, requests.gateway_hint_prompt_id),
				correlation_tag = COALESCE(EXCLUDED.correlation_tag, requests.correlation_tag),
				sdk_bridge_turn_id = COALESCE(EXCLUDED.sdk_bridge_turn_id, requests.sdk_bridge_turn_id),
				sdk_bridge_leg_id = COALESCE(EXCLUDED.sdk_bridge_leg_id, requests.sdk_bridge_leg_id),
				voice_session_id = COALESCE(EXCLUDED.voice_session_id, requests.voice_session_id),
				service_tier = COALESCE(EXCLUDED.service_tier, requests.service_tier),
				-- Stored value FIRST, unlike the token columns above: a non-NULL
				-- usage_source is a promise that accounting for this row is
				-- finished, so nothing may overwrite one.
				usage_source = COALESCE(requests.usage_source, EXCLUDED.usage_source)
		`,
			[
				data.id,
				Date.now(),
				data.method,
				data.path,
				data.accountUsed,
				data.statusCode,
				data.success,
				data.errorMessage,
				data.responseTime,
				data.failoverAttempts,
				usage?.model || null,
				data.requestedModel || null,
				// `?? null` for every token count, NEVER `|| null`: a provider that
				// reports 0 is stating that none of that class was consumed, and a
				// NULL states that no count arrived. Collapsing the two leaves a
				// request that merely created no cache entry indistinguishable from
				// one whose accounting was never reported.
				usage?.promptTokens ?? null,
				usage?.completionTokens ?? null,
				usage?.totalTokens ?? null,
				usage?.costUsd ?? null,
				usage?.inputTokens ?? null,
				usage?.cacheReadInputTokens ?? null,
				usage?.cacheCreationInputTokens ?? null,
				usage?.outputTokens ?? null,
				usage?.tokensPerSecond || null,
				usage?.tokensPerSecondApproximate && usage?.tokensPerSecond ? 1 : null,
				data.apiKeyId || null,
				data.apiKeyName || null,
				data.project || null,
				data.projectAttributionSource ?? null,
				data.billingType || null,
				data.comboName || null,
				data.reasoningEffort || null,
				// `?? null`, NEVER `|| null`: 0 is a valid recorded bucket value
				// (e.g. no tools defined) and must stay distinct from NULL.
				comp?.systemChars ?? null,
				comp?.toolsChars ?? null,
				comp?.toolCount ?? null,
				comp?.messagesChars ?? null,
				comp?.messageCount ?? null,
				comp?.toolResultChars ?? null,
				comp?.largestToolResultChars ?? null,
				comp?.largestToolName ?? null,
				// Attachment bytes stripped out of the char buckets, stored as one
				// figure: images + documents.
				comp ? comp.imagePayloadChars + comp.documentPayloadChars : null,
				data.usageFinalizedAt ?? null,
				data.sessionKey ?? null,
				data.cachePrefixHashes ? JSON.stringify(data.cachePrefixHashes) : null,
				data.clientUserAgent ?? null,
				data.clientHarness ?? null,
				data.stopReason ?? null,
				data.refusalCategory ?? null,
				// NULL, not 0, for "no credit": the column is a marker, and a 0
				// would make the partial index and every `= 1` predicate carry rows
				// that mean nothing.
				data.fallbackCreditClaimed ? 1 : null,
				data.fallbackFromModel ?? null,
				usage?.estimatedCostUsd ?? null,
				resolveCostSource(usage?.costUsd, usage?.costSource),
				usage?.costIsByok == null ? null : Number(usage.costIsByok),
				data.gatewayHintRequestClass ?? null,
				data.gatewayHintAgentType ?? null,
				data.gatewayHintPrevToolDurations ?? null,
				data.gatewayHintCompaction ?? null,
				data.gatewayHintContextCompacted ?? null,
				data.gatewayHintPromptId ?? null,
				data.correlationTag ?? null,
				data.usageSource ?? null,
				usage?.cacheCreation1hInputTokens ?? null,
				data.sdkBridgeTurnId ?? null,
				data.servedServiceTier ?? null,
				data.sdkBridgeLegId ?? null,
				data.voiceSessionId ?? null,
			],
		);
	}

	/**
	 * Upsert rather than plain insert: a request can be recorded more than once
	 * (the recorder patches a row when usage finalizes late), and losing the
	 * headers to a PK conflict would leave the long-range series with holes it
	 * reports as "this request had no headers" rather than as an error.
	 */
	async saveHeaders(data: RequestHeadersData): Promise<void> {
		await this.run(
			`
			INSERT INTO request_headers (
				request_id, request_headers, response_headers, created_at
			)
			VALUES (?, ?, ?, ?)
			ON CONFLICT (request_id) DO UPDATE SET
				request_headers = COALESCE(EXCLUDED.request_headers, request_headers.request_headers),
				response_headers = COALESCE(EXCLUDED.response_headers, request_headers.response_headers),
				created_at = COALESCE(request_headers.created_at, EXCLUDED.created_at)
		`,
			[
				data.requestId,
				data.requestHeaders ? JSON.stringify(data.requestHeaders) : null,
				data.responseHeaders ? JSON.stringify(data.responseHeaders) : null,
				data.createdAt,
			],
		);
	}

	/**
	 * Read one request's stored header sets. Returns null when the row is gone
	 * (pruned, or never captured because `store_headers` was off). A row whose
	 * JSON fails to parse yields null for that side rather than throwing: these
	 * are diagnostics, and a single malformed historical row must not break the
	 * read for the request beside it.
	 */
	async getHeaders(requestId: string): Promise<{
		requestHeaders: Record<string, string> | null;
		responseHeaders: Record<string, string> | null;
		createdAt: number;
	} | null> {
		const row = await this.get<{
			request_headers: string | null;
			response_headers: string | null;
			created_at: number;
		}>(
			`SELECT request_headers, response_headers, created_at FROM request_headers WHERE request_id = ?`,
			[requestId],
		);
		if (!row) return null;
		const parse = (raw: string | null) => {
			if (!raw) return null;
			try {
				return JSON.parse(raw) as Record<string, string>;
			} catch {
				return null;
			}
		};
		return {
			requestHeaders: parse(row.request_headers),
			responseHeaders: parse(row.response_headers),
			createdAt: row.created_at,
		};
	}

	async saveRouting(data: RequestRoutingData): Promise<void> {
		await this.run(
			`
			INSERT INTO request_routing (
				request_id, strategy, decision, affinity_scope, affinity_key_hash,
				selected_account_id, previous_account_id, candidates_count,
				failover_attempts, failover_reason, created_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (request_id) DO UPDATE SET
				strategy = EXCLUDED.strategy,
				decision = EXCLUDED.decision,
				affinity_scope = COALESCE(EXCLUDED.affinity_scope, request_routing.affinity_scope),
				affinity_key_hash = COALESCE(EXCLUDED.affinity_key_hash, request_routing.affinity_key_hash),
				selected_account_id = COALESCE(EXCLUDED.selected_account_id, request_routing.selected_account_id),
				previous_account_id = COALESCE(EXCLUDED.previous_account_id, request_routing.previous_account_id),
				candidates_count = COALESCE(EXCLUDED.candidates_count, request_routing.candidates_count),
				failover_attempts = EXCLUDED.failover_attempts,
				failover_reason = COALESCE(EXCLUDED.failover_reason, request_routing.failover_reason),
				created_at = COALESCE(request_routing.created_at, EXCLUDED.created_at)
		`,
			[
				data.requestId,
				data.strategy,
				data.decision,
				data.affinityScope ?? null,
				data.affinityKeyHash ?? null,
				data.selectedAccountId ?? null,
				data.previousAccountId ?? null,
				data.candidatesCount ?? null,
				data.failoverAttempts ?? 0,
				data.failoverReason ?? null,
				data.createdAt ?? Date.now(),
			],
		);
	}

	/**
	 * Persist a request's per-tool call/error stats (final-message tool_result
	 * mining — see computeContextAndToolStats). Upserts request_tool_calls and
	 * replaces the request's request_tool_errors sample rows (DELETE-then-INSERT)
	 * so a withDatabaseRetry re-run after a partial write cannot duplicate
	 * samples — the counts upsert is already idempotent, plain INSERTs are not.
	 */
	async saveToolCalls(requestId: string, stats: ToolCallStat[]): Promise<void> {
		if (stats.length === 0) return;

		await this.run(`DELETE FROM request_tool_errors WHERE request_id = ?`, [
			requestId,
		]);

		for (const stat of stats) {
			await this.run(
				`
				INSERT INTO request_tool_calls (request_id, tool_name, call_count, error_count)
				VALUES (?, ?, ?, ?)
				ON CONFLICT (request_id, tool_name) DO UPDATE SET
					call_count = EXCLUDED.call_count,
					error_count = EXCLUDED.error_count
			`,
				[requestId, stat.toolName, stat.callCount, stat.errorCount],
			);
			for (const errorText of stat.errorSamples) {
				await this.run(
					`INSERT INTO request_tool_errors (request_id, tool_name, error_text) VALUES (?, ?, ?)`,
					[requestId, stat.toolName, errorText],
				);
			}
		}
	}

	/**
	 * Patch a persisted row's usage columns (the recorder's late-summary seam).
	 *
	 * `usageFinalizedAt` is COALESCE'd with the STORED value first, not last: the
	 * column records the earliest moment a usable usage vector existed, so a late
	 * patch may fill it in but must never move it forward. Same rule as the
	 * upsert in {@link RequestRepository.save}.
	 *
	 * `usageSource` rides the usage statement, and the atomicity is the point.
	 * A client reads `finalized` as a promise that no later write can change the
	 * row's accounting, and the provenance is part of that accounting: settled
	 * by a second statement — its own transaction — the row is briefly stamped
	 * and tokened with `usage_source` still NULL, which publishes as finalized
	 * with an `approximate` source and then answers `provider` a moment later.
	 *
	 * The standalone {@link RequestRepository.markUsageSource} still runs for
	 * the one arm with no usage statement to ride: a late summary that yields NO
	 * token vector, which must still settle to `'none'`.
	 *
	 * Both places keep the stored-first COALESCE. What changed is when the write
	 * lands, not whether it can overwrite.
	 */
	async updateUsage(
		requestId: string,
		usage: RequestData["usage"],
		usageFinalizedAt?: number | null,
		response?: { stopReason?: string | null; refusalCategory?: string | null },
		usageSource?: UsageSource | null,
	): Promise<void> {
		// The usage columns and the response-shape columns are independent
		// patches: a summary can carry a stop reason while the token vector was
		// waived, so a missing `usage` skips the usage half rather than the whole
		// statement.
		if (usage) {
			await this.run(
				`
			UPDATE requests
			SET
				usage_finalized_at = COALESCE(usage_finalized_at, ?),
				usage_source = COALESCE(usage_source, ?),
				model = COALESCE(?, model),
				prompt_tokens = COALESCE(?, prompt_tokens),
				completion_tokens = COALESCE(?, completion_tokens),
				total_tokens = COALESCE(?, total_tokens),
				cost_usd = CASE WHEN cost_source = 'reported' THEN cost_usd ELSE COALESCE(?, cost_usd) END,
				input_tokens = COALESCE(?, input_tokens),
				cache_read_input_tokens = COALESCE(?, cache_read_input_tokens),
				cache_creation_input_tokens = COALESCE(?, cache_creation_input_tokens),
				cache_creation_1h_input_tokens = COALESCE(?, cache_creation_1h_input_tokens),
				output_tokens = COALESCE(?, output_tokens),
				output_tokens_per_second = COALESCE(?, output_tokens_per_second),
				output_tokens_per_second_approx = COALESCE(?, output_tokens_per_second_approx),
				estimated_cost_usd = COALESCE(?, estimated_cost_usd),
				cost_source = CASE WHEN cost_source = 'reported' OR ? IS NULL THEN cost_source ELSE ? END,
				cost_is_byok = CASE WHEN cost_source = 'reported' THEN COALESCE(cost_is_byok, ?) ELSE COALESCE(?, cost_is_byok) END
			WHERE id = ?
		`,
				[
					usageFinalizedAt ?? null,
					usageSource ?? null,
					usage.model || null,
					usage.promptTokens ?? null,
					usage.completionTokens ?? null,
					usage.totalTokens ?? null,
					usage.costUsd ?? null,
					usage.inputTokens ?? null,
					usage.cacheReadInputTokens ?? null,
					usage.cacheCreationInputTokens ?? null,
					usage.cacheCreation1hInputTokens ?? null,
					usage.outputTokens ?? null,
					usage.tokensPerSecond || null,
					usage.tokensPerSecondApproximate && usage.tokensPerSecond ? 1 : null,
					usage.estimatedCostUsd ?? null,
					usage.costUsd ?? null,
					resolveCostSource(usage.costUsd, usage.costSource),
					usage.costIsByok == null ? null : Number(usage.costIsByok),
					usage.costIsByok == null ? null : Number(usage.costIsByok),
					requestId,
				],
			);
		}

		if (
			response &&
			(response.stopReason != null || response.refusalCategory != null)
		) {
			await this.run(
				`
			UPDATE requests
			SET
				stop_reason = COALESCE(?, stop_reason),
				refusal_category = COALESCE(?, refusal_category)
			WHERE id = ?
		`,
				[
					response.stopReason ?? null,
					response.refusalCategory ?? null,
					requestId,
				],
			);
		}

		// The vector-less arm only: with a usage statement in play the provenance
		// already committed with it, and a second write here would reopen the
		// window this method closes.
		if (usageSource && !usage)
			await this.markUsageSource(requestId, usageSource);
	}

	/**
	 * Settle `requests.usage_source` for a row, once.
	 *
	 * `COALESCE(usage_source, ?)` — stored value FIRST. A non-NULL value is the
	 * row's statement that its accounting is finished, so a second write is a
	 * no-op rather than a correction. The recorder uses this both to record the
	 * provenance a late patch established and to close the patch window with
	 * `'none'` when no usage ever arrived.
	 */
	async markUsageSource(
		requestId: string,
		usageSource: UsageSource,
	): Promise<void> {
		await this.run(
			`UPDATE requests SET usage_source = COALESCE(usage_source, ?) WHERE id = ?`,
			[usageSource, requestId],
		);
	}

	// Client API reads
	//
	// Both are scoped to ONE api key IN SQL. The predicate is the security
	// property of `/client/v1/requests/*`: a client presents the key it proxies
	// with and reads back its own requests, so a filter applied after the read
	// — or a caller that forgets to pass one — would publish every other
	// client's accounting. Rows with a NULL `api_key_id` belong to no key and
	// match neither query, because `= ?` is never true of NULL.
	//
	// A bridged request is read through its leg (see `legCtes`). The inner
	// rows Claude Code's model calls wrote are part of their leg's answer and
	// are never readable on their own.

	/**
	 * One request by id, for one api key. Null when no such request is
	 * readable FOR THIS KEY — which covers another key's request, one
	 * retention has deleted (or, bridged, whose leg started before
	 * `legsReadableSince`), and an id that never existed. The caller turns all
	 * of them into the same 404, so the surface cannot be used to probe for ids.
	 */
	async getClientRequest(
		apiKeyId: string,
		id: string,
		legsReadableSince: number,
	): Promise<ClientRequestRow | null> {
		return this.get<ClientRequestRow>(CLIENT_REQUEST_BY_ID_SQL, [
			id,
			legsReadableSince,
			apiKeyId,
			apiKeyId,
			1,
			id,
			apiKeyId,
		]);
	}

	/**
	 * One page of a key's requests carrying `tag`, oldest first.
	 *
	 * Keyset pagination over `(timestamp, id)`: ids are unique, so the pair is
	 * a total order and rows sharing a timestamp still have exactly one
	 * successor. An OFFSET would skip or repeat rows as new ones land during a
	 * scan, which is the one thing a reconciliation pass cannot tolerate.
	 *
	 * The request arm walks `idx_requests_correlation_tag` and the bridged arm
	 * `idx_sdk_bridge_turn_legs_correlation_tag`, each in ORDER BY order.
	 */
	async listClientRequestsByTag(opts: {
		apiKeyId: string;
		tag: string;
		limit: number;
		after?: { timestamp: number; id: string } | null;
		legsReadableSince: number;
	}): Promise<ClientRequestRow[]> {
		const { apiKeyId, tag, limit, after, legsReadableSince } = opts;
		const cursor = after ? [after.timestamp, after.timestamp, after.id] : [];
		return this.query<ClientRequestRow>(clientRequestsByTagSql(!!after), [
			tag,
			apiKeyId,
			...cursor,
			legsReadableSince,
			apiKeyId,
			apiKeyId,
			limit,
			tag,
			apiKeyId,
			...cursor,
			limit,
			limit,
		]);
	}

	// Payload management
	//
	// This repository has NO request_payloads write path: every payload row is
	// inserted by the off-thread payload-write worker (see
	// payload-write-worker.ts), which owns its own SQLite connection. The main
	// thread only produces the STORED FORM here. Native zstd and crypto work
	// runs asynchronously. The writer needs no key.
	async encodePayloadForStorage(
		frame: Uint8Array<ArrayBuffer>,
	): Promise<Uint8Array<ArrayBuffer>> {
		return encodePayloadBlob(frame);
	}

	async getPayload(id: string): Promise<unknown | null> {
		const row = await this.get<StoredPayloadRow>(
			`SELECT json, payload FROM request_payloads WHERE id = ?`,
			[id],
		);

		if (!row) return null;

		// Decode errors must propagate: wrong/missing keys, tampering and corrupt
		// blobs or compressed rows must not look like absent data. Historical
		// malformed JSON remains tolerated.
		return decodeStoredPayload(row);
	}

	async listPayloads(
		limit = 50,
	): Promise<Array<{ id: string; json: string | null }>> {
		const rows = await this.query<{ id: string } & StoredPayloadRow>(
			`
			SELECT rp.id, rp.json, rp.payload
			FROM request_payloads rp
			JOIN requests r ON rp.id = r.id
			ORDER BY r.timestamp DESC
			LIMIT ?
		`,
			[limit],
		);
		return Promise.all(
			rows.map(async (row) => ({
				id: row.id,
				json: await decodeForList(row.id, row),
			})),
		);
	}

	async listPayloadsWithAccountNames(limit = 50): Promise<
		Array<{
			id: string;
			json: string | null;
			timestamp: number;
			account_name: string | null;
		}>
	> {
		const rows = await this.query<
			{
				id: string;
				timestamp: number;
				account_name: string | null;
			} & StoredPayloadRow
		>(
			`
			SELECT r.id, r.timestamp, rp.json, rp.payload, a.name as account_name
			FROM requests r
			LEFT JOIN request_payloads rp ON rp.id = r.id
			LEFT JOIN accounts a ON r.account_used = a.id
			ORDER BY r.timestamp DESC
			LIMIT ?
		`,
			[limit],
		);
		return Promise.all(
			rows.map(async (row) => ({
				id: row.id,
				timestamp: row.timestamp,
				json: await decodeForList(row.id, row),
				account_name: row.account_name,
			})),
		);
	}

	// Analytics queries
	async getRecentRequests(limit = 100): Promise<
		Array<{
			id: string;
			timestamp: number;
			method: string;
			path: string;
			account_used: string | null;
			status_code: number | null;
			success: boolean;
			response_time_ms: number | null;
		}>
	> {
		const rows = await this.query<{
			id: string;
			timestamp: number;
			method: string;
			path: string;
			account_used: string | null;
			status_code: number | null;
			success: 0 | 1;
			response_time_ms: number | null;
		}>(
			`
			SELECT id, timestamp, method, path, account_used, status_code, success, response_time_ms
			FROM requests
			ORDER BY timestamp DESC
			LIMIT ?
		`,
			[limit],
		);
		return rows.map((row) => ({
			...row,
			success: !!row.success,
		}));
	}

	async getRequestStats(since?: number): Promise<{
		totalRequests: number;
		successfulRequests: number;
		failedRequests: number;
		avgResponseTime: number | null;
	}> {
		const whereClause = `WHERE ${ratedOutcomeSql("requests")}${since ? " AND timestamp > ?" : ""}`;
		const params = since ? [since] : [];

		const result = await this.get<{
			total_requests: number;
			successful_requests: number;
			failed_requests: number;
			avg_response_time: number | null;
		}>(
			`
			SELECT
				COUNT(*) as total_requests,
				SUM(CASE WHEN success = TRUE THEN 1 ELSE 0 END) as successful_requests,
				SUM(CASE WHEN success = FALSE THEN 1 ELSE 0 END) as failed_requests,
				AVG(response_time_ms) as avg_response_time
			FROM requests
			${whereClause}
		`,
			params,
		);

		return {
			totalRequests: result?.total_requests || 0,
			successfulRequests: result?.successful_requests || 0,
			failedRequests: result?.failed_requests || 0,
			avgResponseTime: result?.avg_response_time || null,
		};
	}

	/**
	 * Aggregate statistics with optional time range
	 * Consolidates duplicate SQL queries from stats handlers
	 */
	async aggregateStats(rangeMs?: number): Promise<{
		totalRequests: number;
		successfulRequests: number;
		avgResponseTime: number | null;
		totalTokens: number;
		totalCostUsd: number;
		inputTokens: number;
		outputTokens: number;
		cacheReadInputTokens: number;
		cacheCreationInputTokens: number;
		avgTokensPerSecond: number | null;
	}> {
		const whereClause = `WHERE ${ratedOutcomeSql("requests")}${rangeMs ? " AND timestamp > ?" : ""}`;
		const params = rangeMs ? [Date.now() - rangeMs] : [];

		const result = await this.get<{
			total_requests: number;
			successful_requests: number;
			avg_response_time: number | null;
			total_tokens: number | null;
			total_cost_usd: number | null;
			input_tokens: number | null;
			output_tokens: number | null;
			cache_read_input_tokens: number | null;
			cache_creation_input_tokens: number | null;
			avg_tokens_per_second: number | null;
		}>(
			`
			SELECT
				COUNT(*) as total_requests,
				SUM(CASE WHEN success = TRUE THEN 1 ELSE 0 END) as successful_requests,
				AVG(response_time_ms) as avg_response_time,
				SUM(total_tokens) as total_tokens,
				SUM(cost_usd) as total_cost_usd,
				SUM(input_tokens) as input_tokens,
				SUM(output_tokens) as output_tokens,
				SUM(cache_read_input_tokens) as cache_read_input_tokens,
				SUM(cache_creation_input_tokens) as cache_creation_input_tokens,
				AVG(output_tokens_per_second) as avg_tokens_per_second
			FROM requests
			${whereClause}
		`,
			params,
		);

		return {
			totalRequests: result?.total_requests || 0,
			successfulRequests: result?.successful_requests || 0,
			avgResponseTime: result?.avg_response_time || null,
			totalTokens: result?.total_tokens || 0,
			totalCostUsd: result?.total_cost_usd || 0,
			inputTokens: result?.input_tokens || 0,
			outputTokens: result?.output_tokens || 0,
			cacheReadInputTokens: result?.cache_read_input_tokens || 0,
			cacheCreationInputTokens: result?.cache_creation_input_tokens || 0,
			avgTokensPerSecond: result?.avg_tokens_per_second || null,
		};
	}

	/**
	 * Get recent error messages
	 */
	async getRecentErrors(limit = 10): Promise<string[]> {
		const errors = await this.query<{ error_message: string }>(
			`
			SELECT error_message
			FROM requests
			WHERE success = FALSE AND error_message IS NOT NULL
			ORDER BY timestamp DESC
			LIMIT ?
		`,
			[limit],
		);
		return errors.map((e: { error_message: string }) => e.error_message);
	}

	async getRequestsByAccount(since?: number): Promise<
		Array<{
			accountId: string;
			accountName: string | null;
			requestCount: number;
			successRate: number;
		}>
	> {
		const whereClause = `WHERE ${ratedOutcomeSql("r")}${since ? " AND r.timestamp > ?" : ""}`;
		const params = since ? [since] : [];

		const rows = await this.query<{
			account_id: string;
			account_name: string | null;
			request_count: number;
			success_rate: number;
		}>(
			`
			SELECT
				r.account_used as account_id,
				a.name as account_name,
				COUNT(*) as request_count,
				SUM(CASE WHEN r.success = TRUE THEN 1 ELSE 0 END) * 100.0 / COUNT(*) as success_rate
			FROM requests r
			LEFT JOIN accounts a ON r.account_used = a.id
			${whereClause}
			GROUP BY r.account_used
			ORDER BY request_count DESC
		`,
			params,
		);
		return rows.map((row) => ({
			accountId: row.account_id,
			accountName: row.account_name,
			requestCount: row.request_count,
			successRate: row.success_rate,
		}));
	}

	/**
	 * Failed requests in range, grouped by raw message + status + time bucket.
	 *
	 * Classification into a {@link StopCause} happens in TypeScript, not here:
	 * `error_message` mixes proxy terminals with free-form upstream text, and
	 * encoding that vocabulary as SQL CASE arms would put the rule in a second
	 * place that the public widget read could disagree with.
	 *
	 * Served by `idx_requests_success_timestamp` — `(success, timestamp DESC)`,
	 * created in performance-indexes.ts — as a covering index, verified against
	 * the live planner. That still holds for the UNFILTERED read, which is the
	 * one the Overview-era caller made and the one the public widget makes.
	 * A filtered read adds predicates on columns the index does not carry, so it
	 * costs a row lookup per candidate; those reads come from an analytics tab
	 * with a filter panel open and are expected to be rarer.
	 *
	 * Grouping deliberately omits the model: adding it multiplies the row count
	 * by the model cardinality on top of the bucket cardinality. The per-cause
	 * top model comes from {@link getStopModelBreakdown}, which has no bucket
	 * dimension and stays small.
	 */
	async getStopsByBucket(opts: {
		sinceMs: number;
		bucketMs: number;
		filters?: RequestFilters;
	}): Promise<
		Array<{
			errorMessage: string | null;
			statusCode: number | null;
			bucketMs: number;
			count: number;
			firstSeenMs: number;
			lastSeenMs: number;
		}>
	> {
		const filter = buildRequestFilterConditions(opts.filters, "r");
		const rows = await this.query<{
			error_message: string | null;
			status_code: number | null;
			bucket: number;
			c: number;
			first_ms: number;
			last_ms: number;
		}>(
			`
			SELECT
				r.error_message AS error_message,
				r.status_code AS status_code,
				(r.timestamp / ?) * ? AS bucket,
				COUNT(*) AS c,
				MIN(r.timestamp) AS first_ms,
				MAX(r.timestamp) AS last_ms
			FROM requests r
			WHERE r.success = 0 AND r.timestamp >= ?${filter.conditions
				.map((condition) => ` AND ${condition}`)
				.join("")}
			GROUP BY r.error_message, r.status_code, bucket
		`,
			[opts.bucketMs, opts.bucketMs, opts.sinceMs, ...filter.binds],
		);
		return rows.map((row) => ({
			errorMessage: row.error_message,
			statusCode: row.status_code,
			bucketMs: row.bucket,
			count: row.c,
			firstSeenMs: row.first_ms,
			lastSeenMs: row.last_ms,
		}));
	}

	/**
	 * Failed requests in range by raw message + status + requested model.
	 *
	 * Feeds the per-cause "top requested model" line, which is what makes a
	 * historical row readable after the fact: a cause whose blocks are almost
	 * all one model is usually not the story its label tells, and rows written
	 * before the proxy learned to tell those apart keep their old label forever.
	 *
	 * `requested_model` is the INGRESS model (what the client asked for), which
	 * is the one worth naming; `model` is the fallback for rows recorded before
	 * that column existed.
	 */
	async getStopModelBreakdown(opts: {
		sinceMs: number;
		filters?: RequestFilters;
	}): Promise<
		Array<{
			errorMessage: string | null;
			statusCode: number | null;
			model: string | null;
			count: number;
		}>
	> {
		const filter = buildRequestFilterConditions(opts.filters, "r");
		const rows = await this.query<{
			error_message: string | null;
			status_code: number | null;
			m: string | null;
			c: number;
		}>(
			`
			SELECT
				r.error_message AS error_message,
				r.status_code AS status_code,
				COALESCE(r.requested_model, r.model) AS m,
				COUNT(*) AS c
			FROM requests r
			WHERE r.success = 0 AND r.timestamp >= ?${filter.conditions
				.map((condition) => ` AND ${condition}`)
				.join("")}
			GROUP BY r.error_message, r.status_code, m
		`,
			[opts.sinceMs, ...filter.binds],
		);
		return rows.map((row) => ({
			errorMessage: row.error_message,
			statusCode: row.status_code,
			model: row.m,
			count: row.c,
		}));
	}

	/**
	 * Individual failed requests carrying one of `labels`, as raw rows.
	 *
	 * Unaggregated on purpose: the pool-sizing read buckets these into weekly
	 * cycles whose boundaries are derived from usage samples, so no grouping
	 * available in SQL matches the buckets they end up in. The label list is a
	 * closed set of proxy terminals (a handful of values), so the predicate
	 * stays selective and the result set stays in the hundreds.
	 *
	 * `requested_model` is the INGRESS model — what the client asked for — and
	 * the only key that can say which accounts could have served the request;
	 * `model` is the fallback for rows recorded before that column existed.
	 */
	async getStopRows(
		sinceMs: number,
		labels: readonly string[],
	): Promise<
		Array<{ label: string; model: string | null; timestamp: number }>
	> {
		if (labels.length === 0) return [];
		const placeholders = labels.map(() => "?").join(", ");
		const rows = await this.query<{
			error_message: string;
			model: string | null;
			timestamp: number;
		}>(
			`SELECT error_message, COALESCE(requested_model, model) AS model, timestamp
			 FROM requests
			 WHERE success = 0 AND timestamp >= ? AND error_message IN (${placeholders})
			 ORDER BY timestamp`,
			[sinceMs, ...labels],
		);
		return rows.map((row) => ({
			label: row.error_message,
			model: row.model ?? null,
			timestamp: Number(row.timestamp),
		}));
	}

	/**
	 * Total requests in range — the denominator a blocked count needs to be a
	 * rate. Under filters it counts the SAME selection the numerator does, so
	 * the two figures stay comparable.
	 */
	async countRequestsSince(opts: {
		sinceMs: number;
		filters?: RequestFilters;
	}): Promise<number> {
		const filter = buildRequestFilterConditions(opts.filters, "r");
		const row = await this.get<{ c: number }>(
			`SELECT COUNT(*) AS c FROM requests r WHERE r.timestamp >= ? AND ${ratedOutcomeSql("r")}${filter.conditions
				.map((condition) => ` AND ${condition}`)
				.join("")}`,
			[opts.sinceMs, ...filter.binds],
		);
		return row?.c ?? 0;
	}

	/**
	 * How many accounts were eligible to serve each request, as a histogram.
	 *
	 * This is the redundancy signal no forecast can see. A pool that never drops
	 * below two eligible accounts has margin that no projection can take away;
	 * one that spends most of its time at one candidate is a single failure away
	 * from a stop however much quota it reports.
	 *
	 * Rows with a NULL `candidates_count` are excluded rather than folded into
	 * zero — "not recorded" and "nothing was eligible" are opposite readings,
	 * and zero is the one that means an outage.
	 *
	 * The unfiltered read stays on `request_routing` alone. A filtered one has
	 * to join `requests`, because every filter dimension lives on that row and
	 * nowhere here; the join also drops routing rows whose request has since
	 * been retained away, which is the correct reading of "requests matching
	 * this selection".
	 */
	async getCandidateCountDistribution(opts: {
		sinceMs: number;
		filters?: RequestFilters;
	}): Promise<Array<{ candidatesCount: number; requests: number }>> {
		const filter = buildRequestFilterConditions(opts.filters, "r");
		const filtered = hasRequestFilters(opts.filters);
		const sql = filtered
			? `
			SELECT rr.candidates_count AS candidates_count, COUNT(*) AS c
			FROM request_routing rr
			JOIN requests r ON r.id = rr.request_id
			WHERE rr.created_at >= ? AND rr.candidates_count IS NOT NULL
				AND ${ratedOutcomeSql("r")}${filter.conditions
					.map((condition) => ` AND ${condition}`)
					.join("")}
			GROUP BY rr.candidates_count
			ORDER BY rr.candidates_count ASC
		`
			: `
			SELECT candidates_count, COUNT(*) AS c
			FROM request_routing
			WHERE created_at >= ? AND candidates_count IS NOT NULL
				AND ${withoutUnratedRequestSinceSql("request_id")}
			GROUP BY candidates_count
			ORDER BY candidates_count ASC
		`;
		const rows = await this.query<{ candidates_count: number; c: number }>(
			sql,
			filtered ? [opts.sinceMs, ...filter.binds] : [opts.sinceMs, opts.sinceMs],
		);
		return rows.map((row) => ({
			candidatesCount: row.candidates_count,
			requests: row.c,
		}));
	}

	// Retention DELETEs (requests / payloads by age, orphaned payloads) now run
	// off the main thread in the incremental-vacuum worker's "cleanup" kind —
	// see runCleanup() in incremental-vacuum-worker.ts, driven by
	// DatabaseOperations.cleanupOldRequests(). The former deleteOlderThan /
	// deleteOrphanedPayloads / deletePayloadsOlderThan methods lived here and ran
	// synchronously on the main connection, which froze the event loop for
	// seconds when purging large payload blobs; they were removed with that fix.
}
