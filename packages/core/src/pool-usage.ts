// RELATIVE imports, never the "@clankermux/core" barrel. This module now lives
// inside core, and a module importing its own package entry is a cycle: the
// barrel would have to finish evaluating to satisfy an import that the barrel
// itself is in the middle of pulling in. Every non-test module in this package
// imports its siblings by path for that reason.

// `AccountResponse` is named outright here, which is the first time core does
// so. `api-key-runway.ts` deliberately avoids it, shaping `RunwayAccountSource`
// so the response type structurally satisfies it instead. That convention is
// right for a module that merely needs a few fields; this one is ABOUT the
// account response — it reads usage payloads, predictions, pause state and
// rate-limit columns — and a parallel structural mirror of it would be exactly
// the duplicated definition this move exists to remove. Direction is legal:
// core already depends on types, and types must never depend on core.
import type {
	AccountResponse,
	AnthropicUsageData,
	UsageBurnAnchor,
	UsagePrediction,
} from "@clankermux/types";
import {
	estimateWindowExhaustion,
	isLearningEstimate,
	isUnstartedWindow,
} from "./capacity-runway";
import {
	usageObservedAtMs,
	usageWindowObservedAtMs,
	weeklyLifetimeConfidence,
	windowBurnAnchor,
} from "./lifetime-confidence";
import type { ModelFamily } from "./model-mappings";
import { compareServableClasses, servableClassFor } from "./pool-classes";
import { classifyScopedFamilyEvidence } from "./scoped-family-evidence";
import type { ScopedFamilyLimit } from "./scoped-limits";
import { computeWindowStartMs } from "./throttle-utils";
import { normalizeAnthropicUsage } from "./usage-normalizer";
import {
	DAILY_ELIGIBLE_PROVIDERS,
	type ExtractedValue,
	extractDaily,
	extractFiveHour,
	extractSevenDay,
	FIVE_HOUR_ELIGIBLE_PROVIDERS,
	fiveHourKnownAbsent,
	isAnthropicStyleShape,
	SEVEN_DAY_ELIGIBLE_PROVIDERS,
} from "./usage-window-extract";

/**
 * `daily` is a third ACCOUNT-WIDE window, not a coarser `five_hour`. A provider
 * runs one or the other as its short window — Devin's is a calendar day — and
 * the distinction is load-bearing: `computeWindowStartMs` reads the window name
 * to get its length, so treating a 24-hour window as a 5-hour one would place
 * its start 19 hours late.
 */
export type PoolWindow = "five_hour" | "seven_day" | "daily";

export type ExcludedReason =
	| "paused"
	| "rate_limited"
	| "token_expired"
	| "usage_rate_limited"
	| "five_hour_exhausted"
	| "seven_day_exhausted"
	| "daily_exhausted"
	/** Held at the account's 5h usage ceiling; `resetMs` is the window's reset. */
	| "five_hour_ceiling"
	/** Held at the account's weekly usage ceiling. */
	| "seven_day_ceiling"
	/** Ceilinged with no usable reading, so held until one arrives. */
	| "ceiling_usage_unknown"
	| "no_usage_data";

export interface PoolUsageContribution {
	/** Stable join key. Names are user-set and need not be unique. */
	accountId: string;
	name: string;
	pct: number;
	resetMs: number | null;
}

export interface PoolUsageProjection
	extends Omit<PoolUsageContribution, "resetMs"> {
	resetMs: number;
	exhaustsAtMs: number;
	timeToExhaustMs: number;
	remainingMs: number;
}

export interface PoolUsageExclusion {
	/**
	 * Stable join key. Present so a consumer can match an exclusion to an
	 * account without going through `name`, which is user-set and need not be
	 * unique — two identically-named accounts in different servable classes
	 * otherwise put a row in the wrong class's breakdown.
	 */
	accountId: string;
	name: string;
	reason: ExcludedReason;
	resetMs: number | null;
}

export interface PoolUsageFallback {
	/**
	 * Stable join key, for the same reason the exclusion rows carry one: a
	 * consumer deduping these across both windows has to key on the account, not
	 * on `name`, which is user-set and need not be unique.
	 */
	accountId: string;
	name: string;
	provider: string;
}

/** One account's row in a class's distribution strip. */
export interface PoolAccountBar {
	accountId: string;
	name: string;
	provider: string;
	/**
	 * Utilization, or null when there is no reading. Measured to the account's
	 * usage ceiling on this window when it has one ({@link ceilingPct}).
	 *
	 * Null is NOT zero and must never be drawn as an empty bar: "nobody has
	 * polled this account" and "this account is untouched" are opposite facts,
	 * and the second one is the reassuring one.
	 */
	pct: number | null;
	/**
	 * The account's usage ceiling on this window. Every percentage this module
	 * reports for the account is then the share of the window up to the
	 * ceiling, e.g. 30% under a 60% ceiling reads 50%, and the account is spent
	 * at it. Omitted without a ceiling.
	 */
	ceilingPct?: number;
	state: "reporting" | "exhausted" | "unknown";
	reason: ExcludedReason | null;
	resetMs: number | null;
	/**
	 * True for a reporting bar at 0% whose window the provider has not started:
	 * its `resetMs` is the sliding placeholder the provider re-stamps on every
	 * poll, and is NEVER a deadline. Omitted otherwise.
	 */
	unstarted?: boolean;
	/**
	 * What this account's window reads, independent of whether the account can be
	 * routed to right now.
	 *
	 * `pct` above is availability-coupled on purpose — an account that is paused,
	 * cooling down or spent draws no bar, and the `resetMs` beside it is the
	 * EXCLUSION's instant, which for a cooldown belongs to a different clock
	 * entirely. Both are therefore the wrong inputs for measuring how fast a class
	 * burned its window: an account at 100% burned more of it than anyone, and
	 * dropping it flatters the average exactly when the pool is in trouble.
	 *
	 * Null when there is no reading, which is never a zero. Optional so that bars
	 * assembled outside {@link computePoolUsage} — the per-family strips — need
	 * not invent one; {@link poolBurnRatio} is the only consumer, and it treats an
	 * absent reading as unmeasurable rather than as room.
	 */
	windowReading?: {
		pct: number;
		resetMs: number | null;
		unstarted: boolean;
	} | null;
}

/**
 * One pool of accounts that can actually cover for each other.
 *
 * See lib/pool-classes: a Claude request cannot be served by a Codex account, so
 * a figure averaged across both describes no decision anyone makes.
 */
export interface ServableClassPool {
	classId: string;
	label: string;
	/** Ascending by utilization, unknowns last. */
	accounts: PoolAccountBar[];
	/**
	 * The account with the most headroom, and the real constraint on this class.
	 *
	 * Routing picks ONE account, so what matters is whether any account still has
	 * room — not the mean, which mixes a spent account with a fresh one and
	 * describes neither. Measured over 45 days of production data this is also
	 * far the steadier statistic: it climbed 0% to 25% monotonically across a
	 * week while the runway it sits beside swung by a day between polls.
	 */
	leastUsed: PoolUsageContribution | null;
	/** The most-spent account, for the distribution's other end. */
	worst: PoolUsageContribution | null;
	reportingCount: number;
	/** Reporting + exhausted: accounts that could serve if they had room. */
	capacityCount: number;
	/** Capacity + unknown: every account eligible for this window. */
	eligibleTotal: number;
	/**
	 * One account or fewer can serve this class, so a single failure stops it.
	 *
	 * This is the condition behind every hard stop in the production sample that
	 * motivated the redesign, and no pooled average can express it: the pool read
	 * comfortable throughout because five healthy accounts of another class were
	 * averaged in.
	 */
	singlePointOfFailure: boolean;
	/**
	 * Reporting bars in this class whose window has not started (see
	 * {@link PoolAccountBar.unstarted}). Never counted into `earliestResetMs`,
	 * which is why a class can have a reset-bearing account and still state no
	 * earliest reset.
	 */
	unstartedCount: number;
	earliestResetMs: number | null;
	earliestResetAccountName: string | null;
	/**
	 * The same account as {@link earliestResetAccountName}, by id.
	 *
	 * Carried alongside the name as the JOIN KEY. Account names are user-set and
	 * not unique, so a consumer resolving this row against an account list has to
	 * match on the id — the same reason {@link scopeResultToClass} keys on ids
	 * throughout. The name stays for the dashboard, which renders it directly.
	 */
	earliestResetAccountId: string | null;
}

