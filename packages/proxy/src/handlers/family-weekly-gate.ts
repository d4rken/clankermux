import {
	computeThrottleResumeAt,
	FAMILY_WEEKLY_EXHAUSTED_THRESHOLD_PERCENT,
	getAccountWideClaimHeadroom,
	getExhaustedFamilies,
	getModelFamily,
	getScopedClaimRejection,
	getScopedFamilyLimits,
	hasAccountWideUnifiedRejection as hasAccountWideUnifiedRejectionHeaders,
	isFamilyWeeklyExhaustedWithHeadroom,
	type ModelFamily,
} from "@clankermux/core";
import type { AnyUsageData } from "@clankermux/providers";
import type {
	Account,
	AnthropicUsageData,
	CapacitySignal,
} from "@clankermux/types";
import {
	ceilRetryAfterSeconds,
	clampRetryAfterSeconds,
	DEFAULT_RECHECK_RETRY_AFTER_SECONDS,
} from "../retry-after";

/**
 * Max age of cached usage data the family-weekly gate will trust (2× the 90s
 * default usage poll interval, matching `ensureUsageFreshForSelection`). Older
 * than this, `getFreshPollCapacity` returns null and the gate fails open. A plain
 * constant (not a config knob) keeps this off the request hot path and out of
 * every proxy test's ctx.config mock.
 */
export const FAMILY_WEEKLY_MAX_USAGE_AGE_MS = 180_000;

/**
 * An Anthropic account excluded from serving a request because the request's
 * model family has exhausted its weekly quota, while the account still has
 * unified (5h/7d) headroom for other families.
 */
export interface FamilyWeeklyExcludedAccount {
	account: Account;
	/** The requested model family that is weekly-exhausted on this account. */
	family: ModelFamily;
	/** Epoch ms at which the family's weekly window resets. */
	resetAt: number;
}

/**
 * Pure per-account decision for the proactive family-weekly gate.
 *
 * Returns an exclusion (carrying the family reset time) when the account's
 * requested model family is weekly-exhausted AND the account still has unified
 * headroom for other families; otherwise returns null (keep the account).
 *
 * Fails open: an unresolved family, or null/stale/malformed capacity, yields
 * null — this gate must never be the thing that sidelines an account on missing
 * evidence (the account-wide cooldown path remains the fallback). Non-Anthropic
 * usage data is handled safely because `getExhaustedFamilies` runs it through
 * `normalizeAnthropicUsage`, which returns an empty scoped list for any shape it
 * doesn't recognize — so the cast below is safe.
 */
export function resolveFamilyWeeklyExclusion(
	account: Account,
	modelForGate: string | null,
	usageData: AnyUsageData | null,
	capacity: CapacitySignal | null,
	now: number,
): FamilyWeeklyExcludedAccount | null {
	const family = modelForGate ? getModelFamily(modelForGate) : null;
	if (!family) return null;
	// `getExhaustedFamilies` normalizes any shape and yields [] for non-Anthropic
	// data, so this cast is safe — mirrors dashboard-web/src/lib/secondary-limits.ts.
	const data = (usageData ?? undefined) as AnthropicUsageData | undefined;
	if (!isFamilyWeeklyExhaustedWithHeadroom(data, capacity, family, now)) {
		return null;
	}
	// The predicate above guarantees a matching exhausted entry exists; fall back
	// defensively to `now` so a non-finite reset can never poison Retry-After.
	const match = getExhaustedFamilies(data, now).find(
		(e) => e.family === family,
	);
	return { account, family, resetAt: match?.resetsAtMs ?? now };
}

/**
 * An Anthropic account held back from a request because the request's model
 * family is burning its per-family weekly quota faster than an even pace,
 * while the family is not yet spent.
 */
export interface FamilyWeeklyPacedAccount {
	account: Account;
	/** The requested model family that is running ahead of pace. */
	family: ModelFamily;
	/** Epoch ms at which an even burn catches up with the reported usage. */
	resumeAt: number;
}

