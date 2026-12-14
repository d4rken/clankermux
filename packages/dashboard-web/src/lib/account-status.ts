import {
	ACCOUNT_WIDE_HARD_STATUSES,
	isReauthDueSoon as isReauthDueSoonShared,
} from "@clankermux/core";
import type {
	AccountResponse,
	RateLimitCause,
	UsageCeilingHold,
	UsageExhaustionBinding,
} from "@clankermux/types";
import { HARD_RATE_LIMIT_CAUSES } from "@clankermux/types";
import { AccountPresenter } from "@clankermux/ui-common";
import { isZaiPeakHour } from "../utils/provider-utils";
import {
	anchorDateFromInstant,
	computeRenewal,
	type RenewalUrgency,
} from "./renewal";
import { getExhaustedScopedFamilies } from "./secondary-limits";
import { accountWideUsageCeilingHolds } from "./usage-ceilings";

/**
 * Only these hard-limit statuses mean the account is actually blocked; soft
 * warnings like "allowed_warning" / "queueing_soft" mean it is still usable.
 * Shared vocabulary from `@clankermux/core`; matched as a prefix because the
 * API appends a `(Nm)` countdown to the status string.
 */
const HARD_LIMIT_PREFIXES = [...ACCOUNT_WIDE_HARD_STATUSES];

/**
 * Urgency of the soonest-expiring banked usage reset: a Codex reset credit or
 * an Anthropic banked-reset grant.
 */
export type ResetCreditUrgency = "none" | "soon" | "imminent";

/** Soonest available reset credit expires in under this → "imminent" (red). */
export const RESET_CREDIT_IMMINENT_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour

/** Soonest available reset credit expires in under this → "soon" (amber). */
export const RESET_CREDIT_SOON_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Urgency of a banked reset that expires at `expiry`; "none" without one. */
export function resetCreditUrgencyFor(
	expiry: Date | null,
	now: number,
): ResetCreditUrgency {
	if (!expiry) return "none";
	const msLeft = expiry.getTime() - now;
	if (msLeft < RESET_CREDIT_IMMINENT_THRESHOLD_MS) return "imminent";
	if (msLeft < RESET_CREDIT_SOON_THRESHOLD_MS) return "soon";
	return "none";
}

/** "Sep 23, 14:05" — reset events, use-by dates and retry times. */
export function formatResetTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function shouldShowResetDate(window: string | null): boolean {
	return (
		window === "seven_day" ||
		window === "seven_day_opus" ||
		window === "seven_day_sonnet" ||
		window === "seven_day_scoped" ||
		window === "weekly" ||
		window === "monthly" ||
		window === "time_limit" ||
		window === "tokens_limit" ||
		window === "tokens_limit_weekly"
	);
}

export function isSameLocalDay(a: Date, b: Date): boolean {
	return (
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate()
	);
}

/**
 * A window's reset moment as the usage bars show it, with no leading verb:
 * "Aug 27, 08:59", or "08:59" for a same-day reset of a window whose stamp
 * omits the date. Callers prefix "Resets " or place it where a verb would not
 * fit (the compact caption puts the countdown first).
 */