/**
 * Percent at/above which a per-model-family weekly window is surfaced as
 * "elevated" in the pool view (worth a callout even when account-wide capacity
 * is healthy). Inline named constant — NO env var / feature gate.
 */
export const FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT = 80;

export type OutlookTone = "neutral" | "success" | "warning" | "destructive";

export interface Outlook {
	label: string;
	tone: OutlookTone;
}

/**
 * How many accounts are projected to run out before this window resets, over
 * how many could.
 *
 * The two pages disagreed here too: the Overview badge counted
 * `atRisk + exhausted`, the Usage alert counted `atRisk` alone. Same window,
 * same instant, two different numerators for "will run out". Exhausted accounts
 * belong in it — an account already at 100% has run out, and excluding it makes
 * the count shrink at the moment the pool got worse.
 *
 * Only quota exhaustion OF THIS WINDOW counts, which is why the window has to be
 * passed. `exhausted` is a mixed list: it also holds paused accounts, accounts
 * in a cooldown, accounts whose token expired and accounts a usage-429 hid. Not
 * one of those is "projected to run out before reset" — a paused account is a
 * choice someone made, and the badge claimed it as a forecast.
 *
 * `spent` is reported ALONGSIDE the total rather than folded silently into it,
 * because callers render the count in a sentence and the two halves need
 * different verbs. An account at 100% is not "projected" to reach it; it is
 * there. With `spent > 0` a caller that says only "projected" describes
 * measured, already-lost capacity as a forecast — which also understates it,
 * since a forecast invites the reader to think it might not happen.
 */
export function willRunOutCount(
	result: PoolUsageResult,
	window: PoolWindow,
): {
	willRunOut: number;
	capacity: number;
	/** Of `willRunOut`, how many are ALREADY at 100% rather than projected. */
	spent: number;
	/**
	 * Contributing accounts EXCLUDED from `willRunOut` because their burn is not
	 * measured yet. A learning estimate is not a projection, so counting one
	 * either way would be an invention; a caller that renders `willRunOut`
	 * without this number understates what it does not know.
	 */
	learning: number;
} {
	// An account held at its usage ceiling has spent what it may of the window.
	const spentOnThisWindow = result.exhausted.filter(
		(e) =>
			e.reason === `${window}_exhausted` || e.reason === `${window}_ceiling`,
	).length;
	return {
		willRunOut: result.atRisk.length + spentOnThisWindow,
		capacity: result.contributing.length + spentOnThisWindow,
		spent: spentOnThisWindow,
		learning: result.learning.length,
	};
}

/**
 * The verdict for ONE servable class, tinting the figure that class shows.
 *
 * Keyed on the least-used account, because that is the number on the card. A
 * verdict computed from the whole pool's average would tint a figure it does not
 * describe — and on a per-class card it would paint every class the same colour
 * regardless of which one is actually in trouble.
 */
export function poolClassOutlook(pool: ServableClassPool): Outlook {
	if (pool.leastUsed == null) {
		return { label: "No reading", tone: "neutral" };
	}
	const pct = pool.leastUsed.pct;
	if (pct >= 100) return { label: "Exhausted", tone: "destructive" };
	if (pct >= 80) return { label: "High usage", tone: "destructive" };
	if (pct >= 60) return { label: "Watch", tone: "warning" };
	// An account nobody has a reading for is not evidence of health, and it is
	// omitted from every figure above. Same rule as the pool-wide outlook.
	if (pool.eligibleTotal > pool.capacityCount) {
		return { label: "Watch", tone: "warning" };
	}
	// "On pace" claims a projection exists, so it may only be said when every
	// reporting account actually has a reset to project against. Without one
	// there is nothing to be on pace FOR, and the honest word is the weaker
	// "Low usage" — same distinction the pool-wide outlook draws.
	const everyReportingAccountCanBeProjected = pool.accounts.every(
		(account) => account.state !== "reporting" || account.resetMs != null,
	);
	return everyReportingAccountCanBeProjected
		? { label: "On pace", tone: "success" }
		: { label: "Low usage", tone: "success" };
}

/**
 * Narrow a whole-pool result to one servable class.
 *
 * The per-class cards render the shared breakdown and the family badge, both of
 * which take a `PoolUsageResult`. Handing them the pool-wide one made every card
 * show every account — a Codex card claiming a Claude model family was
 * exhausted, and a one-account card whose popover listed six.
 *
 * Membership is by account id throughout — the exclusion lists and the family
 * rows both carry `accountId` for exactly this reason. Matching on name would
 * misfile a row whenever two accounts in different classes share a name, and
 * names are user-set.
 */
export function scopeResultToClass(
	result: PoolUsageResult,
	pool: ServableClassPool,
): PoolUsageResult {
	const ids = new Set(pool.accounts.map((a) => a.accountId));
	const contributing = result.contributing.filter((c) => ids.has(c.accountId));
	const exhausted = result.exhausted.filter((e) => ids.has(e.accountId));
	const excluded = result.excluded.filter((e) => ids.has(e.accountId));
	const familyWeekly = result.familyWeekly
		.map((family) => ({
			...family,
			accounts: family.accounts.filter((a) => ids.has(a.accountId)),
		}))
		// A family none of this class's accounts reports is not this class's
		// concern. Dropping it is what stops a GPT card announcing a Fable limit.
		.filter((family) => family.accounts.length > 0);

	return {
		...result,
		contributing,
		exhausted,
		excluded,
		fallback: [],
		notApplicable: result.notApplicable.filter((id) => ids.has(id)),
		atRisk: result.atRisk.filter((a) => ids.has(a.accountId)),
		learning: result.learning.filter((l) => ids.has(l.accountId)),
		familyWeekly,
		earliestResetMs: pool.earliestResetMs,
		earliestResetAccountName: pool.earliestResetAccountName,
		classes: [pool],
		bindingClass: pool,
	};
}

/**
 * A contributing account whose projection for this window is WITHHELD: the
 * estimate exists but rests on too little evidence to state a run-out (see
 * `isLearningEstimate`).
 *
 * Surfaced rather than dropped silently. Excluding these accounts from
 * `atRisk` is right — a learning estimate is not a projection — but a count
 * that shrinks with no explanation reads as the pool improving.
 */
export interface PoolUsageLearning {
	accountId: string;
	name: string;
	pct: number;
	resetMs: number;
	/** `unstarted` when the provider has not started the window at all. */
	state: "learning" | "unstarted";
}

/** One account's contribution to a per-family weekly bucket. */
export interface FamilyWeeklyAccountUsage {
	/** Stable join key, for the same reason the exclusion rows carry one. */
	accountId: string;
	name: string;
	pct: number;
	resetMs: number;
	/**
	 * Projected instant this account reaches 100% of THIS family's weekly cap,
	 * or null when it is not projected to get there before `resetMs` (and null
	 * at/above 100%, which is spent rather than projected — those are counted by
	 * `exhaustedCount`).
	 *
	 * ALWAYS the lifetime-average estimate, never the server regression: the only
	 * predictions we receive are `prediction.fiveHour` / `prediction.sevenDay`,
	 * both fitted to the ACCOUNT-WIDE utilization series. A family-scoped cap has
	 * a different numerator, so that slope is in %/hour of the wrong quantity —
	 * feeding it in here would emit a `lowConfidence: false` projection built on
	 * a mismatched denominator. Passing `prediction: null` makes
	 * `estimateWindowExhaustion` take its lifetime-average branch.
	 *
	 * It takes the LOW-confidence, now-anchored form of that branch, because
	 * {@link weeklyLifetimeConfidence} grants `"full"` to the account-wide weekly
	 * window only — the scoped family windows were never measured against a
	 * regression and reset on their own schedules. That policy is asked rather
	 * than assumed, so if the measurement is ever extended to family windows this
	 * projection follows it without another edit here. Low confidence is why the
	 * popover renders it muted and never red.
	 */
	exhaustsAtMs: number | null;
}