/**
 * Pure per-account decision for family-aware weekly PACING — the companion to
 * {@link resolveFamilyWeeklyExclusion}, which only fires once a family is
 * spent. Account-wide 5h/7d pacing lives in the usage-throttling gate; this is
 * what makes the per-family weekly windows pace too, and it is deliberately
 * scoped to the REQUESTED family so an overpaced Fable can never delay Opus
 * traffic on the same account.
 *
 * Returns the paced account (with the instant an even burn catches up) or null.
 * Null in every one of these cases:
 *  - the model resolves to no family;
 *  - capacity is null, non-finite or has no unified headroom — the same
 *    fail-open guard the exclusion uses, so an account-wide problem stays with
 *    the account-wide paths instead of being reported as family pacing;
 *  - no scoped entry for the family is BELOW the exhaustion threshold. At or
 *    above it the family is spent and the exclusion gate owns the decision;
 *    this helper stays silent even when called directly.
 *  - no qualifying entry is ahead of pace.
 *
 * When several entries collapse to the family (multiple scope surfaces), the
 * LATEST catch-up instant across them wins: the account is not paced-clear
 * until every one of its windows is.
 */
export function resolveFamilyWeeklyPacing(
	account: Account,
	modelForGate: string | null,
	usageData: AnyUsageData | null,
	capacity: CapacitySignal | null,
	now: number,
): FamilyWeeklyPacedAccount | null {
	const family = modelForGate ? getModelFamily(modelForGate) : null;
	if (!family) return null;
	if (
		capacity === null ||
		!Number.isFinite(capacity.minHeadroom) ||
		capacity.minHeadroom <= 0
	) {
		return null;
	}
	// `getScopedFamilyLimits` normalizes any shape and yields [] for
	// non-Anthropic data, so this cast is safe.
	const data = (usageData ?? undefined) as AnthropicUsageData | undefined;

	let resumeAt: number | null = null;
	for (const entry of getScopedFamilyLimits(data, family, now)) {
		if (entry.percent >= FAMILY_WEEKLY_EXHAUSTED_THRESHOLD_PERCENT) continue;
		// The weekly ceiling caps scoped weekly windows too.
		const entryResumeAt = computeThrottleResumeAt(
			entry.resetsAtMs,
			"seven_day_scoped",
			entry.percent,
			now,
			undefined,
			null,
			account.usage_ceiling_weekly_pct,
		);
		if (entryResumeAt === null) continue;
		if (resumeAt === null || entryResumeAt > resumeAt) resumeAt = entryResumeAt;
	}
	if (resumeAt === null) return null;
	return { account, family, resumeAt };
}

/**
 * Authoritative live-header evidence for the REACTIVE family-weekly rung.
 * Anthropic can reject a scoped claim while a recent usage poll still reports
 * capacity. Trust the response's scoped verdict regardless of cache freshness,
 * provided BOTH account-wide windows positively prove headroom. This prevents
 * a scoped weekly retry-after from becoming an account-wide cooldown or burst
 * hold, including when the rejection first appears during a held reprobe.
 *
 * Why this cannot misfire on the shapes that matter (measured over 1,145
 * production 429s — see the rate-limiting skill's 429-signals reference):
 *  - A per-IP BURST carries NO unified headers at all (973/973 measured), so
 *    the missing `unified-status` alone yields null.
 *  - A genuine ACCOUNT-WIDE 429 rejects `5h` or `7d` themselves (or shows no
 *    scoped claim), so it falls through to the existing cooldown handling.
 *  - The `overage` axis is a billing state, not a window: its token does not
 *    match the scoped-window shape and never counts as family evidence.
 *  - Worst case for an unknown future claim wrongly read as scoped: the 429
 *    fails over WITHOUT an account-wide cooldown, costing extra failover
 *    attempts — never a multi-hour lock. The proactive gate re-excludes from
 *    the cache as soon as polling recovers.
 *
 * Every predicate is conservative-AND: the overall unified status must be
 * `rejected`, BOTH account-wide windows must be present, non-rejecting AND
 * parse to utilization < 1 (a contradictory pair bails), and at least one
 * scoped-window token (`5h_*`/`7d_*`, e.g. `7d_oi`) must report `rejected`.
 * The per-claim parsing itself lives in `@clankermux/core`
 * (`unified-claim-headers.ts`) so the provider/proxy layers share one
 * scope-derivation; this module keeps the trust gate and the family verdict.
 */

