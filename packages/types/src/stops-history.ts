/**
 * The retrospective "how often was I actually stopped, and why" surface.
 *
 * Every other quota surface in the dashboard is a FORECAST. A forecast can
 * always be wrong, so it can never settle the question it is asked; a measured
 * base rate can. This is the only surface that reports what already happened.
 *
 * It exists because the forecasts and the failures were measuring different
 * things. Over one 45-day production window, 584 of 459,894 requests were
 * blocked (0.13%) — and of the 304 filed under `all_accounts_failed`, 300 were
 * a single retired model that no account could serve, while the account behind
 * them sat at 11% of its weekly limit. The pool tiles were green and correct
 * the entire time.
 */

/**
 * Why a recorded request did not complete, as a closed internal set.
 *
 * `requests.error_message` cannot be read as an enum: it holds terminal labels
 * written by the give-up path (`all_accounts_failed`), per-attempt
 * `RateLimitReason` strings (`family_weekly_exhausted_429`), and free-form
 * `"<status> <upstream text>"` built from whatever the provider returned. So
 * the raw string is classified into this set server-side and travels only as a
 * truncated sample afterwards — never as a key a client groups on.
 *
 * `other` is mandatory and load-bearing: a proxy that grows a new terminal
 * tomorrow must land somewhere honest rather than silently vanishing from a
 * total that is supposed to account for every unsuccessful recorded request.
 */
export type StopCause =
	/** The pool genuinely had no account with capacity left. */
	| "pool_quota_exhausted"
	/** One model family's weekly quota was spent while the account was otherwise fine. */
	| "family_weekly_exhausted"
	/** No account could serve the requested model. Not a capacity event. */
	| "model_not_served"
	/** Every eligible account's translator refused the body; nothing reached upstream. */
	| "request_untranslatable"
	/** Every OAuth account's refresh token was past its maximum age. */
	| "oauth_tokens_expired"
	/** The request was pinned to a target that could not serve it; pinning forbids failover. */
	| "pinned_target_unavailable"
	/** The upstream provider was returning overload errors pool-wide. */
	| "provider_overloaded"
	/** The proxy's own pacing or burst-retry budget refused the request. */
	| "usage_throttled"
	/** Every candidate was held at the usage ceiling its owner set. */
	| "usage_ceiling"
	/** The request was larger than any eligible account's context window. */
	| "context_window_exceeded"
	/** A non-2xx forwarded from upstream that is none of the above. */
	| "upstream_error"
	| "client_disconnected"
	| "request_timed_out"
	| "stream_failed"
	| "stream_limited"
	| "all_accounts_failed"
	| "other";

export const STOP_CAUSES: readonly StopCause[] = [
	"pool_quota_exhausted",
	"family_weekly_exhausted",
	"model_not_served",
	"request_untranslatable",
	"oauth_tokens_expired",
	"pinned_target_unavailable",
	"provider_overloaded",
	"usage_throttled",
	"usage_ceiling",
	"context_window_exceeded",
	"upstream_error",
	"client_disconnected",
	"request_timed_out",
	"stream_failed",
	"stream_limited",
	"all_accounts_failed",
	"other",
];

/**
 * Exact `error_message` values, by cause.
 *
 * Kept as an explicit table rather than prefix matching so that adding a
 * terminal to the proxy without classifying it here shows up as an `other`
 * bucket climbing — a visible gap — instead of being absorbed into a
 * neighbouring cause by a loose prefix rule.
 */
const EXACT_LABELS: Readonly<Record<string, StopCause>> = {
	all_accounts_failed: "pool_quota_exhausted",
	pool_exhausted: "pool_quota_exhausted",
	weekly_exhausted_429: "pool_quota_exhausted",
	session_exhausted_429: "pool_quota_exhausted",
	anthropic_excluded_no_account: "pool_quota_exhausted",
	family_weekly_exhausted: "family_weekly_exhausted",
	family_weekly_exhausted_429: "family_weekly_exhausted",
	model_not_served: "model_not_served",
	request_untranslatable: "request_untranslatable",
	oauth_tokens_expired: "oauth_tokens_expired",
	pinned_target_unavailable: "pinned_target_unavailable",
	pinned_no_available_account: "pinned_target_unavailable",
	provider_overloaded: "provider_overloaded",
	burst_retry_exhausted: "usage_throttled",
	usage_throttled: "usage_throttled",
	usage_ceiling: "usage_ceiling",
	context_window_exceeded: "context_window_exceeded",
};

/**
 * CLIENT-FACING refusals: the request ended here, with no account left to try.
 *
 * `family_weekly_exhausted` and `pool_exhausted` are written by the
 * zero-candidates terminals, so one row is one refused request. These are the
 * only stop labels the pool-sizing add signal may act on — anything that
 * failed over successfully is not evidence that the pool was too small.
 */