/**
 * Aggregated per-model-family weekly usage across the pool. A family limit is
 * independent, actionable info even when the account-wide weekly window reads
 * healthy, so this is computed separately from the pool average. Accounts whose
 * own account-wide window is spent are excluded — see
 * {@link computeFamilyWeeklyUsage}. Exactly one row per account per family.
 */
export interface FamilyWeeklyUsage {
	family: ModelFamily;
	/** Anthropic display name for the family, e.g. "Fable". */
	label: string;
	/**
	 * Max pct across contributing accounts for this family. This is ONE
	 * account's number, not a pool aggregate — pair it with `exhaustedCount` /
	 * `elevatedCount` over `accounts.length` before stating anything pool-wide.
	 */
	worstPct: number;
	/** The account driving worstPct. */
	worstAccountName: string;
	/** Soonest reset across this family's accounts. */
	earliestResetMs: number;
	/** worstPct >= FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT. */
	elevated: boolean;
	/** Accounts of `accounts` at/above 100% — i.e. actually out of this family. */
	exhaustedCount: number;
	/** Accounts of `accounts` at/above FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT. */
	elevatedCount: number;
	/**
	 * Accounts of `accounts` with a non-null `exhaustsAtMs`. Disjoint from
	 * `exhaustedCount` by construction — an account is either already out of
	 * this family or projected to run out of it, never both.
	 */
	atRiskCount: number;
	/**
	 * Accounts of `accounts` whose projection is WITHHELD for lack of evidence —
	 * inside the first hour of the window, or sitting at 0%. Disjoint from
	 * `atRiskCount`: they are excluded from it, and this is what stops that
	 * exclusion reading as "nothing is at risk".
	 */
	learningCount: number;
	/**
	 * Soonest `exhaustsAtMs` across `accounts`; null when none is at risk. Low
	 * confidence for the reason documented on
	 * {@link FamilyWeeklyAccountUsage.exhaustsAtMs}.
	 */
	soonestExhaustsAtMs: number | null;
	/** Per-account rows, sorted desc by pct. */
	accounts: FamilyWeeklyAccountUsage[];
}

/**
 * One window's read of the pool.
 *
 * There is deliberately NO pool-wide average here, and the omission is the
 * point. A Claude request cannot be served by a Codex account, so a figure
 * averaged across both describes no decision anyone makes — and even inside one
 * servable class, routing picks ONE account, so a mean of a spent account and a
 * fresh one describes neither. {@link classes} is the answer to both: per
 * class, and headlined by the account with the most room. What the average used
 * to be read for lives on {@link ServableClassPool.leastUsed} and
 * {@link ServableClassPool.worst}.
 *
 * `contributing` / `exhausted` / `excluded` are the flat VIEWS over the same
 * verdicts `classes` groups — see {@link projectAccountBars}. They are a
 * projection of `classes.flatMap(c => c.accounts)`, not a parallel computation,
 * so the two cannot disagree about an account.
 */
export interface PoolUsageResult {
	contributing: PoolUsageContribution[];
	exhausted: PoolUsageExclusion[];
	excluded: PoolUsageExclusion[];
	fallback: PoolUsageFallback[];
	/**
	 * Ids of accounts whose payload states they have NO such window (a verified
	 * Ultra or a Codex account on `five_hour`; see `fiveHourKnownAbsent`). In no
	 * bar and not in `fallback`: the provider runs this window, this account
	 * does not, and that is neither unmetered nor unreadable.
	 */
	notApplicable: string[];
	earliestResetMs: number | null;
	earliestResetAccountName: string | null;
	atRisk: PoolUsageProjection[];
	/**
	 * Contributing accounts whose projection is withheld for lack of evidence.
	 * Never in `atRisk` — a learning estimate is not a projection — and surfaced
	 * here so the count is disclosed rather than silently dropped.
	 */
	learning: PoolUsageLearning[];
	familyWeekly: FamilyWeeklyUsage[];
	/** One pool per group of accounts that can cover for each other. */
	classes: ServableClassPool[];
	/** The tightest class — the one that will stop you first. */
	bindingClass: ServableClassPool | null;
}

function eligibleProvidersFor(window: PoolWindow): ReadonlySet<string> {
	if (window === "five_hour") return FIVE_HOUR_ELIGIBLE_PROVIDERS;
	if (window === "daily") return DAILY_ELIGIBLE_PROVIDERS;
	return SEVEN_DAY_ELIGIBLE_PROVIDERS;
}

/** The reading for `window`, or null when the payload carries no such window. */
function extractWindow(
	usageData: NonNullable<AccountResponse["usageData"]>,
	window: PoolWindow,
): ExtractedValue | null {
	if (window === "five_hour") return extractFiveHour(usageData);
	if (window === "daily") return extractDaily(usageData);
	return extractSevenDay(usageData);
}

/** The account's usage ceiling on `window`, or null. `daily` has none. */
function windowCeilingPct(
	account: AccountResponse,
	window: PoolWindow,
): number | null {
	if (window === "five_hour") return account.usageCeilings?.fiveHourPct ?? null;
	if (window === "seven_day") return account.usageCeilings?.weeklyPct ?? null;
	return null;
}

/**
 * `pct` as the share of the window up to `ceilingPct`, so a ceilinged account
 * is spent at 100 like any other: 30% under a 60% ceiling reads 50%.
 */
function measuredToCeiling(pct: number, ceilingPct: number | null): number {
	if (ceilingPct === null || ceilingPct <= 0 || ceilingPct >= 100) return pct;
	return Math.min(100, (pct / ceilingPct) * 100);
}

/**
 * An extraction as {@link PoolAccountBar.windowReading}, or null when it carries
 * no percentage. One helper so every bar decides `unstarted` the same way — a
 * reporting bar and an excluded one that disagreed about the same window would
 * make the pooled burn depend on whether the account happened to be routable.
 */
function windowReadingOf(
	extracted: ExtractedValue | null,
	account: AccountResponse,
	window: PoolWindow,
): PoolAccountBar["windowReading"] {
	if (extracted?.pct == null) return null;
	return {
		pct: measuredToCeiling(extracted.pct, windowCeilingPct(account, window)),
		resetMs: extracted.resetMs,
		unstarted: isUnstartedWindow({
			utilizationPct: extracted.pct,
			windowStartMs:
				extracted.resetMs == null
					? null
					: computeWindowStartMs(extracted.resetMs, window),
			observedAtMs: usageWindowObservedAtMs(account, window),
			windowKind: window,
		}),
	};
}

function classifyExclusion(
	account: AccountResponse,
	now: number,
): { reason: ExcludedReason; resetMs: number | null } | null {
	if (account.paused === true) return { reason: "paused", resetMs: null };
	if (account.rateLimitedUntil != null && account.rateLimitedUntil > now) {
		return { reason: "rate_limited", resetMs: account.rateLimitedUntil };
	}
	if (account.hasRefreshToken === true && account.tokenExpiresAt) {
		const expiresMs = Date.parse(account.tokenExpiresAt);
		if (Number.isFinite(expiresMs) && expiresMs < now) {
			return { reason: "token_expired", resetMs: null };
		}
	}
	if (
		account.usageRateLimitedUntil != null &&
		account.usageRateLimitedUntil > now &&
		!account.usageData
	) {
		return {
			reason: "usage_rate_limited",
			resetMs: account.usageRateLimitedUntil,
		};
	}
	return null;
}

/**
 * Whether an account is spent, and on which window.
 *
 * WHICH accounts this excludes does not depend on `window` — an account spent on
 * ANY of its windows cannot serve a request right now, and that is the semantics
 * every surface wants. The window decides only which reason is REPORTED when the
 * account is spent on more than one: the window being computed is tested first,
 * so an account out of both reads "weekly spent" on the weekly surfaces and
 * "waiting on 5h" on the 5-hour ones. Reporting the 5-hour reason on a weekly
 * panel told the reader to wait for a lift that would not restore weekly
 * capacity.
 *
 * No provider reports both a 5-hour and a daily window, so their relative order
 * in the fallback chain never decides anything; it is fixed only so the result
 * does not depend on which one was written first.
 */