/**
 * True when the live 429's unified headers report the ACCOUNT-WIDE `5h` or
 * `7d` window itself as rejecting. Live account-wide evidence outranks every
 * family verdict — including one derived from a fresh-looking cache that
 * simply lags the exhaustion — so the reactive family rung skips entirely and
 * the normal cooldown handling applies. A burst 429 carries no unified headers
 * at all, so this is false for it.
 */
export function hasAccountWideUnifiedRejection(response: Response): boolean {
	return hasAccountWideUnifiedRejectionHeaders(response.headers);
}

export function resolveFamilyWeeklyExclusionFromHeaders(
	account: Account,
	modelForGate: string | null,
	response: Response,
	now: number,
):
	| (Omit<FamilyWeeklyExcludedAccount, "resetAt"> & {
			/** Null when the live claim supplies no usable future reset. */
			resetAt: number | null;
	  })
	| null {
	// Header evidence is only trusted from the official Anthropic OAuth
	// upstream: anthropic-compatible providers (and anthropic accounts pointed
	// at a custom endpoint) could emit or forward these headers with different
	// semantics — or adversarially — to suppress their own cooldowns.
	if (account.provider !== "anthropic" || account.custom_endpoint) return null;
	const family = modelForGate ? getModelFamily(modelForGate) : null;
	if (!family) return null;

	const h = response.headers;
	if (h.get("anthropic-ratelimit-unified-status") !== "rejected") return null;

	// Account-wide pair: present, POSITIVELY non-blocking, and strictly under 1
	// on a full-string numeric parse. Any contradiction or unknown value bails.
	if (getAccountWideClaimHeadroom(h) === null) return null;

	// At least one REJECTING scoped-window claim (e.g. `7d_oi`). Soonest finite
	// future reset among them becomes the exclusion's resetAt.
	const scoped = getScopedClaimRejection(h, now);
	if (scoped === null) return null;

	return { account, family, resetAt: scoped.soonestResetMs };
}

/**
 * A family-capable sibling that is temporarily rate-limited (transient cooldown),
 * passed to the terminal so `Retry-After` reflects its short recovery rather than
 * the multi-day family window. See {@link resolveTransientlyCooledFamilySibling}.
 */
export interface TransientSiblingCooldown {
	/** The cooling sibling's display name (for the human-readable message). */
	name: string;
	/** Epoch ms at which the sibling recovers. */
	availableAt: number;
}

/**
 * Build the fail-clean 429 returned when every candidate account's requested
 * model family is weekly-exhausted. `Retry-After` is the soonest future
 * deadline known to the refusal, clamped to a re-check interval (a weekly
 * window resets days out) and falling back to a fixed default when nothing is
 * dated; `earliest_known_reset_at` in the body carries the deadline itself.
 *
 * When a `transientSibling` is supplied (a family-capable account unavailable
 * ONLY due to a cooldown), it is one of the deadlines considered and it selects
 * the message and the `family-weekly-sibling-cooldown` pool-status header.
 * Passing no `transientSibling` preserves the original genuinely-exhausted
 * behavior exactly.
 *
 * `ceilingHeld` are accounts held at their usage ceiling alongside the family
 * wall: each dated recovery is a deadline considered too, and the message
 * names them instead of claiming every account exhausted the family.
 */