export function formatResetStamp(
	resetTime: string,
	window: string | null,
	now: number,
): string {
	const resetDate = new Date(resetTime);
	// A bare time-of-day is misleading for any reset that isn't today (e.g. the
	// fallback "Rate limit window" can carry a weekly reset days away), so the
	// date is included whenever the reset falls on a different local day.
	if (
		shouldShowResetDate(window) ||
		!isSameLocalDay(resetDate, new Date(now))
	) {
		return resetDate.toLocaleString(undefined, {
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		});
	}
	return resetDate.toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

/**
 * Display-ready status flags derived from an account. This is the single source
 * of truth for the per-account status chips shown on both the Accounts page
 * (`AccountListItem`) and the Limits page (`AccountUtilizationCard`); both render
 * them via `AccountStatusChips`. Pure and side-effect free so it can be unit
 * tested with an injected `now`.
 */
export interface AccountStatus {
	/** True if the load balancer would pick this account next. */
	isPrimary: boolean;
	/** Routing priority (lower = higher priority). */
	priority: number;
	/** OAuth account — drives the token-health icon's visibility. */
	hasRefreshToken: boolean;
	/** Account is rate-limited right now (drives the bare warning icon). */
	isRateLimited: boolean;
	/** Account is paused. */
	isPaused: boolean;
	/** Auto-paused because the usage endpoint denied access (403 permission_error). */
	isUsagePermissionDenied: boolean;
	/**
	 * Auto-paused because the request path confirmed the subscription no longer
	 * covers the service. Terminal — it needs a renewal, a re-subscribe or a
	 * restored seat; it lifts when a capture reports an active subscription.
	 */
	isSubscriptionExpired: boolean;
	/**
	 * Auto-paused because the OAuth refresh token was rejected (`invalid_grant`).
	 * Terminal — requires re-authentication; auto-resumes once reauth succeeds.
	 */
	isNeedsReauth: boolean;
	/**
	 * Epoch ms at which the OAuth refresh token expires and the account will
	 * need a human re-auth; null when the provider reports no deadline.
	 */
	reauthDeadlineMs: number | null;
	/**
	 * The refresh token expires soon enough to act on. Deliberately independent
	 * of {@link AccountStatus.isNeedsReauth}, which means the deadline has
	 * already been missed and the account is paused — this one is the warning
	 * that still leaves time to do something about it.
	 */
	isReauthDueSoon: boolean;
	/**
	 * Whole days until {@link AccountStatus.reauthDeadlineMs}, rounded UP so the
	 * last partial day still reads as a day left; 0 once the deadline is inside
	 * 24 hours, negative once it has passed, null when there is no deadline.
	 *
	 * Derived here rather than in the chip so the countdown and the warning that
	 * gates it read the same clock — a component formatting from `Date.now()`
	 * would silently ignore the `now` this function was given.
	 */
	reauthDaysRemaining: number | null;
	/** Unified rate-limit status string, e.g. "rate_limited (30m)" or "OK". */
	rateLimitStatus: string;
	/** Normalized rate-limit cause from the API; null on legacy payloads. */
	rateLimitCause: RateLimitCause | null;
	/** Epoch ms when the cause clears; null when unknown. */
	rateLimitCauseResetMs: number | null;
	/**
	 * Which account-wide window drove a `usage_exhausted` cause (a `weekly`
	 * window or the rolling 5-hour `session`); null for every other cause and on
	 * payloads from servers that predate the field.
	 */
	rateLimitCauseBinding: UsageExhaustionBinding | null;
	/** Raw provider status behind the cause (may be an unrecognized value). */
	rateLimitProviderStatus: string | null;
	/**
	 * An ACCOUNT-WIDE usage window is spent — a weekly one or the rolling 5-hour
	 * session (blocked, but self-healing). `rateLimitCauseBinding` says which.
	 */
	isUsageExhausted: boolean;
	/** Whether to render the colored RateLimitStatusChip (non-paused, non-OK). */
	showRateLimitChip: boolean;
	/** DB rate-limit lock is set but usage data shows capacity (< 100%). */
	staleLockDetected: boolean;
	/** Proactive usage throttling is delaying requests right now. */
	isUsageThrottled: boolean;
	/**
	 * Whether to render the plain "Throttled" text: throttling is active and no
	 * account-wide usage-ceiling hold explains why the account is idle. Pacing
	 * to the ceiling throttles a held account until its reset, which the hold
	 * chip already states.
	 */
	showThrottled: boolean;
	/**
	 * The account is held at its usage ceiling on an account-wide window, as
	 * {@link UsageCeilingHoldSummary}. Null when not held, and when the only
	 * held readings are at 100%, where the rate-limit chip already states the
	 * provider's own exhaustion.
	 */
	usageCeilingHold: UsageCeilingHoldSummary | null;
	/**
	 * Model families held at the weekly usage ceiling while other families keep
	 * routing, one per family key. Omits families whose weekly-exhausted chip
	 * already shows, and is empty while an account-wide hold shows.
	 */
	usageCeilingFamilyHolds: Array<
		UsageCeilingHoldSummary & {
			family: string;
		}
	>;
	/** Provider-wide overload cooldown end (ms epoch) if active, else null. */
	providerOverloadedUntil: number | null;
	/** Whole minutes left on the provider-wide overload cooldown (min 1), else null. */
	providerOverloadMinutes: number | null;
	/** Provider-wide breaker is half-open: cooldown elapsed, recovery probe pending/running. */
	isProviderProbing: boolean;
	/**
	 * Family-scoped OPEN overload buckets (e.g. a Haiku-only 529 storm), sorted
	 * by family name. Other families keep routing to the account, so these render
	 * as their own chips instead of the provider-wide one.
	 */
	overloadedFamilies: Array<{ family: string; until: number; minutes: number }>;
	/** Family-scoped half-open buckets: cooldown elapsed, recovery probe pending/running. */
	probingFamilies: string[];
	/**
	 * Model families whose SCOPED weekly quota is exhausted (e.g. Fable at 100%)
	 * while the account itself stays routable for other families — a warning
	 * chip, never a blocking state and never a Force Reset offer. Suppressed
	 * while the ACCOUNT-WIDE weekly-exhaustion chip already shows (no double
	 * chip); kept during a 5h session exhaustion, which is different
	 * information. Soonest reset first; `familyKey` is the stable dedup key.
	 */
	exhaustedScopedFamilies: Array<{
		familyKey: string;
		label: string;
		resetsAtMs: number;
		hoursLeft: number;
	}>;
	/** Provider has peak / off-peak windows (zai only). */
	showPeakChip: boolean;
	/** Currently within the provider's peak window. */
	isPeak: boolean;
	/** Label for the peak / off-peak chip. Only meaningful when `showPeakChip` is true. */
	peakChipLabel: string;
	/** Account is hard-limited by status (rate_limited / blocked / ...). */
	isHardLimited: boolean;
	/** Legacy `rateLimitedUntil` lock is still in the future. */
	isBlockedByLegacyLock: boolean;
	/** Whether to offer the Force Reset action (Accounts page only). */
	showForceReset: boolean;
	/** Next subscription renewal date (local), or null when no anchor is set. */
	renewalNextDate: Date | null;
	/** Whole local-calendar days until renewal; negative if past, null when unset. */
	renewalDaysLeft: number | null;
	/** Renewal urgency level driving the chip color. */
	renewalUrgency: RenewalUrgency;
	/**
	 * Whether to render the renewal chip. False when no anchor is set, and also
	 * suppressed while `isUsagePermissionDenied` or `isSubscriptionExpired` — a
	 * live refusal dominates static renewal metadata, so a reassuring "Renews …"
	 * never sits beside the red badge that says access is gone.
	 */
	showRenewalChip: boolean;
	/** Codex account is on purchased credits past its weekly limit (real spend). */
	isOnCredits: boolean;
	/** Remaining credit balance (unverified units), null when unknown/unlimited. */
	creditsBalance: number | null;
	/** Codex plan tier, e.g. "prolite". Null when unknown. */
	creditsPlanType: string | null;
	/**
	 * Available (unredeemed, unexpired) Codex usage-reset credit expiries,
	 * soonest first. Empty when there are none or expiry detail is unavailable.
	 */
	resetCreditAvailableExpiries: Date[];
	/** Soonest available reset-credit expiry, or null when none. */
	resetCreditNextExpiry: Date | null;
	/** Urgency of the soonest available reset-credit expiry (drives chip color). */
	resetCreditUrgency: ResetCreditUrgency;
	/** Per-account auto-apply of expiring reset credits is enabled (opt-in). */
	resetCreditAutoApplyArmed: boolean;
	/** Per-account auto-apply of a reset credit at the weekly limit is enabled (opt-in). */
	resetCreditAutoApplyOnWeeklyLimitArmed: boolean;
	/**
	 * Future use-by dates of Anthropic banked-reset grants that still have
	 * resets left, soonest first; one per grant.
	 */
	bankedResetExpiries: Date[];
	/** Soonest of `bankedResetExpiries`, or null when none. */
	bankedResetNextExpiry: Date | null;
	/** Urgency of `bankedResetNextExpiry` (drives the banked-reset chip color). */
	bankedResetUrgency: ResetCreditUrgency;
	/** Per-account auto-apply of expiring Anthropic banked resets is enabled (opt-in). */
	bankedResetAutoApplyArmed: boolean;
	/** Per-account auto-apply of an Anthropic banked reset at the weekly limit is enabled (opt-in). */
	bankedResetAutoApplyOnWeeklyLimitArmed: boolean;
	/** Account shares a provider identity (external id / email) with another account. */
	isDuplicateAccount: boolean;
	/** Ids of the other accounts this account duplicates (empty when not a duplicate). */
	duplicateAccountIds: string[];
}

/**
 * Blockers that hold together, as the one hold a chip states: `at_ceiling`
 * until `untilMs`, or `usage_unknown` when a ceilinged window has no usable
 * reading. `untilLabel` stamps `untilMs` as the usage bars stamp that window's
 * reset; both are null when the hold has no date.
 */
export interface UsageCeilingHoldSummary {
	reason: "at_ceiling" | "usage_unknown";
	untilMs: number | null;
	untilLabel: string | null;
}

/**
 * Every blocker must clear before the account, or the family, serves again,
 * so the hold lasts until the latest reset, and has no date when any blocker
 * is undated. E.g. a 5h hold resetting at 14:00 and a weekly one on Friday
 * read "until Friday".
 */
function combineUsageCeilingHolds(
	holds: readonly UsageCeilingHold[],
	now: number,
): UsageCeilingHoldSummary {
	if (holds.some((hold) => hold.reason === "usage_unknown")) {
		return { reason: "usage_unknown", untilMs: null, untilLabel: null };
	}
	let latest: { resetAt: number; axis: UsageCeilingHold["axis"] } | null = null;
	for (const { resetAt, axis } of holds) {
		if (resetAt === null)
			return { reason: "at_ceiling", untilMs: null, untilLabel: null };
		if (latest === null || resetAt > latest.resetAt) latest = { resetAt, axis };
	}
	if (latest === null)
		return { reason: "at_ceiling", untilMs: null, untilLabel: null };
	return {
		reason: "at_ceiling",
		untilMs: latest.resetAt,
		untilLabel: formatResetStamp(
			new Date(latest.resetAt).toISOString(),
			latest.axis === "five_hour" ? "five_hour" : "seven_day",
			now,
		),
	};
}

/** The account-wide hold the chip states, from the server's blockers. */
function deriveUsageCeilingHold(
	holds: readonly UsageCeilingHold[],
	isUsageExhausted: boolean,
	now: number,
): AccountStatus["usageCeilingHold"] {
	if (holds.length === 0) return null;
	if (
		isUsageExhausted &&
		holds.every(
			(hold) => hold.utilizationPct !== null && hold.utilizationPct >= 100,
		)
	) {
		return null;
	}
	return combineUsageCeilingHolds(holds, now);
}

/**
 * Derive the per-account status flags used to render the status chips. `now` is
 * injectable for deterministic tests; it defaults to the current time.
 */
export function deriveAccountStatus(
	account: AccountResponse,
	now: number = Date.now(),
): AccountStatus {
	const presenter = new AccountPresenter(account);
	const isPaused = presenter.isPaused;
	const isUsagePermissionDenied =
		isPaused && account.pauseReason === "usage_permission_denied";
	const isSubscriptionExpired =
		isPaused && account.pauseReason === "subscription_expired";
	const isNeedsReauth =
		isPaused && account.pauseReason === "oauth_invalid_grant";
	const parsedReauthDeadline = account.refreshTokenExpiresAt
		? Date.parse(account.refreshTokenExpiresAt)
		: Number.NaN;
	const reauthDeadlineMs = Number.isNaN(parsedReauthDeadline)
		? null
		: parsedReauthDeadline;
	// Suppressed once the account is already paused for reauth: at that point the
	// deadline has passed and the terminal chip is the accurate one, so showing
	// both would just be the same fact twice in two tenses.
	const isReauthDueSoon =
		!isNeedsReauth && isReauthDueSoonShared(reauthDeadlineMs, now);
	const reauthDaysRemaining =
		reauthDeadlineMs === null
			? null
			: Math.ceil((reauthDeadlineMs - now) / (24 * 60 * 60 * 1000));
	const rateLimitStatus = presenter.rateLimitStatus;

	// Prefer the API's structured cause; fall back to prefix-matching the display
	// string for legacy payloads that predate the structured fields.
	const rateLimitCause = account.rateLimitCause ?? null;
	const isUsageExhausted = rateLimitCause === "usage_exhausted";
	const isHardLimited = rateLimitCause
		? HARD_RATE_LIMIT_CAUSES.has(rateLimitCause)
		: HARD_LIMIT_PREFIXES.some((prefix) =>
				rateLimitStatus.toLowerCase().startsWith(prefix),
			);
	// Also show Force Reset when rateLimitedUntil is in the future even if the
	// status is soft/OK — the selector still skips the account.
	const isBlockedByLegacyLock =
		typeof account.rateLimitedUntil === "number" &&
		account.rateLimitedUntil > now;
	// A usage-exhausted account's lock is legitimate (whichever account-wide
	// window bound): force-resetting it only lets the router burn fresh 429s
	// against a window that is spent right now,
	// so the action is suppressed. (If the provider releases the window early,
	// usage polling observes it and clears the lock without an operator action.)
	const showForceReset =
		(isHardLimited || isBlockedByLegacyLock) &&
		!isPaused &&
		!isUsageExhausted &&
		account.rateLimitedReason !== "org_permission_denied";
	// staleLockDetected only fires when numeric usage data exists (Anthropic
	// accounts); Zai accounts have usageUtilization === null and are excluded.
	const staleLockDetected =
		showForceReset &&
		typeof account.usageUtilization === "number" &&
		account.usageUtilization < 100;
	const isUsageThrottled =
		typeof account.usageThrottledUntil === "number" &&
		account.usageThrottledUntil > now;
	// Overload breaker state. When the structured family-scoped field is present
	// (newer servers), the generic chip is driven by the PROVIDER-WIDE bucket
	// only and family buckets get their own chips; the legacy scalar (max across
	// all buckets) is the fallback for older servers that don't send the field.
	const overloadBuckets = account.providerOverload ?? null;
	let providerOverloadedUntil: number | null = null;
	let isProviderProbing = false;
	const overloadedFamilies: Array<{
		family: string;
		until: number;
		minutes: number;
	}> = [];
	const probingFamilies: string[] = [];
	if (overloadBuckets) {
		for (const bucket of overloadBuckets) {
			const isOpen =
				bucket.state === "open" &&
				typeof bucket.until === "number" &&
				bucket.until > now;
			if (bucket.family === null) {
				if (isOpen && bucket.until !== null) {
					providerOverloadedUntil = bucket.until;
				} else if (bucket.state === "half-open") {
					isProviderProbing = true;
				}
			} else if (isOpen && bucket.until !== null) {
				overloadedFamilies.push({
					family: bucket.family,
					until: bucket.until,
					minutes: Math.max(1, Math.ceil((bucket.until - now) / 60000)),
				});
			} else if (bucket.state === "half-open") {
				probingFamilies.push(bucket.family);
			}
		}
		overloadedFamilies.sort((a, b) => a.family.localeCompare(b.family));
		probingFamilies.sort((a, b) => a.localeCompare(b));
	} else {
		providerOverloadedUntil =
			typeof account.providerOverloadedUntil === "number" &&
			account.providerOverloadedUntil > now
				? account.providerOverloadedUntil
				: null;
	}
	const providerOverloadMinutes = providerOverloadedUntil
		? Math.max(1, Math.ceil((providerOverloadedUntil - now) / 60000))
		: null;

	const ceilingHolds = account.usageCeilingHolds ?? [];
	const accountWideCeilingHolds = accountWideUsageCeilingHolds(account);
	const usageCeilingHold = deriveUsageCeilingHold(
		accountWideCeilingHolds,
		isUsageExhausted,
		now,
	);

	// Family-weekly exhaustion chips. Suppressed while the account-wide
	// weekly-exhaustion chip is showing (binding "weekly", or legacy payloads
	// with no binding) — one exhaustion story at a time; a SESSION (5h) binding
	// is different information, so the scoped chips stay.
	const suppressScopedFamilies =
		isUsageExhausted && account.rateLimitCauseBinding !== "session";
	const exhaustedScopedFamilies = suppressScopedFamilies
		? []
		: getExhaustedScopedFamilies(account.usageData, now).map((entry) => ({
				familyKey: entry.familyKey,
				label: entry.label,
				resetsAtMs: entry.resetsAtMs,
				hoursLeft: Math.max(1, Math.ceil((entry.resetsAtMs - now) / 3_600_000)),
			}));
	const exhaustedFamilyKeys = new Set(
		exhaustedScopedFamilies.map((entry) => entry.familyKey),
	);
	const usageCeilingFamilyHolds: AccountStatus["usageCeilingFamilyHolds"] = [];
	if (accountWideCeilingHolds.length === 0) {
		// Several scoped windows can map to one family; each is a blocker.
		const holdsByFamily = new Map<string, UsageCeilingHold[]>();
		for (const hold of ceilingHolds) {
			if (hold.axis !== "weekly_scoped" || hold.family === null) continue;
			if (exhaustedFamilyKeys.has(hold.family)) continue;
			const familyHolds = holdsByFamily.get(hold.family);
			if (familyHolds) familyHolds.push(hold);
			else holdsByFamily.set(hold.family, [hold]);
		}
		for (const [family, holds] of holdsByFamily) {
			usageCeilingFamilyHolds.push({
				family,
				...combineUsageCeilingHolds(holds, now),
			});
		}
		usageCeilingFamilyHolds.sort((a, b) => a.family.localeCompare(b.family));
	}

	// Peak / off-peak status. Only zai has a peak-hour window. Anthropic briefly
	// drained 5h sessions faster on weekdays 5–11am PT (announced ~2026-03-27),
	// but removed that reduction on 2026-05-06 alongside doubling the Claude Code
	// 5h limits — so anthropic accounts get no peak chip.
	const showPeakChip = account.provider === "zai";
	const isPeak = showPeakChip && isZaiPeakHour(now);
	const peakChipLabel = isPeak
		? "Peak hours (14:00–18:00 SGT)"
		: "Off-peak hours";

	// A `provider` anchor is a date the provider REPORTED, never a recurrence to
	// project forward: computeRenewal advances a recurring anchor to its next
	// occurrence, which would invent a date a month or a year past the last
	// thing the provider actually said and label it "Renews" — with no estimate
	// marker, since provider anchors deliberately render without the `~`.
	//
	// The provenance alone decides that, not whether a period end survived. The
	// capture writes `identity_subscription_ends_at` with a plain SET, so a
	// later 404 clears the column while the anchor and its cadence stay put.
	// The reported end is preferred when present; otherwise the stored anchor's
	// literal date is the last thing the provider said.
	const isProviderAnchor = account.renewalAnchorSource === "provider";
	const providerReportedEndMs = isProviderAnchor
		? (account.identitySubscriptionEndsAt ?? null)
		: null;
	const renewal = isProviderAnchor
		? computeRenewal(
				providerReportedEndMs !== null
					? anchorDateFromInstant(providerReportedEndMs)
					: account.renewalAnchor,
				"none",
				now,
			)
		: computeRenewal(account.renewalAnchor, account.renewalCadence, now);

	// On-credits predicate — mirrors the server's exactly so the chip and the
	// pause/failover logic agree on when a codex account is drawing on purchased
	// credits past its weekly limit (real spend).
	const c = account.codexCredits;
	const isOnCredits =
		account.provider === "codex" &&
		!!c &&
		c.hasCredits &&
		!c.unlimited &&
		c.weeklyUsedPct !== null &&
		c.weeklyUsedPct >= 100;
	// Both only consumed by the chip, which renders only when isOnCredits — gate
	// them together so neither surfaces a stale value outside that state.
	const creditsBalance = isOnCredits ? (c?.balance ?? null) : null;
	const creditsPlanType = isOnCredits ? (c?.planType ?? null) : null;

	// Codex usage-reset credits: soonest available future expiry drives the
	// urgency coloring of the usage-reset chip. Expired or non-available
	// (redeeming/redeemed/unknown) credits never contribute.
	const resetCreditAvailableExpiries = (
		account.codexRateLimitResetCredits?.credits ?? []
	)
		.flatMap((credit) => {
			if (credit.status !== "available" || credit.expiresAt === null) {
				return [];
			}
			const date = new Date(credit.expiresAt);
			return date.getTime() > now ? [date] : [];
		})
		.sort((a, b) => a.getTime() - b.getTime());
	const resetCreditNextExpiry = resetCreditAvailableExpiries[0] ?? null;
	const resetCreditUrgency = resetCreditUrgencyFor(resetCreditNextExpiry, now);
	const resetCreditAutoApplyArmed =
		account.autoApplyResetCreditsEnabled === true;
	const resetCreditAutoApplyOnWeeklyLimitArmed =
		account.autoApplyResetOnWeeklyLimitEnabled === true;

	// Anthropic banked-reset grants: a spent grant, or one past its use-by
	// date, never colors the chip.
	const bankedResetExpiries = (account.anthropicBankedResets?.grants ?? [])
		.flatMap((grant) => {
			if (grant.resetsLeft <= 0 || grant.endsAt === null) return [];
			const endsAtMs = Date.parse(grant.endsAt);
			return Number.isFinite(endsAtMs) && endsAtMs > now ? [endsAtMs] : [];
		})
		.sort((a, b) => a - b)
		.map((endsAtMs) => new Date(endsAtMs));
	const bankedResetNextExpiry = bankedResetExpiries[0] ?? null;

	return {
		isPrimary: account.isPrimary,
		priority: account.priority,
		hasRefreshToken: account.hasRefreshToken,
		isRateLimited: presenter.isRateLimited,
		isPaused,
		isUsagePermissionDenied,
		isSubscriptionExpired,
		isNeedsReauth,
		reauthDeadlineMs,
		isReauthDueSoon,
		reauthDaysRemaining,
		rateLimitStatus,
		rateLimitCause,
		rateLimitCauseResetMs: account.rateLimitCauseResetMs ?? null,
		rateLimitCauseBinding: account.rateLimitCauseBinding ?? null,
		rateLimitProviderStatus: account.rateLimitProviderStatus ?? null,
		isUsageExhausted,
		showRateLimitChip:
			!isPaused &&
			(rateLimitCause ? rateLimitCause !== "ok" : rateLimitStatus !== "OK"),
		staleLockDetected,
		isUsageThrottled,
		showThrottled: isUsageThrottled && accountWideCeilingHolds.length === 0,
		usageCeilingHold,
		usageCeilingFamilyHolds,
		providerOverloadedUntil,
		providerOverloadMinutes,
		isProviderProbing,
		overloadedFamilies,
		probingFamilies,
		exhaustedScopedFamilies,
		showPeakChip,
		isPeak,
		peakChipLabel,
		isHardLimited,
		isBlockedByLegacyLock,
		showForceReset,
		renewalNextDate: renewal.nextDate,
		renewalDaysLeft: renewal.daysLeft,
		renewalUrgency: renewal.urgency,
		showRenewalChip:
			renewal.nextDate !== null &&
			!isUsagePermissionDenied &&
			!isSubscriptionExpired,
		isOnCredits,
		creditsBalance,
		creditsPlanType,
		resetCreditAvailableExpiries,
		resetCreditNextExpiry,
		resetCreditUrgency,
		resetCreditAutoApplyArmed,
		resetCreditAutoApplyOnWeeklyLimitArmed,
		bankedResetExpiries,
		bankedResetNextExpiry,
		bankedResetUrgency: resetCreditUrgencyFor(bankedResetNextExpiry, now),
		bankedResetAutoApplyArmed: account.autoApplyBankedResetsEnabled === true,
		bankedResetAutoApplyOnWeeklyLimitArmed:
			account.autoApplyBankedResetOnWeeklyLimitEnabled === true,
		isDuplicateAccount: account.isDuplicateAccount,
		duplicateAccountIds: account.duplicateAccountIds ?? [],
	};
}