function classifyQuotaExhaustion(
	account: AccountResponse,
	window: PoolWindow,
): { reason: ExcludedReason; resetMs: number | null } | null {
	const heldFiveHour = heldAtCeiling(account, "five_hour");
	const heldSevenDay = heldAtCeiling(account, "seven_day");
	// Without a payload only the server's holds speak, in the same window order.
	if (!account.usageData) {
		const held =
			window === "five_hour"
				? [heldFiveHour, heldSevenDay]
				: [heldSevenDay, heldFiveHour];
		return (
			held.find((candidate) => candidate !== null) ??
			heldWithoutReading(account)
		);
	}

	const spent = (
		reading: ExtractedValue | null,
		reason: ExcludedReason,
	): { reason: ExcludedReason; resetMs: number | null } | null =>
		reading?.pct != null && reading.pct >= 100
			? { reason, resetMs: reading.resetMs }
			: null;

	const spentFiveHour = spent(
		extractFiveHour(account.usageData),
		"five_hour_exhausted",
	);
	const spentSevenDay = spent(
		extractSevenDay(account.usageData),
		"seven_day_exhausted",
	);
	const spentDaily = spent(extractDaily(account.usageData), "daily_exhausted");

	// The window being computed first, then the rest in a fixed order. A real
	// spend outranks a ceiling on the same window: it is the provider's state.
	const order =
		window === "seven_day"
			? [spentSevenDay, heldSevenDay, spentFiveHour, heldFiveHour, spentDaily]
			: window === "daily"
				? [spentDaily, spentSevenDay, heldSevenDay, spentFiveHour, heldFiveHour]
				: [
						spentFiveHour,
						heldFiveHour,
						spentSevenDay,
						heldSevenDay,
						spentDaily,
					];
	return (
		order.find((candidate) => candidate !== null) ?? heldWithoutReading(account)
	);
}

/**
 * Whether the account is held at its usage ceiling on `window`: the reading
 * shown for it is at or over the ceiling, or the server reports an
 * account-wide hold there (its routing view can be newer than `usageData`).
 */
function heldAtCeiling(
	account: AccountResponse,
	window: "five_hour" | "seven_day",
): { reason: ExcludedReason; resetMs: number | null } | null {
	const reason: ExcludedReason =
		window === "five_hour" ? "five_hour_ceiling" : "seven_day_ceiling";
	const hold = account.usageCeilingHolds?.find(
		(h) =>
			h.reason === "at_ceiling" &&
			(window === "five_hour"
				? h.axis === "five_hour"
				: h.axis === "weekly" || h.axis === "weekly_oauth_apps"),
	);
	if (hold) return { reason, resetMs: hold.resetAt };
	const ceiling = windowCeilingPct(account, window);
	if (ceiling === null || !account.usageData) return null;
	const reading =
		window === "five_hour"
			? extractFiveHour(account.usageData)
			: extractSevenDay(account.usageData);
	return reading?.pct != null && reading.pct >= ceiling
		? { reason, resetMs: reading.resetMs }
		: null;
}

/** An account-wide `usage_unknown` hold: ceilinged, and nothing to read. */
function heldWithoutReading(
	account: AccountResponse,
): { reason: ExcludedReason; resetMs: number | null } | null {
	const held = account.usageCeilingHolds?.some(
		(h) => h.reason === "usage_unknown" && h.axis !== "weekly_scoped",
	);
	return held ? { reason: "ceiling_usage_unknown", resetMs: null } : null;
}

/**
 * Aggregate per-model-family weekly usage across the pool. A family's weekly
 * quota is independent of the account-wide 5h/7d windows, so a family can be
 * spent while the pool headline reads healthy — that is the case this exists to
 * surface.
 *
 * Accounts are excluded on the same terms the pool tile itself uses: structural
 * unavailability via {@link classifyExclusion} (paused / rate-limited /
 * token-expired / usage-429-with-no-data) AND account-wide quota exhaustion via
 * {@link classifyQuotaExhaustion}. The quota filter is deliberate: an account
 * whose own 5h/7d window is spent cannot serve ANY family, so folding its
 * per-family number in here inflated `worstPct` with an account the tile had
 * already moved to its "Exhausted" section — the badge then cited an account
 * the same card listed as unavailable. Those accounts are not hidden, they are
 * reported where they belong (`exhausted`), so do not "restore" them here.
 *
 * Only Anthropic-style payloads carry scoped windows.
 *
 * The per-family scoped windows come from {@link normalizeAnthropicUsage}, which
 * already filters to finite percent, resolvable family, and finite FUTURE reset
 * (stale/rolled-over windows are dropped) — so no staleness re-filtering here.
 */
/**
 * When one account reaches 100% of one family-scoped weekly cap, or null when
 * it is not projected to before `resetMs`.
 *
 * Runs the same shared estimator as the account-wide at-risk list so the two
 * agree on what "at risk" means, with two deliberate differences:
 *
 *  - `prediction` is null. See {@link FamilyWeeklyAccountUsage.exhaustsAtMs}:
 *    the server only fits the account-wide series, so its slope does not apply
 *    to a scoped cap.
 *  - Accounts at/above 100% are rejected. The estimator answers
 *    `already-exhausted` with `exhaustsAtMs: now` for those, which is correct
 *    but would make them count twice — once in `exhaustedCount` and again in
 *    `atRiskCount`. The account-wide path never sees this because
 *    `classifyQuotaExhaustion` removes spent accounts before its projection
 *    loop; the family path keeps them, because a family-exhausted account is
 *    still a live member of the pool for every other family.
 */
/**
 * The window kind for a per-model-family weekly cap. Used for BOTH the duration
 * lookup and the lifetime-confidence policy, so the two can never be asked about
 * different windows.
 */
const SCOPED_WEEKLY_WINDOW = "seven_day_scoped";

/** Earlier of two projected instants, treating null as "not projected". */
function soonerOf(a: number | null, b: number | null): number | null {
	if (a === null) return b;
	if (b === null) return a;
	return Math.min(a, b);
}

/**
 * A family window's projected run-out, or null when there is none TO STATE.
 *
 * Null covers three different situations the caller distinguishes by the flag
 * beside it: already spent, projected to survive its reset, and — via
 * `learning` — a burn nobody has measured yet.
 */
function projectFamilyExhaustion(
	pct: number,
	resetMs: number,
	observedAtMs: number | null,
	now: number,
	targetPct: number | null,
): { exhaustsAtMs: number | null; learning: boolean } {
	if (pct >= (targetPct ?? 100)) return { exhaustsAtMs: null, learning: false };
	const estimate = estimateWindowExhaustion(
		{
			utilizationPct: pct,
			targetPct,
			resetsAtMs: resetMs,
			windowStartMs: computeWindowStartMs(resetMs, SCOPED_WEEKLY_WINDOW),
			prediction: null,
			// Asked, not assumed: today this returns undefined (= "low") for the
			// scoped kind, which is the same as omitting the field, but going
			// through the policy keeps this projection tied to the one definition
			// the progress bar, the pool at-risk list and the forecast line share.
			lifetimeConfidence: weeklyLifetimeConfidence(SCOPED_WEEKLY_WINDOW),
			// Supplied even though the low path ignores it. The estimator needs the
			// policy AND an observation instant together, and degrades to "low"
			// when either is missing — so passing only the policy would make a
			// future "full" for scoped windows silently do nothing.
			observedAtMs,
		},
		now,
	);
	// Withheld before the instant is read: an estimate built on minutes of
	// evidence, or on a window still at 0%, is not a projection.
	if (isLearningEstimate(estimate, pct)) {
		return { exhaustsAtMs: null, learning: true };
	}
	if (estimate.exhaustsAtMs === null)
		return { exhaustsAtMs: null, learning: false };
	if (estimate.exhaustsAtMs >= resetMs) {
		return { exhaustsAtMs: null, learning: false };
	}
	return { exhaustsAtMs: estimate.exhaustsAtMs, learning: false };
}