export const POOL_SIZING_TERMINAL_STOP_LABELS = [
	"family_weekly_exhausted",
	"pool_exhausted",
] as const;

/**
 * PER-ATTEMPT rejections, written with a synthetic request id before failover
 * continues. A row here usually sits behind a request the client was served
 * anyway, so counting it as a refusal would inflate the failure rate by the
 * pool's own retry depth. Shown, never counted.
 */
export const POOL_SIZING_REJECTED_ATTEMPT_LABELS = [
	"weekly_exhausted_429",
	"session_exhausted_429",
	"family_weekly_exhausted_429",
] as const;

/**
 * Stops shown apart from every capacity row.
 *
 * `all_accounts_failed` is the give-up terminal after failovers, and in the
 * measured 45-day window 300 of its 304 rows were a single retired model that
 * no account could serve — a model-availability event wearing a capacity
 * label. `anthropic_excluded_no_account` is a routing exclusion, not a spent
 * window. Neither says anything about pool size, so neither is attributed.
 */
export const POOL_SIZING_SEPARATE_STOP_LABELS = [
	"all_accounts_failed",
	"anthropic_excluded_no_account",
] as const;

/**
 * Classify one `requests.error_message` into a {@link StopCause}.
 *
 * Legacy classification used by the public event stream. History reads use
 * classifyRequestOutcomeCause below, shared by the dashboard and public Stops
 * API. Keep this mapping stable for existing event-stream consumers.
 *
 * @param errorMessage the raw stored string, or null
 * @param statusCode the recorded response status, used only to separate a
 *   forwarded upstream failure from an unrecognised proxy label
 */
export function classifyStopCause(
	errorMessage: string | null | undefined,
	statusCode: number | null | undefined,
): StopCause {
	// Emptiness is judged AFTER trimming: a whitespace-only message is no
	// evidence at all, and treating it as a present-but-unrecognised label would
	// let the status-code fallback below classify a blank row as an upstream
	// failure it has nothing to say about.
	const trimmed = errorMessage?.trim() ?? "";
	if (trimmed === "") return "other";
	if (Object.hasOwn(EXACT_LABELS, trimmed)) return EXACT_LABELS[trimmed];

	// Free-form upstream text is recorded as "<status> <provider message>", so a
	// leading status code is the tell that this is a forwarded failure rather
	// than a proxy verdict. Matching the shape, not the wording: the message
	// half is provider-authored and changes without notice.
	if (/^\d{3}\s/.test(trimmed)) return "upstream_error";

	// A recorded HTTP failure with an unrecognised message is still an upstream
	// failure; only a row with no usable status is genuinely unclassifiable.
	if (typeof statusCode === "number" && statusCode >= 400) {
		return "upstream_error";
	}
	return "other";
}

/** Outcomes of recorded unsuccessful client requests, separate from HTTP status. */
export type RequestOutcome =
	| "blocked"
	| "failed"
	| "disconnected"
	| "unclassified";
export const REQUEST_OUTCOMES = [
	"blocked",
	"failed",
	"disconnected",
	"unclassified",
] as const;

const OUTCOME_BY_CAUSE: Record<StopCause, RequestOutcome> = {
	pool_quota_exhausted: "blocked",
	family_weekly_exhausted: "blocked",
	model_not_served: "blocked",
	request_untranslatable: "blocked",
	oauth_tokens_expired: "blocked",
	pinned_target_unavailable: "blocked",
	provider_overloaded: "blocked",
	usage_throttled: "blocked",
	usage_ceiling: "blocked",
	context_window_exceeded: "blocked",
	upstream_error: "failed",
	client_disconnected: "disconnected",
	request_timed_out: "failed",
	stream_failed: "failed",
	stream_limited: "failed",
	all_accounts_failed: "failed",
	other: "unclassified",
};
export function outcomeForCause(cause: StopCause): RequestOutcome {
	return OUTCOME_BY_CAUSE[cause];
}

/**
 * `requests.error_message` of a request whose client left after an upstream
 * attempt was dispatched but before any response reached it. Such a row is
 * stored with `status_code` 499 and `success` NULL, so it counts neither as a
 * success nor as a failure.
 */
export const CLIENT_CLOSED_REQUEST = "client_closed_request";

/** Whether a recorded request is a pre-head client abort (see {@link CLIENT_CLOSED_REQUEST}). */
export function isPreHeadClientAbort(
	statusCode: number | null | undefined,
	errorMessage: string | null | undefined,
): boolean {
	return statusCode === 499 && errorMessage === CLIENT_CLOSED_REQUEST;
}