export function createFamilyWeeklyExhaustedResponse(
	excluded: FamilyWeeklyExcludedAccount[],
	family: ModelFamily,
	requestModel: string | null,
	now: number,
	transientSibling?: TransientSiblingCooldown | null,
	ceilingHeld: ReadonlyArray<{
		name: string;
		recoveryAtMs: number | null;
	}> = [],
): Response {
	// Each entry is screened for finiteness and futurity BEFORE the minimum is
	// taken. An exclusion outlives the hold that produced it, so one whose reset
	// has already passed by the time this response is built is routine, and a
	// minimum taken over the raw list would let that expired entry stand in for
	// a live reset the body goes on to report.
	const futureResets = excluded
		.map((e) => e.resetAt)
		.filter((resetAt) => Number.isFinite(resetAt) && resetAt > now);
	const soonestReset =
		futureResets.length > 0 ? Math.min(...futureResets) : null;
	const resetIso =
		soonestReset !== null ? new Date(soonestReset).toISOString() : null;
	const names = excluded.map((e) => e.account.name).join(", ");

	// A family-capable sibling on a transient cooldown drives the message (and
	// the pool-status header) when its recovery is a finite future time —
	// otherwise fall through to the family-window / default behavior.
	const siblingCooldownMs =
		transientSibling &&
		Number.isFinite(transientSibling.availableAt) &&
		transientSibling.availableAt > now
			? transientSibling.availableAt
			: null;

	const ceilingRecoveries = ceilingHeld
		.map((held) => held.recoveryAtMs)
		.filter(
			(at): at is number => at !== null && Number.isFinite(at) && at > now,
		);
	const soonestCeilingRecovery =
		ceilingRecoveries.length > 0 ? Math.min(...ceilingRecoveries) : null;

	// `Retry-After` is the EARLIEST deadline across every source, clamped. Order
	// matters: clamping the sibling's deadline when an excluded account resets
	// sooner advertises a retry ahead of a time this very body names, which is
	// the thing ceiling the conversion was meant to stop.
	const deadlines = [
		soonestReset,
		siblingCooldownMs,
		soonestCeilingRecovery,
	].filter((at): at is number => at !== null);
	const earliestDeadlineMs =
		deadlines.length > 0 ? Math.min(...deadlines) : null;
	const earliestKnownResetIso =
		earliestDeadlineMs !== null
			? new Date(earliestDeadlineMs).toISOString()
			: null;
	const retryAfterSeconds =
		earliestDeadlineMs !== null
			? clampRetryAfterSeconds(ceilRetryAfterSeconds(earliestDeadlineMs, now))
			: DEFAULT_RECHECK_RETRY_AFTER_SECONDS;

	const ceilingNote =
		ceilingHeld.length > 0
			? ` Account(s) held at the usage ceiling their owner set: ` +
				`${ceilingHeld.map((held) => held.name).join(", ")}` +
				(soonestCeilingRecovery !== null
					? ` (earliest recovery at ${new Date(soonestCeilingRecovery).toISOString()}).`
					: ".")
			: "";
	let message: string;
	let poolStatus: string;
	if (siblingCooldownMs !== null && transientSibling) {
		poolStatus = "family-weekly-sibling-cooldown";
		message =
			`The only account(s) with weekly "${family}" quota are temporarily ` +
			`rate-limited (e.g. "${transientSibling.name}"). Re-check in ` +
			`${retryAfterSeconds}s; availability is not guaranteed. Account(s) ` +
			`with this family's weekly quota exhausted: ${names}` +
			`${resetIso ? ` (reset at ${resetIso})` : ""}.${ceilingNote}`;
	} else if (ceilingHeld.length > 0) {
		poolStatus = "family-weekly-exhausted";
		message =
			`Account(s) with weekly "${family}" quota exhausted: ${names}` +
			`${resetIso ? ` (soonest reset at ${resetIso})` : ""}.${ceilingNote} ` +
			`Other model families on the exhausted accounts are unaffected.`;
	} else {
		poolStatus = "family-weekly-exhausted";
		message =
			`All available accounts have exhausted their weekly "${family}" quota ` +
			`(account(s): ${names})${resetIso ? `; soonest reset at ${resetIso}` : ""}. ` +
			`Other model families on these accounts are unaffected.`;
	}

	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "rate_limit_error",
				message,
				request_model: requestModel,
				family,
				// The earliest cooldown/reset known to this refusal, unclamped —
				// `Retry-After` above is bounded re-check advice, and a weekly
				// window resets days after the client is told to look again.
				earliest_known_reset_at: earliestKnownResetIso,
				excluded_accounts: excluded.map((e) => ({
					name: e.account.name,
					resets_at: Number.isFinite(e.resetAt)
						? new Date(e.resetAt).toISOString()
						: null,
				})),
			},
		}),
		{
			status: 429,
			headers: {
				"Content-Type": "application/json",
				"Retry-After": String(retryAfterSeconds),
				"x-clankermux-pool-status": poolStatus,
			},
		},
	);
}