/**
 * The scoped limit that BINDS out of several the same account reports for one
 * family: highest percent, and on a tie the one that clears first.
 *
 * One account can report two scoped windows that collapse onto one family —
 * getModelFamily() maps Mythos-class display names onto "fable" — and every
 * surface that shows "this account's Fable number" has to name the same one.
 * Shared by the family aggregate here and the family forecast line
 * (usage-forecast.ts), and mirrored by the recorded history's SQL tie-break,
 * so the solid line, the dashed line and the popover cannot disagree.
 */
export function pickBindingScopedLimit(
	limits: ScopedFamilyLimit[],
): ScopedFamilyLimit | null {
	let binding: ScopedFamilyLimit | null = null;
	for (const limit of limits) {
		if (
			binding === null ||
			limit.percent > binding.percent ||
			(limit.percent === binding.percent &&
				limit.resetsAtMs < binding.resetsAtMs)
		) {
			binding = limit;
		}
	}
	return binding;
}

/** A model family the pool is currently reporting a scoped weekly window for. */
export interface LiveScopedFamily {
	family: ModelFamily;
	/** Anthropic's own scope label for the family, e.g. "Fable". */
	displayName: string;
}

/**
 * Every family the given accounts currently report a scoped weekly window for,
 * grouped by the servable class that reports it.
 *
 * The single discovery loop: {@link listLiveScopedFamilies} is derived from
 * this, so the flat list and the per-class one cannot disagree about which
 * account reports what. The class grouping is what lets a caller ask "does
 * anything in THIS account's class report Fable" — the question that separates
 * an account which has not used a family from one that could never serve it.
 *
 * Deliberately unfiltered on availability, unlike {@link computeFamilyWeeklyUsage}:
 * this decides whether a family's CHART exists, and a paused or spent account's
 * recorded history is exactly what someone opens that chart to look at. Callers
 * that need "reported by an account that can serve" filter the accounts they
 * pass in.
 */
export function listLiveScopedFamiliesByClass(
	accounts: AccountResponse[],
	now: number,
): ReadonlyMap<string, LiveScopedFamily[]> {
	accounts = accounts.filter((account) => !account.disabled);
	const byClass = new Map<string, Map<ModelFamily, string>>();
	for (const account of accounts) {
		if (!account.usageData) continue;
		if (!isAnthropicStyleShape(account.usageData)) continue;
		const scoped = normalizeAnthropicUsage(
			account.usageData as AnthropicUsageData,
			now,
		).weeklyScoped;
		if (scoped.length === 0) continue;
		const classId = servableClassFor(account.provider).classId;
		let families = byClass.get(classId);
		if (!families) {
			families = new Map<ModelFamily, string>();
			byClass.set(classId, families);
		}
		for (const limit of scoped) {
			// First display name wins: it names the model generation in force for
			// the account that reported it first.
			if (!families.has(limit.family)) {
				families.set(limit.family, limit.displayName);
			}
		}
	}
	const result = new Map<string, LiveScopedFamily[]>();
	for (const [classId, families] of byClass) {
		result.set(
			classId,
			[...families].map(([family, displayName]) => ({ family, displayName })),
		);
	}
	return result;
}

/**
 * Every family ANY account currently reports a scoped weekly window for.
 *
 * Deliberately unfiltered, unlike {@link computeFamilyWeeklyUsage}: this
 * decides whether a family's CHART exists, and a paused or spent account's
 * recorded history is exactly what someone opens that chart to look at. The
 * exclusion rules belong to the aggregate number, not to the axis.
 */
export function listLiveScopedFamilies(
	accounts: AccountResponse[],
	now: number,
): LiveScopedFamily[] {
	const byFamily = new Map<ModelFamily, string>();
	for (const families of listLiveScopedFamiliesByClass(
		accounts,
		now,
	).values()) {
		for (const live of families) {
			if (!byFamily.has(live.family)) {
				byFamily.set(live.family, live.displayName);
			}
		}
	}
	return [...byFamily].map(([family, displayName]) => ({
		family,
		displayName,
	}));
}

/** One model family's weekly cap, with the accounts that could not report it. */
export interface FamilyRow {
	family: ModelFamily;
	/** Anthropic's own scope label, e.g. "Fable". */
	displayName: string;
	/**
	 * The aggregate over accounts that can actually serve this family, or null
	 * when every account reporting the family is unavailable.
	 */
	usage: FamilyWeeklyUsage | null;
	/** Accounts contributing to `usage`. */
	reportingCount: number;
	/**
	 * Accounts that report this family's scoped window but are paused, cooling
	 * down, token-expired, hidden by a usage-429, or out of their account-wide
	 * quota.
	 *
	 * Stated rather than dropped: {@link computeFamilyWeeklyUsage} excludes them
	 * for good reason (an account that cannot serve anything must not inflate a
	 * family's worst percentage), but silently excluding them makes a family
	 * reported by ONE paused account vanish from the card entirely — the reader
	 * cannot tell "no such limit" from "nobody who has it can be reached".
	 */
	unavailableReporters: number;
	/** Visible blocked accounts, including untouched family windows. */
	unavailableAccounts: PoolAccountBar[];
	/**
	 * Accounts that could serve right now, carry a live Anthropic-style payload
	 * with a future account-wide weekly reset, and report no window for this
	 * family, or an idle one (0%, no reset), while an unpaused same-class account
	 * reports it.
	 *
	 * Anthropic states a family's window as untouched until its first use in the
	 * week — either by omitting it or by listing it at 0% with no reset — so this
	 * is the pool's untouched capacity for the family. The dashboard can display
	 * it as 0% used, while keeping it separate from measured readings.
	 *
	 * Counted in neither {@link reportingCount} nor {@link unavailableReporters}
	 * — an unopened account contributes nothing to the aggregate and is not
	 * unavailable. An entry that is present but unusable is unreadable, not
	 * unopened, and lands in none of the three.
	 */
	unopenedCount: number;
	/** Identities of servable accounts with untouched capacity for this family. */
	unopenedAccounts: Array<{
		accountId: string;
		name: string;
		provider: string;
	}>;
}

/**
 * Every model family currently reporting a weekly cap, with its aggregate.
 *
 * LIVE discovery only, unlike the Usage page's charts: this card describes the
 * pool right now, and a family that no live account reports has no current cap
 * to state. The recorded-history union belongs to the charts, whose whole
 * purpose is showing a series that outlives the reading.
 *
 * Codex's synthetic per-model weekly windows do NOT appear here. They carry
 * display names that resolve to no Claude family, so `normalizeAnthropicUsage`
 * drops them, and this card is family-resolved by construction. They stay on the
 * Accounts tab and in Account Utilization, which read them through
 * `lib/secondary-limits.ts` instead.
 */