const HISTORY_LABELS: Readonly<Record<string, StopCause>> = {
	"client disconnected": "client_disconnected",
	[CLIENT_CLOSED_REQUEST]: "client_disconnected",
	"request timed out": "request_timed_out",
	"stream error": "stream_failed",
	upstream_stream_error: "stream_failed",
	stream_truncated_mid_content: "stream_failed",
	native_responses_stream_failed: "stream_failed",
	native_responses_no_terminal: "stream_failed",
	native_responses_parse_error: "stream_failed",
	native_responses_parse_limit: "stream_failed",
	rate_limit_error: "stream_limited",
	overloaded_error: "stream_limited",
	all_accounts_failed: "all_accounts_failed",
	anthropic_excluded_no_account: "pinned_target_unavailable",
	pinned_account_missing: "pinned_target_unavailable",
	pinned_account_unavailable: "pinned_target_unavailable",
	pinned_header_rejected: "pinned_target_unavailable",
	pinned_resolution_error: "pinned_target_unavailable",
};

/**
 * History reports the stored terminal reason, not intent or delivery proof.
 * In particular a disconnect can be a user cancellation, harness abort or
 * network closure. Error-envelope capture can replace the transport reason;
 * missing historical facts cannot be reconstructed by this reader.
 *
 * Deliberately layered over the legacy classifier: the public event stream
 * still calls all_accounts_failed pool_quota_exhausted for wire compatibility,
 * while both history surfaces name the generic give-up without asserting quota.
 */
export function classifyRequestOutcomeCause(
	errorMessage: string | null | undefined,
	statusCode: number | null | undefined,
): StopCause {
	const trimmed = errorMessage?.trim() ?? "";
	return Object.hasOwn(HISTORY_LABELS, trimmed)
		? HISTORY_LABELS[trimmed]
		: classifyStopCause(trimmed, statusCode);
}

/**
 * Verified legacy direct-saveRequest attempt audits, ONLY at HTTP 429.
 * These historical writers used synthetic IDs and wrote no request_routing row.
 * Current attempts live in separate routing tables. Do not widen this to every
 * 429, a suffix rule, or the pool-sizing list (which serves a different purpose).
 */
export const LEGACY_ATTEMPT_AUDIT_429_LABELS: readonly string[] = [
	"weekly_exhausted_429",
	"session_exhausted_429",
	"family_weekly_exhausted_429",
	"model_fallback_429",
];
export function isLegacyAttemptAudit(
	errorMessage: string | null | undefined,
	statusCode: number | null | undefined,
): boolean {
	return (
		statusCode === 429 &&
		LEGACY_ATTEMPT_AUDIT_429_LABELS.includes(errorMessage ?? "")
	);
}

/** One bucket of the per-cause time series. */
export interface StopsHistoryPoint {
	/** Bucket start, ms since epoch. */
	ts: number;
	count: number;
}

export interface StopsHistoryCause {
	cause: StopCause;
	count: number;
	firstSeenMs: number;
	lastSeenMs: number;
	/**
	 * The model most often requested under this cause, and how many of the
	 * cause's blocks it accounts for.
	 *
	 * Present on EVERY cause row, not only suspicious ones. A cause that is
	 * dominated by one model is usually not the story its label tells — the
	 * production case that motivated this surface reads
	 * "pool quota exhausted - gpt-5.2-codex x300", which is self-evidently a
	 * model problem even though the label says quota, and rows written before
	 * the proxy learned to distinguish the two keep the old label forever.
	 */
	topRequestedModel: string | null;
	topRequestedModelCount: number;
	/** Truncated raw `error_message`. Provenance for a human, never a key. */
	sampleErrorMessage: string | null;
	series: StopsHistoryPoint[];
}

/**
 * How much redundancy the pool actually had, per request.
 *
 * `request_routing.candidates_count` is the number of accounts eligible to
 * serve each request. It is the leading indicator the forecasts cannot see: a
 * pool that never drops below two candidates has margin no projection can take
 * away, and one that spends most of its time at one candidate is a single
 * failure from a stop regardless of how much quota it shows.
 */
export interface StopsHistoryCandidates {
	observedRequests: number;
	zeroCandidateRequests: number;
	distribution: Array<{ candidatesCount: number; requests: number }>;
}

export interface StopsHistoryResponse {
	range: string;
	bucketMs: number;
	windowStartsAt: number;
	windowEndsAt: number;
	/** The denominator. A blocked count without it is not a rate. */
	totalRequests: number;
	/** Explicit proxy refusals, also available as outcomeTotals.blocked. */
	blockedRequests: number;
	outcomeTotals: Record<RequestOutcome, number>;
	/** Historical retry audit rows omitted from both outcomes and totalRequests. */
	excludedAttemptAuditRows: number;
	/** All recorded unsuccessful outcomes, including failures and disconnects. */
	causes: StopsHistoryCause[];
	candidates: StopsHistoryCandidates;
}