/**
 * A family-capable Anthropic account that is momentarily out of the candidate
 * pool ONLY because of a transient cooldown (a per-account 429 `rate_limited_until`
 * or a provider-wide 529 overload) — NOT because its own weekly quota for the
 * requested family is spent. When the family-weekly terminal is about to fire,
 * such a sibling means the real wait is its short cooldown, not the requested
 * family's multi-day reset.
 */
export interface TransientlyCooledFamilySibling {
	account: Account;
	/** The requested model family this sibling still has weekly quota for. */
	family: ModelFamily;
	/**
	 * Epoch ms at which the sibling becomes serveable again — the MAX of its two
	 * cooldown deadlines, since it is available only once BOTH have cleared.
	 */
	availableAt: number;
}

/**
 * Pure decision: is `account` a family-capable Anthropic sibling worth holding
 * for rather than returning a misleading family-weekly-exhausted 429?
 *
 * Returns the sibling (with its `availableAt`) when ALL hold:
 *  - it is a non-paused Anthropic account,
 *  - it is currently unavailable due to a transient cooldown (`rateLimitedUntil`
 *    and/or `providerOverloadUntil` in the future), and
 *  - it still HAS weekly quota for `family` (the family is NOT in its exhausted
 *    set — positive evidence of exhaustion is required to reject it).
 * Otherwise returns null. A sibling held at its usage ceiling
 * (`heldAtUsageCeiling`) is never one: its cooldown lifting would not let it
 * serve.
 *
 * Fails toward holding: missing/stale usage data yields an empty exhausted set,
 * so the sibling is treated as capable — a brief bounded hold then re-checks on
 * retry, which is safer than surfacing a 5-day error for a 60-second blip. The
 * caller supplies `now` and both cooldown deadlines to keep this pure (no clock,
 * no provider-overload-module import). `getExhaustedFamilies` normalizes any
 * shape and yields [] for non-Anthropic data, so the cast below is safe.
 */
export function resolveTransientlyCooledFamilySibling(
	account: Account,
	family: ModelFamily,
	usageData: AnyUsageData | null,
	rateLimitedUntil: number | null | undefined,
	providerOverloadUntil: number | null,
	now: number,
	heldAtUsageCeiling = false,
): TransientlyCooledFamilySibling | null {
	if (account.provider !== "anthropic" || heldAtUsageCeiling) return null;
	// An admin-gated restriction is not evidence of transient recovery.
	if (account.paused || account.rate_limited_reason === "org_permission_denied")
		return null;

	const rl =
		rateLimitedUntil != null && rateLimitedUntil > now ? rateLimitedUntil : 0;
	const ov =
		providerOverloadUntil != null && providerOverloadUntil > now
			? providerOverloadUntil
			: 0;
	const availableAt = Math.max(rl, ov);
	// Not on a transient cooldown — this account isn't the reason the pool emptied,
	// so there is nothing to hold for here.
	if (availableAt <= now) return null;

	const data = (usageData ?? undefined) as AnthropicUsageData | undefined;
	const familyExhausted = getExhaustedFamilies(data, now).some(
		(e) => e.family === family,
	);
	// The family's own weekly quota IS spent on this account — waiting for the
	// cooldown would just surface the family wall again; it is not a capable sibling.
	if (familyExhausted) return null;

	return { account, family, availableAt };
}