export function listFamilyRows(
	accounts: AccountResponse[],
	now: number,
): FamilyRow[] {
	const usageByFamily = new Map(
		computeFamilyWeeklyUsage(accounts, now).map((u) => [u.family, u]),
	);

	// Row DISCOVERY stays unfiltered (a family only a paused account reports
	// still gets a row), but the class gate for "unopened" is built from UNPAUSED
	// reporters only — matching the server's scan, which drops paused accounts
	// before it discovers families. Without that match the two surfaces would
	// label different accounts unopened for the same family, and a family whose
	// only reporter is paused would brand every sibling as merely untouched.
	const reportingClasses = new Map<ModelFamily, Set<string>>();
	for (const [classId, families] of listLiveScopedFamiliesByClass(
		accounts.filter((account) => account.paused !== true),
		now,
	)) {
		for (const live of families) {
			const existing = reportingClasses.get(live.family);
			if (existing) existing.add(classId);
			else reportingClasses.set(live.family, new Set([classId]));
		}
	}

	const live = listLiveScopedFamilies(accounts, now);
	const unavailableByFamily = new Map<ModelFamily, PoolAccountBar[]>();
	const unavailableReporters = new Map<ModelFamily, number>();
	const unopenedByFamily = new Map<
		ModelFamily,
		FamilyRow["unopenedAccounts"]
	>();
	for (const account of accounts) {
		if (!account.usageData) continue;
		if (!isAnthropicStyleShape(account.usageData)) continue;
		const blocked =
			classifyExclusion(account, now) ??
			classifyQuotaExhaustion(account, "seven_day");
		const normalized = normalizeAnthropicUsage(
			account.usageData as AnthropicUsageData,
			now,
		);
		const classId = servableClassFor(account.provider).classId;
		for (const family of live) {
			const evidence = classifyScopedFamilyEvidence({
				readings: normalized.weeklyScoped,
				presentFamilies: new Set(normalized.weeklyScopedPresent),
				idleFamilies: new Set(normalized.weeklyScopedIdle),
				family: family.family,
				accountWideWeeklyResetMs: normalized.weeklyAll?.resetMs ?? null,
				classId,
				reportingClasses: reportingClasses.get(family.family) ?? new Set(),
				now,
			});
			if (blocked) {
				const binding = pickBindingScopedLimit(
					normalized.weeklyScoped.filter(
						(limit) => limit.family === family.family,
					),
				);
				if (binding === null && evidence !== "unopened") continue;
				const unavailable = unavailableByFamily.get(family.family) ?? [];
				unavailable.push({
					accountId: account.id,
					name: account.name,
					provider: account.provider,
					pct: binding?.percent ?? 0,
					state: "exhausted",
					reason: blocked.reason,
					resetMs: binding?.resetsAtMs ?? null,
				});
				unavailableByFamily.set(family.family, unavailable);
				if (binding !== null) {
					unavailableReporters.set(
						family.family,
						(unavailableReporters.get(family.family) ?? 0) + 1,
					);
				}
				continue;
			}
			if (evidence !== "unopened") continue;
			const unopened = unopenedByFamily.get(family.family) ?? [];
			unopened.push({
				accountId: account.id,
				name: account.name,
				provider: account.provider,
			});
			unopenedByFamily.set(family.family, unopened);
		}
	}

	const rows: FamilyRow[] = [];
	for (const family of live) {
		const usage = usageByFamily.get(family.family) ?? null;
		rows.push({
			family: family.family,
			displayName: family.displayName,
			usage,
			reportingCount: usage?.accounts.length ?? 0,
			unavailableReporters: unavailableReporters.get(family.family) ?? 0,
			unavailableAccounts: unavailableByFamily.get(family.family) ?? [],
			unopenedCount: unopenedByFamily.get(family.family)?.length ?? 0,
			unopenedAccounts: unopenedByFamily.get(family.family) ?? [],
		});
	}
	// Worst first, and families nobody can report last: an unstated cap is not
	// evidence of a problem, so it must not head the list.
	rows.sort((a, b) => (b.usage?.worstPct ?? -1) - (a.usage?.worstPct ?? -1));
	return rows;
}

/**
 * Union of the families seen live and the families with recorded history,
 * sorted by family.
 *
 * Both sources are needed. Live-only discovery makes a panel disappear at
 * every rollover — `normalizeWeeklyScoped` drops a limit the moment its reset
 * passes, so between the reset and the next successful poll no account reports
 * the family at all — and it takes the panel away entirely whenever the
 * accounts read fails. History-only discovery cannot show a family whose first
 * snapshot has not been written yet. The live label wins where both have one:
 * it names the model generation currently in force.
 */
export function mergeScopedFamilies(
	live: LiveScopedFamily[],
	recorded: Array<{ family: string; displayName: string }>,
): LiveScopedFamily[] {
	const merged = new Map<string, string>();
	for (const entry of recorded) merged.set(entry.family, entry.displayName);
	for (const entry of live) merged.set(entry.family, entry.displayName);
	return [...merged]
		.map(([family, displayName]) => ({
			family: family as ModelFamily,
			displayName,
		}))
		.sort((a, b) => a.family.localeCompare(b.family));
}

export function computeFamilyWeeklyUsage(
	accounts: AccountResponse[],
	now: number,
): FamilyWeeklyUsage[] {
	accounts = accounts.filter((account) => !account.disabled);
	// Rows are keyed by account id, not pushed: ONE account can report several
	// scoped windows that collapse onto the same family — getModelFamily() maps
	// Mythos-class display names onto "fable". Left as a plain push, that account
	// would occupy two rows and inflate `accounts.length`, which is the
	// denominator of a user-visible "N of M accounts" claim (and would collide as
	// a React key in the per-account popover list). Keyed by id rather than name
	// because names are user-set and need not be unique.
	const buckets = new Map<
		ModelFamily,
		{
			label: string;
			accounts: Map<string, FamilyWeeklyAccountUsage>;
			/**
			 * Accounts of this family whose fold hit at least one window with no
			 * measured burn yet. Tracked beside the rows rather than on them: the
			 * per-account row states an instant, and "there is no instant yet" is a
			 * fact about the family aggregate's coverage, not another instant.
			 */
			learning: Set<string>;
		}
	>();

	for (const account of accounts) {
		if (classifyExclusion(account, now) !== null) continue;
		if (!account.usageData) continue;
		// The weekly window: this aggregate is about weekly family caps, and the
		// reason is unused here — only whether the account is spent at all.
		if (classifyQuotaExhaustion(account, "seven_day") !== null) continue;
		if (!isAnthropicStyleShape(account.usageData)) continue;

		const scoped = normalizeAnthropicUsage(
			account.usageData as AnthropicUsageData,
			now,
		).weeklyScoped;
		// One reading time for every scoped window this account reports: they all
		// come out of the same `usageData` payload.
		const observedAtMs = usageObservedAtMs(account.usageAsOfIso);
		// The weekly ceiling caps every scoped window too.
		const ceilingPct = windowCeilingPct(account, "seven_day");

		// Grouped first so the binding window is chosen by one shared rule rather
		// than folded in incrementally — see pickBindingScopedLimit.
		const byFamily = new Map<ModelFamily, ScopedFamilyLimit[]>();
		for (const limit of scoped) {
			const group = byFamily.get(limit.family);
			if (group) group.push(limit);
			else byFamily.set(limit.family, [limit]);
		}

		for (const [family, limits] of byFamily) {
			const binding = pickBindingScopedLimit(limits);
			if (binding === null) continue;
			let bucket = buckets.get(family);
			if (bucket === undefined) {
				bucket = {
					label: limits[0].displayName,
					accounts: new Map(),
					learning: new Set(),
				};
				buckets.set(family, bucket);
			}
			// The PROJECTION is folded across every window in this family, not taken
			// from the binding one. Percent alone does not decide risk when the resets
			// differ: 90% clearing in 12h is not projected to exhaust, while 80%
			// clearing in 3d is projected to exhaust in 1d — and both can fold onto
			// `fable`. Keeping only the binding window's projection would report that
			// account as not at risk. The account runs out of the family when its
			// FIRST constituent window does, so take the earliest.
			let exhaustsAtMs: number | null = null;
			let learning = false;
			for (const limit of limits) {
				const projection = projectFamilyExhaustion(
					limit.percent,
					limit.resetsAtMs,
					observedAtMs,
					now,
					ceilingPct,
				);
				// ONE unmeasured window withholds the account from this family's
				// at-risk count: the fold takes the EARLIEST run-out, so an unmeasured
				// window could have been the earliest and the surviving instant would
				// be a lower bound presented as the answer.
				if (projection.learning) learning = true;
				exhaustsAtMs = soonerOf(exhaustsAtMs, projection.exhaustsAtMs);
			}
			if (learning) bucket.learning.add(account.id);
			bucket.accounts.set(account.id, {
				accountId: account.id,
				name: account.name,
				pct: measuredToCeiling(binding.percent, ceilingPct),
				resetMs: binding.resetsAtMs,
				exhaustsAtMs: learning ? null : exhaustsAtMs,
			});
		}
	}

	const result: FamilyWeeklyUsage[] = [];
	for (const [family, bucket] of buckets) {
		// An account whose BINDING window is spent is already out of this family,
		// so it must not also be reported as projected to run out of it: that would
		// put one account in both `exhaustedCount` and `atRiskCount`, and would
		// print a run-out time next to the 100% the same row shows. The folded
		// projection makes this reachable even though no single window at/above
		// 100% projects — Fable at 100% with Mythos at 80% binds on Fable and
		// inherits Mythos's projection. Resolved HERE rather than at fold time
		// because a later window can still supersede the binding one.
		const rows = [...bucket.accounts.values()].map((row) =>
			row.pct >= 100 ? { ...row, exhaustsAtMs: null } : row,
		);
		// Same resolution as the projection above: an account whose binding window
		// is spent is already OUT of this family, not waiting for evidence.
		const learningCount = rows.filter(
			(row) => row.pct < 100 && bucket.learning.has(row.accountId),
		).length;
		const sortedAccounts = rows.sort((a, b) => b.pct - a.pct);
		const worst = sortedAccounts[0];
		const earliestResetMs = Math.min(...rows.map((a) => a.resetMs));
		const projected = sortedAccounts
			.map((a) => a.exhaustsAtMs)
			.filter((ms): ms is number => ms !== null);
		result.push({
			family,
			label: bucket.label,
			worstPct: worst.pct,
			worstAccountName: worst.name,
			earliestResetMs,
			elevated: worst.pct >= FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT,
			exhaustedCount: sortedAccounts.filter((a) => a.pct >= 100).length,
			elevatedCount: sortedAccounts.filter(
				(a) => a.pct >= FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT,
			).length,
			atRiskCount: projected.length,
			learningCount,
			soonestExhaustsAtMs:
				projected.length === 0 ? null : Math.min(...projected),
			accounts: sortedAccounts,
		});
	}

	result.sort((a, b) => b.worstPct - a.worstPct);
	return result;
}

export function computePoolUsage(
	accounts: AccountResponse[],
	window: PoolWindow,
	now: number,
): PoolUsageResult {
	accounts = accounts.filter((account) => !account.disabled);
	const fallback: PoolUsageFallback[] = [];
	const notApplicable: string[] = [];
	// Captured while iterating the accounts so the at-risk projection below can
	// reach each contribution's server-side prediction. Keyed by account id —
	// NEVER by name, which is user-set and need not be unique.
	const predictions = new Map<string, UsagePrediction | undefined>();
	// Likewise for WHEN each contribution's reading was sampled: the weekly
	// window's full-confidence estimate anchors its ETA there instead of at
	// `now`, so a list rebuilt on an unchanged poll reports the same instants.
	const observedAt = new Map<string, number | null>();
	// And the server-detected mid-window revision (gift reset / applied credit)
	// for this window, which re-anchors the lifetime slope's origin.
	const anchors = new Map<string, UsageBurnAnchor | null>();
	// The raw reading and ceiling behind each ceilinged contribution, so the
	// projection runs on the provider's scale to the ceiling: the server
	// regression's slope is in raw points.
	const ceilinged = new Map<string, { pct: number; ceilingPct: number }>();

	// Every eligible account with the verdict this pass reached about it, in one
	// place, and the ONLY place a verdict is recorded. The flat
	// contributing/exhausted/excluded lists are projected off this afterwards
	// rather than pushed to alongside it: while both were built in the loop, one
	// account's state was written twice, and nothing stopped a later edit from
	// updating one and not the other.
	const accountBars: PoolAccountBar[] = [];

	const eligible = eligibleProvidersFor(window);

	for (const account of accounts) {
		if (!eligible.has(account.provider)) {
			fallback.push({
				accountId: account.id,
				name: account.name,
				provider: account.provider,
			});
			continue;
		}

		// Ahead of the exclusions: a paused or cooling account has no 5-hour
		// window to be held on either.
		if (window === "five_hour" && fiveHourKnownAbsent(account.usageData)) {
			notApplicable.push(account.id);
			continue;
		}

		const ceilingPct = windowCeilingPct(account, window);
		const ceilingField = ceilingPct === null ? {} : { ceilingPct };
		const exclusion =
			classifyExclusion(account, now) ??
			classifyQuotaExhaustion(account, window);
		if (exclusion) {
			// Read anyway, though the bar will not draw one. Being unroutable at
			// this instant says nothing about how much of the window this account
			// already spent.
			accountBars.push({
				accountId: account.id,
				name: account.name,
				provider: account.provider,
				pct: null,
				...ceilingField,
				state: "exhausted",
				reason: exclusion.reason,
				resetMs: exclusion.resetMs,
				windowReading: account.usageData
					? windowReadingOf(
							extractWindow(account.usageData, window),
							account,
							window,
						)
					: null,
			});
			continue;
		}

		if (!account.usageData) {
			accountBars.push({
				accountId: account.id,
				name: account.name,
				provider: account.provider,
				pct: null,
				state: "unknown",
				reason: "no_usage_data",
				resetMs: null,
				windowReading: null,
			});
			continue;
		}

		const extracted = extractWindow(account.usageData, window);

		if (extracted === null) {
			fallback.push({
				accountId: account.id,
				name: account.name,
				provider: account.provider,
			});
			continue;
		}

		if (extracted.pct === null) {
			accountBars.push({
				accountId: account.id,
				name: account.name,
				provider: account.provider,
				pct: null,
				state: "unknown",
				reason: "no_usage_data",
				resetMs: extracted.resetMs,
				windowReading: null,
			});
			continue;
		}

		const observedAtMs = usageWindowObservedAtMs(account, window);
		// A 0% window whose structural start tracks the reading is one the provider
		// has not started: its reset slides forward every poll, so it must never be
		// offered as a deadline. `window` is passed so a calendar cycle, which
		// rolls over untouched, keeps its real reset.
		const reading = windowReadingOf(extracted, account, window);
		accountBars.push({
			accountId: account.id,
			name: account.name,
			provider: account.provider,
			pct: measuredToCeiling(extracted.pct, ceilingPct),
			...ceilingField,
			state: "reporting",
			reason: null,
			resetMs: extracted.resetMs,
			windowReading: reading,
			...(reading?.unstarted ? { unstarted: true } : {}),
		});
		// `daily` gets none: the server predicts the two windows it records into
		// `usage_snapshots`, and no daily-window provider is in that set. Undefined
		// is the honest value — the projection falls back to the lifetime slope
		// rather than inheriting another window's forecast.
		predictions.set(
			account.id,
			window === "five_hour"
				? account.prediction?.fiveHour
				: window === "seven_day"
					? account.prediction?.sevenDay
					: undefined,
		);
		observedAt.set(account.id, observedAtMs);
		anchors.set(account.id, windowBurnAnchor(account.burnAnchors, window));
		if (ceilingPct !== null) {
			ceilinged.set(account.id, { pct: extracted.pct, ceilingPct });
		}
	}

	const { contributing, exhausted, excluded } = projectAccountBars(accountBars);

	// An unstarted window's reset is a placeholder the provider re-stamps every
	// poll, so it would win "earliest" forever and name a deadline that never
	// arrives.
	const unstartedBarIds = new Set(
		accountBars.filter((bar) => bar.unstarted).map((bar) => bar.accountId),
	);
	const resetCandidates = [...contributing, ...exhausted].filter(
		(
			c,
		): c is (PoolUsageContribution | PoolUsageExclusion) & {
			resetMs: number;
		} =>
			c.resetMs != null && c.resetMs > now && !unstartedBarIds.has(c.accountId),
	);
	const earliestResetMs =
		resetCandidates.length === 0
			? null
			: Math.min(...resetCandidates.map((c) => c.resetMs));
	const earliestResetAccountName =
		earliestResetMs === null
			? null
			: (resetCandidates.find((c) => c.resetMs === earliestResetMs)?.name ??
				null);

	// At-risk projection, via the shared estimator: regression-backed when the
	// server prediction for this window is trustworthy, lifetime-average
	// otherwise. That makes this list agree with the per-account progress bars
	// and the forecast lines, which already prefer the regression.
	const atRisk: PoolUsageProjection[] = [];
	const learning: PoolUsageLearning[] = [];
	for (const c of contributing) {
		if (c.resetMs == null) continue;
		const raw = ceilinged.get(c.accountId);
		const estimate = estimateWindowExhaustion(
			{
				utilizationPct: raw?.pct ?? c.pct,
				targetPct: raw?.ceilingPct ?? null,
				resetsAtMs: c.resetMs,
				windowStartMs: computeWindowStartMs(c.resetMs, window),
				windowKind: window,
				prediction: predictions.get(c.accountId),
				lifetimeConfidence: weeklyLifetimeConfidence(window),
				observedAtMs: observedAt.get(c.accountId) ?? null,
				anchor: anchors.get(c.accountId) ?? null,
			},
			now,
		);
		// Before the run-out is read, not after: an estimate over minutes of
		// evidence, or over a window still at 0%, states nothing. Dropping it into
		// "not at risk" would report unknown burn as no burn.
		if (isLearningEstimate(estimate, c.pct)) {
			learning.push({
				accountId: c.accountId,
				name: c.name,
				pct: c.pct,
				resetMs: c.resetMs,
				state: estimate.source === "unstarted" ? "unstarted" : "learning",
			});
			continue;
		}
		if (estimate.exhaustsAtMs == null) continue;
		if (estimate.exhaustsAtMs >= c.resetMs) continue;
		atRisk.push({
			accountId: c.accountId,
			name: c.name,
			pct: c.pct,
			resetMs: c.resetMs,
			exhaustsAtMs: estimate.exhaustsAtMs,
			timeToExhaustMs: estimate.exhaustsAtMs - now,
			remainingMs: c.resetMs - now,
		});
	}

	const familyWeekly =
		window === "seven_day" ? computeFamilyWeeklyUsage(accounts, now) : [];

	const classes = groupIntoServableClasses(accountBars, now);

	return {
		contributing,
		exhausted,
		excluded,
		fallback,
		notApplicable,
		earliestResetMs,
		earliestResetAccountName,
		atRisk,
		learning,
		familyWeekly,
		classes,
		bindingClass: pickBindingClass(classes),
	};
}

/**
 * The flat lists, as VIEWS over the per-account verdicts.
 *
 * One account, one verdict, projected three ways. While the lists were pushed
 * to inside the classification loop they were a second recording of the same
 * decision, and a bar could say "exhausted" while the flat list said
 * "contributing" if either push site was edited alone. Derived here, that
 * disagreement is unrepresentable.
 *
 * A `reporting` bar always carries a percentage — that is what makes it
 * reporting — but the type does not know it, so the narrowing is written out
 * rather than cast. A bar that somehow lacked one would be counted as unknown,
 * which is the honest reading of a missing number and never a 0%.
 */
function projectAccountBars(bars: PoolAccountBar[]): {
	contributing: PoolUsageContribution[];
	exhausted: PoolUsageExclusion[];
	excluded: PoolUsageExclusion[];
} {
	const contributing: PoolUsageContribution[] = [];
	const exhausted: PoolUsageExclusion[] = [];
	const excluded: PoolUsageExclusion[] = [];
	for (const bar of bars) {
		if (bar.state === "reporting" && bar.pct !== null) {
			contributing.push({
				accountId: bar.accountId,
				name: bar.name,
				pct: bar.pct,
				resetMs: bar.resetMs,
			});
			continue;
		}
		const exclusion: PoolUsageExclusion = {
			accountId: bar.accountId,
			name: bar.name,
			reason: bar.reason ?? "no_usage_data",
			resetMs: bar.resetMs,
		};
		if (bar.state === "exhausted") exhausted.push(exclusion);
		else excluded.push(exclusion);
	}
	return { contributing, exhausted, excluded };
}

/** Group the per-account verdicts into pools that can cover for each other. */
function groupIntoServableClasses(
	bars: PoolAccountBar[],
	now: number,
): ServableClassPool[] {
	const byClass = new Map<string, { label: string; bars: PoolAccountBar[] }>();
	for (const bar of bars) {
		const servable = servableClassFor(bar.provider);
		const bucket = byClass.get(servable.classId);
		if (bucket) bucket.bars.push(bar);
		else byClass.set(servable.classId, { label: servable.label, bars: [bar] });
	}

	const pools: ServableClassPool[] = [];
	for (const [classId, { label, bars: classBars }] of byClass) {
		// Ascending by utilization with unknowns last: the strip reads left to
		// right from most headroom to least, and an account with no reading
		// belongs at the end rather than sorted as if it were at 0%.
		const sorted = [...classBars].sort((a, b) => {
			if (a.pct == null && b.pct == null) return a.name.localeCompare(b.name);
			if (a.pct == null) return 1;
			if (b.pct == null) return -1;
			return a.pct - b.pct;
		});

		let leastUsed: PoolUsageContribution | null = null;
		let classWorst: PoolUsageContribution | null = null;
		let reportingCount = 0;
		let exhaustedCount = 0;
		let unknownCount = 0;
		let unstartedCount = 0;
		let earliestResetMs: number | null = null;
		let earliestResetAccountName: string | null = null;
		let earliestResetAccountId: string | null = null;

		for (const bar of sorted) {
			if (bar.state === "reporting" && bar.pct != null) {
				reportingCount++;
				if (bar.unstarted) unstartedCount++;
				const entry: PoolUsageContribution = {
					accountId: bar.accountId,
					name: bar.name,
					pct: bar.pct,
					resetMs: bar.resetMs,
				};
				if (leastUsed === null || bar.pct < leastUsed.pct) leastUsed = entry;
				if (classWorst === null || bar.pct > classWorst.pct) classWorst = entry;
			} else if (bar.state === "exhausted") {
				exhaustedCount++;
				// A spent account is the worst possible reading, and must be able to
				// take that slot: leaving it out would let the strip's high end be a
				// reporting account at 80% while a sibling sits dead at 100%.
				if (classWorst === null || classWorst.pct < 100) {
					classWorst = {
						accountId: bar.accountId,
						name: bar.name,
						pct: 100,
						resetMs: bar.resetMs,
					};
				}
			} else {
				unknownCount++;
			}
			// Soonest still-future reset in this class, over accounts that have one.
			// A reset in the PAST is a stale reading, not an imminent recovery: the
			// old `> 0` test admitted it, and the class then advertised a lift that
			// had already come and gone as the next one. The pool-wide
			// `earliestResetMs` has always used `> now`; this makes the per-class
			// figure agree with it.
			// An unstarted window is skipped outright: its reset is the provider's
			// sliding placeholder, so it would take the earliest slot on every poll
			// and hide the class's real next reset behind a date that keeps moving.
			if (
				bar.resetMs != null &&
				bar.resetMs > now &&
				!bar.unstarted &&
				(earliestResetMs === null || bar.resetMs < earliestResetMs)
			) {
				earliestResetMs = bar.resetMs;
				earliestResetAccountName = bar.name;
				earliestResetAccountId = bar.accountId;
			}
		}

		const capacityCount = reportingCount + exhaustedCount;
		pools.push({
			classId,
			label,
			accounts: sorted,
			leastUsed,
			worst: classWorst,
			reportingCount,
			capacityCount,
			eligibleTotal: capacityCount + unknownCount,
			singlePointOfFailure:
				capacityCount <= 1 && capacityCount + unknownCount > 0,
			unstartedCount,
			earliestResetMs,
			earliestResetAccountName,
			earliestResetAccountId,
		});
	}

	pools.sort((a, b) => compareServableClasses(a.classId, b.classId));
	return pools;
}

/**
 * The class that constrains the pool: the one whose MOST-IDLE account is the
 * most spent.
 *
 * Within a class, any account with headroom can serve the request, so the
 * class's least-used account is its real limit. Across classes the constraint is
 * the tightest class, because the classes cannot cover for each other — a global
 * minimum would be the most optimistic number available and would hide a Claude
 * pool at 90% behind an idle account of some other class.
 *
 * Null when no class has a reporting account. Callers must render their explicit
 * unavailable state for that, never "100% left".
 */
function pickBindingClass(
	classes: ServableClassPool[],
): ServableClassPool | null {
	let binding: ServableClassPool | null = null;
	for (const pool of classes) {
		if (pool.leastUsed == null) continue;
		if (
			binding?.leastUsed == null ||
			pool.leastUsed.pct > binding.leastUsed.pct
		) {
			binding = pool;
		}
	}
	return binding;
}
