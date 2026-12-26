import type { OpenRouterAccountMetadata } from "./openrouter";
import { microsToUsd } from "./payment";
import type {
	AccountBurnAnchors,
	AccountUsagePrediction,
} from "./usage-prediction";

/**
 * Normalized, machine-readable reason an account is (or is not) limited right
 * now — the single vocabulary shared by the API, the dashboard chips and the
 * `/health` detail view. Derived from the provider's unified rate-limit status,
 * the proxy's own cooldown lock and the account's usage windows.
 *
 * Lives in `@clankermux/types` (not `@clankermux/core`) because `AccountResponse`
 * and `@clankermux/ui-common` both need it and neither may depend on core.
 * `@clankermux/core` re-exports it alongside the provider-status sets so the
 * server-side vocabulary still has one import site.
 */
export type RateLimitCause =
	| "ok"
	| "allowed"
	| "allowed_warning"
	| "queueing_soft"
	| "queueing_hard"
	| "rate_limited"
	| "blocked"
	| "payment_required"
	| "usage_exhausted"
	/**
	 * The provider reported a status the vocabulary has not been taught (a new or
	 * renamed `anthropic-ratelimit-unified-status` value). Deliberately a member
	 * of NEITHER {@link NON_LIMITED_RATE_LIMIT_CAUSES} nor
	 * {@link HARD_RATE_LIMIT_CAUSES}: we do not understand this account's state,
	 * so it must not read as "fine" (that is exactly how `rejected` went
	 * unnoticed) and must not be asserted as an account-wide block either.
	 */
	| "unknown";

/**
 * Causes that mean the account is NOT limited right now. Everything else —
 * including `unknown` — means requests are being delayed, queued or refused, or
 * that we cannot tell.
 */
export const NON_LIMITED_RATE_LIMIT_CAUSES: ReadonlySet<RateLimitCause> =
	new Set<RateLimitCause>(["ok", "allowed", "allowed_warning"]);

/**
 * Causes that block the account account-wide (as opposed to soft warnings /
 * queueing). `usage_exhausted` is included: a spent ACCOUNT-WIDE window (a
 * weekly window or the rolling 5-hour session) blocks the account just as
 * effectively as a provider-side `rate_limited`. `unknown` is NOT included — an
 * unrecognized status is not evidence of a hard block, so it must not enable
 * destructive affordances such as Force Reset.
 */
export const HARD_RATE_LIMIT_CAUSES: ReadonlySet<RateLimitCause> =
	new Set<RateLimitCause>([
		"queueing_hard",
		"rate_limited",
		"blocked",
		"payment_required",
		"usage_exhausted",
	]);

/**
 * Which class of account-wide usage window drove a `usage_exhausted` cause: one
 * of the `weekly` windows (account-wide weekly / Claude Code weekly) or the
 * rolling 5-hour `session` window. Weekly outranks session, so a `weekly`
 * binding does not imply the session window has headroom.
 *
 * Lives in `@clankermux/types` (the leaf dependency) because both
 * `@clankermux/core` — which derives it — and the dashboard need it, and core
 * may never be depended on by types. It is NOT provider-status vocabulary, so
 * it deliberately does not live beside the rate-limit status sets in core.
 */
export type UsageExhaustionBinding = "weekly" | "session";

/**
 * The full set of rate-limit reasons the proxy may persist, as a runtime tuple.
 * {@link RateLimitReason} is DERIVED from it so the union and the API validator
 * ({@link isRateLimitReason}) can never drift — previously the validator was a
 * hand-maintained `Set` that silently nulled reasons it had not been taught.
 */
export const RATE_LIMIT_REASONS = [
	"upstream_429_with_reset",
	"upstream_429_no_reset_probe_cooldown",
	"model_fallback_429",
	"all_models_exhausted_429",
	/** Anthropic 529 overloaded_error with a Retry-After reset time. */
	"upstream_529_overloaded_with_reset",
	/** Anthropic 529 overloaded_error with no Retry-After header; probe cooldown applied. */
	"upstream_529_overloaded_no_reset",
	/** Anthropic 429 with `overage-disabled-reason: out_of_credits` — credits/overage
	 *  depleted; a long cooldown (≥1h, or until window reset) is applied instead of
	 *  the short no-reset probe loop. */
	"out_of_credits",
	/** Anthropic organization disabled OAuth/Claude Code access. Not quota-derived. */
	"org_permission_denied",
	/** Anthropic 429 for a model family whose weekly quota is exhausted while the
	 *  account still has unified 5h/7d headroom. Recorded when the reactive
	 *  safety net fails the request over WITHOUT an account-wide cooldown, so the
	 *  account stays available for other families (family-scoped rate limiting). */
	"family_weekly_exhausted_429",
	/** Anthropic 429 on an account whose ACCOUNT-WIDE weekly window is spent
	 *  (fresh usage evidence). The cooldown is the usual `extractCooldownUntil`
	 *  deadline; what changes is that the reason names the real cause and the
	 *  transparent burst-retry hold is skipped — re-probing the same spent window
	 *  only burns latency. (The account can still come back before the deadline if
	 *  polling observes the window recovered — see the capacity-restored path.) */
	"weekly_exhausted_429",
	/** Anthropic 429 while the account's 5-hour session window is spent (>= 100%
	 *  with a future reset, confirmed from FRESH usage data). Sibling of
	 *  `weekly_exhausted_429`; both are quota-derived BY CONSTRUCTION because the
	 *  proxy read the window itself rather than inferring the cause from headers. */
	"session_exhausted_429",
] as const;

/** Why an account was last marked rate-limited. Derived from {@link RATE_LIMIT_REASONS}. */
export type RateLimitReason = (typeof RATE_LIMIT_REASONS)[number];

/** Runtime validator for a stored rate-limit reason string. */
export function isRateLimitReason(value: string): value is RateLimitReason {
	return (RATE_LIMIT_REASONS as readonly string[]).includes(value);
}

/**
 * The cooldown reasons that are QUOTA-DERIVED BY CONSTRUCTION: the proxy read
 * the account-wide window at >= 100% from fresh usage data, or an explicit
 * rejecting 5h/7d claim on a trusted Anthropic 429. The cause is observed
 * from that window itself, never inferred from a summary retry-after. Only these
 * reasons may be released early by
 * the usage poller's capacity-restored path — the evidence that would clear them
 * (the same windows, now below 100%) is the exact evidence that created them.
 *
 * Everything else is excluded, each for its own reason:
 *  - `upstream_429_with_reset` — NOT quota provenance: `parseRateLimit`
 *    synthesizes `now + 60s` for a bare 429, so a per-IP burst inherits it.
 *    Releasing a burst cooldown on account-quota evidence re-storms it.
 *  - `model_fallback_429`, `all_models_exhausted_429` — ambiguous cause.
 *  - `upstream_429_no_reset_probe_cooldown` — no reset header at all; cause
 *    unknown.
 *  - `upstream_529_overloaded_with_reset` / `_no_reset` — provider overload, not
 *    an account quota.
 *  - `out_of_credits` — a billing floor that must expire on its own or clear on
 *    a real successful request; account-wide usage excludes `extra_usage`, so it
 *    can legitimately read < 100% while credits are still depleted.
 *  - `family_weekly_exhausted_429` — never applies an account-wide cooldown.
 *  - `org_permission_denied` — usage headroom does not prove Claude Code access.
 *  - `null` — a legacy row is not evidence.
 */
export const QUOTA_DERIVED_RATE_LIMIT_REASONS = [
	"weekly_exhausted_429",
	"session_exhausted_429",
] as const satisfies readonly RateLimitReason[];

/** A cooldown reason that is quota-derived by construction. */
export type QuotaDerivedRateLimitReason =
	(typeof QUOTA_DERIVED_RATE_LIMIT_REASONS)[number];

/**
 * Runtime membership test for {@link QUOTA_DERIVED_RATE_LIMIT_REASONS}. Accepts
 * `null`/`undefined` (a missing reason is never eligible) so callers can pass a
 * stored column value straight through.
 */
export function isQuotaDerivedRateLimitReason(
	value: string | null | undefined,
): value is QuotaDerivedRateLimitReason {
	if (value == null) return false;
	return (QUOTA_DERIVED_RATE_LIMIT_REASONS as readonly string[]).includes(
		value,
	);
}

/**
 * An operator-set cap on an account's observed utilization, per window. The
 * proxy stops starting new work on the account once a window reaches its
 * ceiling. Null means no ceiling on that window; a set value is an integer in
 * {@link USAGE_CEILING_MIN_PCT}..{@link USAGE_CEILING_MAX_PCT}.
 *
 * The weekly ceiling caps every weekly window: the account-wide one, the
 * OAuth-apps one and each per-family scoped one.
 */
export interface UsageCeilings {
	fiveHourPct: number | null;
	weeklyPct: number | null;
}

/** An account's ceilings, as {@link UsageCeilings}. */
export function usageCeilingsOf(account: {
	usage_ceiling_5h_pct?: number | null;
	usage_ceiling_weekly_pct?: number | null;
}): UsageCeilings {
	// A partial account object without the columns has no ceiling.
	return {
		fiveHourPct: account.usage_ceiling_5h_pct ?? null,
		weeklyPct: account.usage_ceiling_weekly_pct ?? null,
	};
}

export const USAGE_CEILING_MIN_PCT = 1;
export const USAGE_CEILING_MAX_PCT = 99;

/**
 * A window that holds an account at its usage ceiling: at or over it, or
 * ceilinged with no usable reading (`usage_unknown`).
 */
export interface UsageCeilingHold {
	axis: "five_hour" | "weekly" | "weekly_oauth_apps" | "weekly_scoped";
	/** The model family of a `weekly_scoped` window; null otherwise. */
	family: string | null;
	reason: "at_ceiling" | "usage_unknown";
	ceilingPct: number | null;
	/** The reading that reached the ceiling; null for `usage_unknown`. */
	utilizationPct: number | null;
	/** Timestamp (ms) the window resets; null when undated. */
	resetAt: number | null;
}

/**
 * Which ceilings this account's usage evidence can enforce. A false axis on a
 * tracked account is a window the account verifiably lacks (Codex or Ultra
 * 5h); an untracked account has every axis false.
 */
export interface UsageCeilingCapabilities {
	fiveHour: boolean;
	weekly: boolean;
	/**
	 * Whether anything reads this account's usage. False without an OAuth
	 * sign-in or key, on an endpoint with no usage read, and on providers
	 * without one; signing in again or moving back to a tracked endpoint can
	 * make it true.
	 */
	usageTracked: boolean;
}

// Usage data types for Anthropic accounts
export interface UsageWindowData {
	utilization: number | null;
	resets_at: string | null;
}

export interface AnthropicLimitEntry {
	kind: string;
	group: string;
	percent: number | null;
	resets_at: string | null;
	scope: {
		model?: { id: string | null; display_name: string | null } | null;
		surface?: string | null;
	} | null;
	is_active: boolean;
}

export interface AnthropicUsageData {
	// `null` means the window does not exist (Codex retired its rolling 5h
	// window); a real object (even at 0% with a null reset) means a live window
	// at that utilization — Anthropic still emits `{utilization:0, resets_at:null}`
	// for an idle-but-real 5h window and must keep its card.
	five_hour?: UsageWindowData | null;
	seven_day?: UsageWindowData;
	seven_day_oauth_apps?: UsageWindowData;
	seven_day_opus?: UsageWindowData;
	seven_day_sonnet?: UsageWindowData;
	limits?: AnthropicLimitEntry[];
}

// Usage data types for Zai accounts
export interface ZaiUsageWindow {
	used: number;
	remaining: number;
	/** 0-100, as the API reports it or derived from its totals; null when unknown. */
	percentage: number | null;
	resetAt: number | null; // Unix timestamp in milliseconds
	type: string;
}

export interface ZaiUsageData {
	time_limit: ZaiUsageWindow | null;
	/** Five-hour token quota. */
	tokens_limit: ZaiUsageWindow | null;
	/** Weekly token quota; absent in cached readings from older releases. */
	tokens_limit_weekly?: ZaiUsageWindow | null;
}

// Usage data types for Kilo accounts
export interface KiloUsageData {
	remainingUsd: number; // Remaining credits in USD
	microdollarsUsed: number;
	totalMicrodollarsAcquired: number;
	utilizationPercent: number; // 0-100
}

// Usage data types for Alibaba Coding Plan accounts
export interface AlibabaCodingPlanQuotaWindow {
	used: number;
	total: number;
	percentUsed: number; // 0-100
	resetAt: number | null; // Unix timestamp in milliseconds
}

export interface AlibabaCodingPlanUsageData {
	five_hour: AlibabaCodingPlanQuotaWindow;
	weekly: AlibabaCodingPlanQuotaWindow;
	monthly: AlibabaCodingPlanQuotaWindow;
	planName: string | null;
	status: string | null;
	remainingDays: number | null;
}

// Usage data for grok-subscription (SuperGrok / X Premium) accounts.
/**
 * A paid Grok plan draws Chat, Imagine, Voice, Build and API from ONE weekly
 * pool, reported as a percentage — so there is no session window here, and
 * deliberately no `five_hour` key: several consumers sniff usage shapes by key
 * presence rather than by discriminant (`usage-throttling.ts`,
 * `usage-window-extract.ts`) and would read one as an Anthropic-style window.
 * The `kind` discriminant is what those consumers should match on instead.
 */
export interface GrokSubscriptionUsageData {
	kind: "grok-subscription";
	/**
	 * Weekly pool utilization percent (0-100), or null for UNKNOWN.
	 *
	 * Null is NOT zero. The parser reads an absent `creditUsagePercent` as 0
	 * only inside a period that is running now; every other unreadable case is
	 * null, because a fabricated 0% reads as actionable headroom and could
	 * release a cooldown on an account that is in fact exhausted.
	 */
	weeklyUtilization: number | null;
	/** ms-epoch of `currentPeriod.end`: when the weekly pool refills. */
	weeklyResetAt: number;
	/** ms-epoch of `currentPeriod.start`; null when the payload omits it. */
	weeklyPeriodStartAt: number | null;
	/** `onDemandCap.val`, in cents. Null when the payload omits the wrapper. */
	onDemandCapCents: number | null;
	/** `onDemandUsed.val`, in cents. Null when the payload omits the wrapper. */
	onDemandUsedCents: number | null;
	/** `prepaidBalance.val`, in cents. Null when the payload omits the wrapper. */
	prepaidBalanceCents: number | null;
}

// Combined usage data type that supports all providers
/**
 * Devin's `PlanStatus.gracePeriodStatus`, lowercased. Captured and DISPLAYED
 * only: the enum's semantics are undocumented and no public consumer branches
 * on it, so it must never drive a pause or a routing decision.
 */
export type DevinGracePeriodStatus = "none" | "active" | "expired";

export interface DevinUsageData {
	kind: "devin";
	quotaBased: boolean;
	daily: { utilization: number; resetAt: number | null } | null;
	weekly: { utilization: number; resetAt: number | null } | null;
	planName: string | null;
	email: string | null;
	accountId: string | null;
	/** Organization metadata from DevinPlanInfo; optional for older snapshots. */
	organizationId?: string | null;
	organizationName?: string | null;
	canUseCli: boolean | null;
	overageBalanceUsd: number;
	includedCreditsRemaining: number | null;
	/**
	 * ms-epoch of `PlanStatus.planStart`; optional for older snapshots, null
	 * when the message omits it (a free account reports neither plan bound).
	 */
	planStartMs?: number | null;
	/**
	 * ms-epoch of `PlanStatus.planEnd` — a recurring billing-cycle END, not an
	 * expiry. Trial end (`UserStatus.windsurfProTrialEndTime`) and lapse
	 * (`gracePeriodStatus`) are separate fields in the same message.
	 */
	planEndMs?: number | null;
	gracePeriodStatus?: DevinGracePeriodStatus | null;
	/** ms-epoch of `PlanStatus.gracePeriodEnd`; null when no grace period runs. */
	gracePeriodEndMs?: number | null;
}

export type FullUsageData =
	| DevinUsageData
	| AnthropicUsageData
	| ZaiUsageData
	| KiloUsageData
	| AlibabaCodingPlanUsageData
	| GrokSubscriptionUsageData;

/**
 * Normalized account profile identity, resolved from provider token claims
 * and/or profile endpoints. Every field is nullable — an account may expose
 * only some of these (or none, before capture). Used to label accounts by their
 * real upstream identity and to detect duplicate logins.
 */
export interface AccountIdentity {
	externalAccountId: string | null;
	email: string | null;
	organizationName: string | null;
	/**
	 * Anthropic `organization.uuid`, the path segment of the banked-reset claim
	 * URL. OPTIONAL because only Anthropic payloads carry it.
	 */
	organizationUuid?: string | null;
	planTier: string | null;
	/**
	 * Anthropic rate-limit multiplier token (e.g. "20x", "5x", "1x") derived from
	 * `organization.rate_limit_tier`. Captured as a SEPARATE field from planTier
	 * so an ~8h token-refresh envelope that lacks it writes null → COALESCE
	 * preserves the profile-captured value. Always null for Codex (no such
	 * concept).
	 */
	rateLimitTier: string | null;
	/**
	 * Upstream subscription state (e.g. "active", "canceled"). OPTIONAL because
	 * only the Anthropic profile endpoint reports it; every other producer omits
	 * the field rather than asserting a null it cannot observe.
	 */
	subscriptionStatus?: string | null;
	/**
	 * ms-epoch when the upstream subscription STARTED. Not a renewal date and not
	 * a period end — the profile payload carries neither; see
	 * `renewal_anchor_source` on the account row for how it is used.
	 */
	subscriptionStartedAt?: number | null;
	/** True only when the Anthropic profile reported canceled + claude_free + no billing. */
	anthropicSubscriptionExpired?: boolean;
}

/**
 * What a provider reported about the CURRENT subscription period, as the
 * account row stores it. Every field is stated by each capture — an omitted
 * value CLEARS the column, because a provider dropping a grace-period end is
 * how a lapsed grace period is reported.
 */
export interface AccountSubscriptionState {
	/** ms-epoch end of the reported current period; null when unreported. */
	endsAtMs: number | null;
	/** null = the provider did not report renewal intent; false = it reported none. */
	willRenew: boolean | null;
	/** ms-epoch end of a provider grace period; null when none is running. */
	graceEndsAtMs: number | null;
	/** ms of this capture ATTEMPT, success or failure. */
	checkedAtMs: number;
}

// Database row types that match the actual database schema
export interface AccountRow {
	id: string;
	name: string;
	provider: string | null;
	api_key: string | null;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
	created_at: number;
	last_used: number | null;
	request_count: number;
	total_requests: number;
	rate_limited_until?: number | null;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	consecutive_rate_limits?: number | null;
	session_start?: number | null;
	session_request_count?: number;
	paused?: boolean | number | null;
	disabled?: boolean | number | null;
	rate_limit_reset?: number | null;
	rate_limit_status?: string | null;
	rate_limit_remaining?: number | null;
	priority?: number;
	auto_fallback_enabled?: boolean | number | null;
	auto_refresh_enabled?: boolean | number | null;
	auto_pause_on_overage_enabled?: boolean | number | null;
	peak_hours_pause_enabled?: boolean | number | null;
	codex_auto_apply_reset_credits_enabled?: boolean | number | null;
	codex_auto_apply_reset_on_weekly_limit_enabled?: boolean | number | null;
	codex_fast_mode_enabled?: boolean | number | null;
	voice_enabled?: boolean | number | null;
	anthropic_auto_apply_banked_resets_enabled?: boolean | number | null;
	anthropic_auto_apply_banked_reset_on_weekly_limit_enabled?:
		| boolean
		| number
		| null;
	custom_endpoint?: string | null;
	billing_type?: string | null; // Per-account billing override
	pause_reason?: string | null; // null=not paused, 'manual'=user paused, 'failure_threshold'=auto-refresh failures, 'overage'=billing overage, 'oauth_invalid_grant'=OAuth refresh token rejected (needs reauth)
	notes?: string | null; // Free-text per-account operator notes
	usage_ceiling_5h_pct?: number | null;
	usage_ceiling_weekly_pct?: number | null;
	refresh_token_issued_at?: number | null; // Timestamp when the current refresh token was issued (updated on each token refresh)
	refresh_token_expires_at?: number | null; // When the current refresh token stops being accepted; null=provider reports no deadline (unknown, not distant)
	renewal_anchor?: string | null; // Original subscription renewal anchor date (YYYY-MM-DD); null=renewal tracking off
	renewal_anchor_source?: string | null; // 'manual'=operator-entered, 'derived'=seeded from the provider's subscription start; null=never set either way
	renewal_cadence?: string | null; // 'monthly' | 'yearly' | 'none'; null when no anchor
	renewal_price_usd_micros?: number | null; // Subscription price in USD micros (1 USD = 1_000_000); null=no price configured
	renewal_price_source?: string | null; // 'manual'=operator-entered, 'derived'=list price looked up from the plan tier; null=never set either way
	renewal_auto_start_date?: string | null; // Lower bound (YYYY-MM-DD) for auto-recorded payments; due dates before it are never backfilled
	identity_external_id?: string | null; // Provider-side account/user id captured from token claims or profile endpoint
	identity_email?: string | null; // Account email captured from token claims or profile endpoint
	identity_organization_name?: string | null; // Organization/workspace name captured from profile
	identity_organization_uuid?: string | null; // Anthropic organization.uuid; path segment of the banked-reset claim URL
	identity_plan_tier?: string | null; // Plan tier captured from profile (e.g. "pro", "max")
	identity_rate_limit_tier?: string | null; // Anthropic rate-limit multiplier token (e.g. "20x", "5x"); null for Codex
	identity_subscription_status?: string | null; // Upstream subscription state (e.g. "active", "canceled"); Anthropic profile only
	identity_subscription_started_at?: number | null; // ms-epoch the upstream subscription started; NOT a renewal or expiry date
	identity_subscription_ends_at?: number | null; // ms-epoch END of the provider-reported current period (Codex active_until, Devin planEnd); never set for Anthropic
	identity_subscription_will_renew?: number | null; // 1/0/null; null=not reported, distinct from 0 (reported as not renewing)
	identity_subscription_grace_ends_at?: number | null; // ms-epoch end of a provider grace period; display only
	identity_subscription_checked_at?: number | null; // ms of the last subscription-capture ATTEMPT (success or failure); gates the capture throttle
	identity_captured_at?: number | null; // ms-epoch when identity fields were last captured/updated
	identity_profile_fetched_at?: number | null; // ms-epoch of last successful profile-endpoint fetch
}

// Domain model - used throughout the application
export interface Account {
	id: string;
	name: string;
	provider: string;
	api_key: string | null;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
	request_count: number;
	total_requests: number;
	last_used: number | null;
	created_at: number;
	rate_limited_until: number | null;
	rate_limited_reason: RateLimitReason | null;
	rate_limited_at: number | null;
	consecutive_rate_limits: number;
	session_start: number | null;
	session_request_count: number;
	/** Operator exclusion. Only an explicit enable action clears it. */
	disabled?: boolean;
	paused: boolean;
	rate_limit_reset: number | null;
	rate_limit_status: string | null;
	rate_limit_remaining: number | null;
	priority: number;
	auto_fallback_enabled: boolean;
	auto_refresh_enabled: boolean;
	auto_pause_on_overage_enabled: boolean;
	peak_hours_pause_enabled: boolean;
	codex_auto_apply_reset_credits_enabled: boolean;
	codex_auto_apply_reset_on_weekly_limit_enabled: boolean;
	codex_fast_mode_enabled: boolean;
	voice_enabled: boolean;
	anthropic_auto_apply_banked_resets_enabled: boolean;
	anthropic_auto_apply_banked_reset_on_weekly_limit_enabled: boolean;
	custom_endpoint: string | null;
	billing_type: string | null;
	pause_reason: string | null; // null=not paused, 'manual'=user paused, 'failure_threshold'=auto-refresh failures, 'overage'=billing overage, 'oauth_invalid_grant'=OAuth refresh token rejected (needs reauth)
	notes: string | null; // Free-text per-account operator notes
	usage_ceiling_5h_pct: number | null; // See UsageCeilings; null = no ceiling
	usage_ceiling_weekly_pct: number | null; // See UsageCeilings; null = no ceiling
	refresh_token_issued_at: number | null; // Timestamp when the current refresh token was issued (updated on each token refresh)
	refresh_token_expires_at: number | null; // When the current refresh token stops being accepted; null=provider reports no deadline (unknown, not distant)
	renewal_anchor: string | null; // Original subscription renewal anchor date (YYYY-MM-DD); null=renewal tracking off
	renewal_anchor_source: string | null; // 'manual'=operator-entered, 'derived'=seeded from the provider's subscription start; null=never set either way
	renewal_cadence: string | null; // 'monthly' | 'yearly' | 'none'; null when no anchor
	renewal_price_usd_micros: number | null; // Subscription price in USD micros (1 USD = 1_000_000); null=no price configured
	renewal_price_source: string | null; // 'manual'=operator-entered, 'derived'=list price looked up from the plan tier; null=never set either way
	renewal_auto_start_date: string | null; // Lower bound (YYYY-MM-DD) for auto-recorded payments; due dates before it are never backfilled
	identity_external_id: string | null; // Provider-side account/user id captured from token claims or profile endpoint
	identity_email: string | null; // Account email captured from token claims or profile endpoint
	identity_organization_name: string | null; // Organization/workspace name captured from profile
	identity_organization_uuid: string | null; // Anthropic organization.uuid; path segment of the banked-reset claim URL
	identity_plan_tier: string | null; // Plan tier captured from profile (e.g. "pro", "max")
	identity_rate_limit_tier: string | null; // Anthropic rate-limit multiplier token (e.g. "20x", "5x"); null for Codex
	identity_subscription_status: string | null; // Upstream subscription state (e.g. "active", "canceled"); Anthropic profile only
	identity_subscription_started_at: number | null; // ms-epoch the upstream subscription started; NOT a renewal or expiry date
	identity_subscription_ends_at: number | null; // ms-epoch END of the provider-reported current period (Codex active_until, Devin planEnd); never set for Anthropic
	identity_subscription_will_renew: number | null; // 1/0/null; null=not reported, distinct from 0 (reported as not renewing)
	identity_subscription_grace_ends_at: number | null; // ms-epoch end of a provider grace period; display only
	identity_subscription_checked_at: number | null; // ms of the last subscription-capture ATTEMPT (success or failure); gates the capture throttle
	identity_captured_at: number | null; // ms-epoch when identity fields were last captured/updated
	identity_profile_fetched_at: number | null; // ms-epoch of last successful profile-endpoint fetch
}

// Session statistics for 5-hour token window
export interface SessionStats {
	requests: number;
	inputTokens: number;
	cacheCreationInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
	planCostUsd: number;
	apiCostUsd: number;
}

/**
 * Last-known usage recovered from the persisted `usage_snapshots` time-series,
 * served when the live usage cache has nothing for an account (e.g. right after
 * a restart before the poller warms the cache, or when polling fails because the
 * subscription lapsed). DISPLAY-ONLY — never feeds routing, throttling, health,
 * prediction, or capacity; it exists purely so the dashboard can show a
 * last-known reading rather than a blank card.
 *
 * Each window is optional and carried independently so a fresh 5-hour reading can
 * surface even when the weekly window is absent or already rolled. The weekly
 * window stays relevant for days, so it is not age-gated; the fast-moving 5-hour
 * window is only carried while the snapshot is still fresh (see the builder in
 * `accounts.ts`).
 */
export interface StaleUsageInfo {
	fiveHour?: { utilization: number; resetIso: string };
	sevenDay?: { utilization: number; resetIso: string };
	/** When the snapshot was sampled — the "as of" timestamp shown in the UI. */
	asOfIso: string;
}

// API response type - what clients receive
export interface AccountResponse {
	id: string;
	name: string;
	provider: string;
	requestCount: number;
	totalRequests: number;
	lastUsed: string | null;
	created: string;
	/** Operator exclusion. Only an explicit enable action clears it. */
	disabled?: boolean;
	paused: boolean;
	/** Why the account is paused (e.g. "manual", "overage", "failure_threshold", "subscription_expired", "oauth_invalid_grant"); null when not paused or unknown. */
	pauseReason?: string | null;
	tokenStatus: "valid" | "expired";
	tokenExpiresAt: string | null; // ISO timestamp of token expiration
	/**
	 * ISO timestamp at which the account's OAuth REFRESH token stops being
	 * accepted, after which only a human re-auth restores the account. Distinct
	 * from {@link AccountResponse.tokenExpiresAt}, which is the access token the
	 * proxy rotates by itself every few hours.
	 *
	 * null means the provider does not report a deadline (everything except
	 * Anthropic). Unknown, not distant — never render null as "plenty of time".
	 */
	refreshTokenExpiresAt?: string | null;
	/**
	 * Back-compat display string (`<base>` or `<base> (Nm)`), derived from the
	 * same decision as {@link AccountResponse.rateLimitCause} so the two can never
	 * disagree. Prefer the structured fields in new code.
	 */
	rateLimitStatus: string;
	/** Normalized, machine-readable reason the account is (not) limited. */
	rateLimitCause: RateLimitCause;
	/** Epoch ms when `rateLimitCause` is expected to clear; null when unknown. */
	rateLimitCauseResetMs: number | null;
	/**
	 * Which account-wide window drove a `usage_exhausted` cause (a `weekly`
	 * window or the rolling 5-hour `session`); `null` for every other cause.
	 * Optional + additive, so older dashboard bundles keep working.
	 */
	rateLimitCauseBinding?: UsageExhaustionBinding | null;
	/**
	 * Raw stored provider status (`anthropic-ratelimit-unified-status`), for
	 * diagnostics — may be a value the vocabulary does not recognize.
	 */
	rateLimitProviderStatus: string | null;
	rateLimitReset: string | null;
	rateLimitRemaining: number | null;
	rateLimitedUntil: number | null;
	rateLimitedReason: RateLimitReason | null;
	rateLimitedAt: number | null;
	sessionInfo: string;
	priority: number;
	autoFallbackEnabled: boolean;
	autoRefreshEnabled: boolean;
	autoPauseOnOverageEnabled?: boolean;
	peakHoursPauseEnabled?: boolean;
	/** Codex-only: auto-consume expiring usage-limit reset credits (opt-in). */
	autoApplyResetCreditsEnabled?: boolean;
	/** Codex-only: auto-consume at the weekly limit with no usable Codex alternative; respects account pins and manual pauses (opt-in). */
	autoApplyResetOnWeeklyLimitEnabled?: boolean;
	/** Codex-only: send every request served by this account with `service_tier: "priority"`, overriding the client's tier (opt-in). */
	fastModeEnabled?: boolean;
	/** Codex-only: whether fast mode takes effect on this account's endpoint (the ChatGPT backend), whether or not it is enabled. Omitted where not computed. */
	fastModeAvailable?: boolean;
	/** Codex-only: this account may serve realtime voice sessions (opt-in). */
	voiceEnabled?: boolean;
	/** Anthropic-OAuth-only: claim a banked reset grant before it expires unused (opt-in). */
	autoApplyBankedResetsEnabled?: boolean;
	/** Anthropic-OAuth-only: claim a banked reset grant when the account hits a weekly limit it clears (opt-in). */
	autoApplyBankedResetOnWeeklyLimitEnabled?: boolean;
	customEndpoint: string | null;
	usageUtilization: number | null; // Percentage utilization (0-100) from API
	usageWindow: string | null; // Most restrictive window (e.g., "five_hour")
	usageData: FullUsageData | null; // Full usage data for Anthropic accounts
	/**
	 * Codex-only: credits state from the most recent response/stored payload.
	 * Null for non-codex or when unknown. Shape mirrors `CodexCreditsInfo` in
	 * `@clankermux/providers` — kept inline because `@clankermux/types` is a leaf
	 * package and must not depend on `providers`. Keep the two in sync.
	 */
	codexCredits?: {
		hasCredits: boolean;
		balance: number | null;
		unlimited: boolean;
		planType: string | null;
		weeklyUsedPct: number | null;
	} | null;
	/**
	 * Codex-only earned usage-limit reset metadata. `availableCount` is
	 * authoritative; `credits` may be null or shorter when the backend omits or
	 * caps detail rows. Timestamps cross the API boundary as ISO strings.
	 */
	codexRateLimitResetCredits?: {
		availableCount: number;
		credits: Array<{
			status: "available" | "redeeming" | "redeemed" | "unknown";
			expiresAt: string | null;
			title: string | null;
			description: string | null;
		}> | null;
		fetchedAt: string;
	} | null;
	/** Anthropic-OAuth-only banked-reset grants; null when never read. */
	anthropicBankedResets?: AnthropicBankedResetsInfo | null;
	staleUsage?: StaleUsageInfo | null; // Last-known weekly usage when live data is unavailable
	/**
	 * When the LIVE reading in `usageData` was sampled (ISO). Null when
	 * `usageData` did not come from the live usage cache — either there is no
	 * cached reading (then `staleUsage` may carry a persisted snapshot instead) or
	 * it was restored from the DB (Codex).
	 *
	 * The live cache is served to this endpoint non-evictively and stays served
	 * past the routing freshness TTL, so a reading may legitimately be several
	 * minutes old while polling is perfectly healthy. The dashboard annotates the
	 * live bars with this "as of" time once the reading exceeds the routing TTL,
	 * instead of pretending live data is unavailable. DISPLAY-ONLY.
	 */
	usageAsOfIso?: string | null;
	/**
	 * When each window in `usageData` that response headers fed was observed
	 * (ISO), keyed by window. Only the account-wide `five_hour` and `seven_day`
	 * windows can be header-fed; a window absent here is the poll's and is as
	 * of `usageAsOfIso`. Null when no window was header-fed. DISPLAY-ONLY.
	 */
	usageWindowAsOfIso?: Partial<
		Record<"five_hour" | "seven_day", string>
	> | null;
	prediction?: AccountUsagePrediction | null; // Server-computed regression-backed exhaustion prediction per window
	/**
	 * Last observed mid-window downward usage revision per account-wide window
	 * (a provider "gift" reset or an applied reset credit), keyed to the SAME
	 * reading this response serves. The lifetime-average projections re-anchor
	 * their elapsed time here; see `UsageBurnAnchor`. Null/absent when nothing
	 * was detected for the served window instances. DISPLAY-ONLY input.
	 */
	burnAnchors?: AccountBurnAnchors | null;
	usageRateLimitedUntil: number | null; // Timestamp (ms) until usage API 429 clears; null if not rate-limited
	usageThrottledUntil: number | null; // Timestamp (ms) until proactive usage throttling clears; null if not throttled
	usageThrottledWindows: string[]; // Exact usage windows currently being throttled
	providerOverloadKey?: string | null; // Shared upstream overload group, e.g. "anthropic-upstream"
	providerOverloadedUntil?: number | null; // Max block-until across ALL of the provider's overload buckets; null if fully routable
	/**
	 * Live overload-breaker buckets for this account's provider — one entry per
	 * open/half-open bucket; closed buckets are omitted. `family` is null for the
	 * provider-wide bucket that gates every family, otherwise a model family
	 * (e.g. "haiku"). `until` is the ms-epoch block deadline while `state` is
	 * "open" and null while "half-open" (cooldown elapsed, awaiting a recovery
	 * probe); `probeActive` is true while a single-flight probe is in flight.
	 * Null when the provider's breaker is fully closed.
	 */
	providerOverload?: Array<{
		family: string | null;
		state: "open" | "half-open";
		until: number | null;
		probeActive: boolean;
	}> | null;
	hasRefreshToken: boolean; // Indicates if the account has a refresh token (OAuth account)
	billingType?: string | null;
	notes: string | null; // Free-text per-account operator notes
	usageCeilings?: UsageCeilings;
	/** Which of {@link usageCeilings} can be set. Omitted where not computed. */
	usageCeilingCapabilities?: UsageCeilingCapabilities;
	/**
	 * What holds the account at its ceilings now, as routing judges it. A
	 * scoped hold names its family and refuses only that family's requests.
	 * Empty when nothing holds it; omitted where not computed.
	 */
	usageCeilingHolds?: UsageCeilingHold[];
	renewalAnchor?: string | null;
	/**
	 * How `renewalAnchor` got its value:
	 *
	 *   "manual"   — operator-entered, including a deliberate clear.
	 *   "derived"  — seeded from the provider's reported subscription START. A
	 *                SUGGESTION: it is the start's day-of-month, which a plan
	 *                switch or a yearly plan invalidates.
	 *   "provider" — the period END the provider itself reported (Codex
	 *                `active_until`, Devin `planEnd`). An observation, re-synced
	 *                on every capture.
	 *
	 * Null when no anchor was ever set any of those ways.
	 */
	renewalAnchorSource?: "manual" | "derived" | "provider" | null;
	renewalCadence?: "monthly" | "yearly" | "none" | null;
	renewalPriceUsd?: number | null; // Subscription price in USD (API boundary speaks USD floats)
	/**
	 * Where {@link renewalPriceUsd} came from:
	 *
	 *   "manual"  — an amount the operator entered, including a clear.
	 *   "derived" — a list price looked up from the captured plan tier. An
	 *               estimate of an invoice nobody read, so it is shown with a
	 *               "~" and the payments auto-recorder books nothing from it.
	 *
	 * Null when no price was ever set either way — or when one was set before
	 * the provenance existed, which counts as the operator's and books.
	 */
	renewalPriceSource?: "manual" | "derived" | null;
	sessionStats: SessionStats | null;
	/** Distinct active-client sessions for this account in the trailing active-session
	 *  window (TIME_CONSTANTS.ACTIVE_SESSION_WINDOW_MS, 15m), keyed off
	 *  request_routing.selected_account_id. Optional/additive — an older server may
	 *  not populate it; server-computed and best-effort (defaults to 0 on repo failure). */
	activeSessionCount?: number;
	isPrimary: boolean; // True if this is the account the load balancer would pick next
	// Account profile identity (captured from provider tokens/profile endpoints).
	identityExternalId: string | null;
	identityEmail: string | null;
	identityOrganizationName: string | null;
	identityPlanTier: string | null;
	/** Anthropic rate-limit multiplier token (e.g. "20x", "5x"); null for Codex or when uncaptured. */
	identityRateLimitTier: string | null;
	/** Upstream subscription state (e.g. "active", "canceled"); null unless the provider reports one. */
	identitySubscriptionStatus: string | null;
	/** ms-epoch the upstream subscription started. A START date: no provider reports a renewal or expiry. */
	identitySubscriptionStartedAt: number | null;
	/**
	 * ms-epoch END of the provider-reported CURRENT subscription period (Codex
	 * `active_until`, Devin `planEnd`). A recurring billing-cycle end, not an
	 * expiry: a healthy account that keeps renewing rolls this forward. Null for
	 * Anthropic, which reports no period end at all.
	 */
	identitySubscriptionEndsAt: number | null;
	/**
	 * Whether the provider says the subscription will renew at
	 * `identitySubscriptionEndsAt`. NULL means NOT REPORTED, which is distinct
	 * from `false` ("reported as not renewing") — only `false` is evidence.
	 */
	identitySubscriptionWillRenew: boolean | null;
	/** ms-epoch end of a provider grace period; display only, never routes. */
	identitySubscriptionGraceEndsAt: number | null;
	/** ms of the last subscription-capture ATTEMPT, success or failure. */
	identitySubscriptionCheckedAt: number | null;
	/**
	 * The end of a subscription that will not renew, which weekly usage pacing
	 * paces against instead of the window reset. Null or absent otherwise.
	 */
	subscriptionBudgetEndMs?: number | null;
	identityCapturedAt: number | null; // ms-epoch when identity fields were last captured
	openRouterMetadata?: OpenRouterAccountMetadata | null;
	identityProfileFetchedAt: number | null; // ms-epoch of last successful profile fetch
	/** True when this account shares a provider identity (external id or email) with
	 *  another account — i.e. it is a duplicate login. Requires sibling context to
	 *  compute; a single-account mapping always reports false. */
	isDuplicateAccount: boolean;
	/** Ids of the other accounts this account duplicates (empty when not a duplicate). */
	duplicateAccountIds: string[];
}

/**
 * One logical attempt to consume an earned Codex rate-limit reset credit.
 * Callers must reuse `idempotencyKey` when retrying the same attempt.
 * This wraps an internal ChatGPT/Codex contract, not a public developer API.
 */
export interface CodexRateLimitResetCreditConsumeRequest {
	idempotencyKey: string;
	/** When omitted, OpenAI selects the next available reset credit. */
	creditId?: string | null;
	/**
	 * Set only by the auto-apply scheduler: tells the coordinator to resolve
	 * the pre-claimed ledger row (`codex_reset_credit_events.id`) instead of
	 * recording a manual event.
	 */
	autoApply?: { ledgerRowId: string };
}

export type CodexRateLimitResetCreditConsumeOutcome =
	| "reset"
	| "nothingToReset"
	| "noCredit"
	| "alreadyRedeemed";

/** Normalized response from OpenAI's reset-credit consume transport. */
export interface CodexRateLimitResetCreditConsumeResult {
	outcome: CodexRateLimitResetCreditConsumeOutcome;
	windowsReset: number;
}

/** Response returned by POST /api/accounts/:id/rate-limit-reset-credits/consume. */
export interface CodexRateLimitResetCreditConsumeResponse
	extends CodexRateLimitResetCreditConsumeResult {
	/** True for `reset` and the idempotent-success `alreadyRedeemed` outcome. */
	success: boolean;
	message: string;
	resetMetadataRefreshed: boolean;
	availableResetCount: number | null;
	localRateLimitStateCleared: boolean;
}

/**
 * Lifecycle status of a `codex_reset_credit_events` ledger row. `pending` only
 * ever appears on auto rows (a claimed-but-unresolved attempt); every other
 * value is a resolution.
 */
export type CodexResetCreditEventStatus =
	| "pending"
	| "reset"
	| "nothingToReset"
	| "noCredit"
	| "alreadyRedeemed"
	| "failed";

/** One reset-credit ledger event as served over the API boundary. */
export interface CodexResetCreditEventResponse {
	id: string;
	creditId: string | null;
	trigger: "manual" | "auto";
	/** Why an auto attempt was claimed; null on manual rows. */
	cause: "expiry" | "weekly-limit" | null;
	attemptSeq: number | null;
	status: CodexResetCreditEventStatus;
	windowsReset: number | null;
	errorMessage: string | null;
	/** ISO timestamp snapshot of the credit's expiry; null when it never expires. */
	creditExpiresAt: string | null;
	createdAt: string; // ISO
	resolvedAt: string | null; // ISO
}

/**
 * Limit windows an Anthropic banked-reset grant can clear or report on, as
 * Claude Code's `cedar_ember` program names them. Anything else on the wire is
 * filtered out.
 */
export const ANTHROPIC_BANKED_RESET_WINDOWS = [
	"five_hour",
	"seven_day",
	"seven_day_overage_included",
	"seven_day_opus",
	"seven_day_sonnet",
	"seven_day_cowork",
	"seven_day_omelette",
	"seven_day_oauth_apps",
] as const;

export type AnthropicBankedResetWindow =
	(typeof ANTHROPIC_BANKED_RESET_WINDOWS)[number];

/** Why an account cannot use banked resets. An unrecognised value reads as `unknown`. */
export const ANTHROPIC_BANKED_RESET_INELIGIBLE_REASONS = [
	"config_off",
	"tier",
	"seat",
	"mobile",
	"surface",
	"cli_version",
	"no_grant",
	"tenure",
	"other_experiment",
	"unavailable",
	"unknown",
] as const;

export type AnthropicBankedResetIneligibleReason =
	(typeof ANTHROPIC_BANKED_RESET_INELIGIBLE_REASONS)[number];

/** `reason` on a claim response. An unrecognised value reads as `unknown`. */
export const ANTHROPIC_BANKED_RESET_CLAIM_REASONS = [
	...ANTHROPIC_BANKED_RESET_INELIGIBLE_REASONS,
	"paused",
	"expired",
	"unknown_grant",
	"not_next_grant",
	"grant_id_required",
	"not_limited",
	"already_used",
	"cooldown",
	"stamp_indeterminate",
	"reset_unconfirmed",
] as const;

export type AnthropicBankedResetClaimReason =
	(typeof ANTHROPIC_BANKED_RESET_CLAIM_REASONS)[number];

/** One banked-reset grant: N resets, a use-by date, and the windows it refills. */
export interface AnthropicBankedResetGrant {
	id: string;
	label: string | null;
	resetsTotal: number;
	resetsLeft: number;
	/** ms epoch; null when unreported. */
	startsAt: number | null;
	/** ms epoch use-by date; null when unreported. */
	endsAt: number | null;
	clears: AnthropicBankedResetWindow[];
	paused: boolean;
	usableNow: boolean;
	/** Claimable only while a window in `clears` is exhausted (`not_limited` otherwise). */
	useRequiresLimit: boolean;
	/** Integer 0..100 per known window; windows the server omitted are absent. */
	percentUsed: Partial<Record<AnthropicBankedResetWindow, number>>;
	blocking: AnthropicBankedResetWindow[];
}

/** The `cedar_ember` block of the OAuth usage response. */
export interface AnthropicBankedResetStatus {
	eligible: boolean;
	ineligibleReason: AnthropicBankedResetIneligibleReason | null;
	atLimit: boolean | null;
	exhausted: AnthropicBankedResetWindow[];
	grants: AnthropicBankedResetGrant[];
	/** The only claimable grant; null unless it names a grant in `grants`. */
	nextGrantId: string | null;
	/** ms epoch */
	weeklyResetsAt: number | null;
	/** ms epoch before which the server refuses a claim with `cooldown`. */
	cooldownUntil: number | null;
}

/** What the server answered to a claim. An unrecognised `result` reads as `unavailable`. */
export type AnthropicBankedResetClaimServerResult =
	| "reset"
	| "already_used"
	| "not_limited"
	| "cooldown"
	| "ineligible"
	| "unavailable";

/**
 * A claim that got no usable answer: a 429, a 401/403, or any other non-2xx,
 * network failure, timeout or unparseable body (`error`).
 */
export type AnthropicBankedResetClaimTransportResult =
	| "rate_limited"
	| "auth_error"
	| "error";

export interface AnthropicBankedResetClaimResult {
	result:
		| AnthropicBankedResetClaimServerResult
		| AnthropicBankedResetClaimTransportResult;
	reason: AnthropicBankedResetClaimReason | null;
	resetsLeft: number | null;
	cleared: AnthropicBankedResetWindow[];
	/** ms epoch */
	weeklyResetsAt: number | null;
	/** ms epoch */
	cooldownUntil: number | null;
	/** HTTP status received; null when no response arrived or no request was made. */
	httpStatus: number | null;
	/** From `Retry-After` on a 429; null otherwise. */
	retryAfterMs: number | null;
	/** Set on transport results. */
	errorMessage: string | null;
}

/**
 * How long after its ledger row opened a banked-reset claim is replayed under
 * the same request id. Claude Code mints a new id 10 minutes after the first
 * unconfirmed POST; a replay the server no longer deduplicates could spend a
 * second reset, so a claim still unconfirmed then is given up.
 */
export const ANTHROPIC_BANKED_RESET_REPLAY_WINDOW_MS = 10 * 60_000;

/**
 * Lifecycle status of an `anthropic_banked_reset_events` ledger row. Every
 * claim is written `pending` before its POST; the rest are resolutions, with
 * `failed` for a claim never sent (`not_sent`) or still unconfirmed when its
 * replay window closed (`unconfirmed`).
 */
export type AnthropicBankedResetEventStatus =
	| "pending"
	| "reset"
	| "already_used"
	| "not_limited"
	| "cooldown"
	| "ineligible"
	| "unavailable"
	| "failed";

/**
 * One logical claim of an Anthropic banked reset. Retries of the same claim
 * must reuse `requestId`; a request id already bound to another grant is
 * rejected.
 */
export interface AnthropicBankedResetClaimRequest {
	grantId: string;
	requestId: string;
	/**
	 * Set only by the auto-apply scheduler: resolve this pre-claimed ledger row
	 * (`anthropic_banked_reset_events.id`). `replay` marks a row that was
	 * already pending before this dispatch, so an earlier POST may have landed.
	 */
	autoApply?: {
		ledgerRowId: string;
		cause: "expiry" | "weekly-limit";
		replay: boolean;
	};
}

/** An account's banked-reset status as served in the accounts list. */
export interface AnthropicBankedResetsInfo {
	eligible: boolean;
	ineligibleReason: AnthropicBankedResetIneligibleReason | null;
	/** Windows the server reports at their limit. */
	exhausted: AnthropicBankedResetWindow[];
	cooldownUntil: string | null; // ISO
	weeklyResetsAt: string | null; // ISO
	nextGrantId: string | null;
	grants: Array<{
		id: string;
		label: string | null;
		resetsLeft: number;
		resetsTotal: number;
		endsAt: string | null; // ISO
		startsAt: string | null; // ISO
		clears: AnthropicBankedResetWindow[];
		paused: boolean;
		usableNow: boolean;
		useRequiresLimit: boolean;
		/** The only grant a claim may name. */
		isNext: boolean;
	}>;
	resetsLeftTotal: number;
	fetchedAt: string; // ISO
}

/** Response of POST /api/accounts/:id/banked-resets/claim. */
export interface AnthropicBankedResetClaimResponse {
	/**
	 * True when the limits were restored: the row resolved `reset`, or this
	 * call's replay was answered `already_used` because an earlier POST landed.
	 */
	success: boolean;
	message: string;
	eventId: string;
	/** The ledger row's status after this call; `pending` means retry with the same requestId. */
	status: AnthropicBankedResetEventStatus;
	/** What the server or transport answered; null when a resolved row was returned without a new request. */
	result: AnthropicBankedResetClaimResult["result"] | null;
	/**
	 * `not_sent` on a claim refused before its request was ever sent,
	 * `unconfirmed` on one given up when its replay window closed.
	 */
	reason: string | null;
	/** The ledger row's recorded error, e.g. why a claim was not sent. */
	errorMessage?: string | null;
	resetsLeft: number | null;
	cleared: AnthropicBankedResetWindow[];
	cooldownUntil: string | null; // ISO
	/** When a pending claim may be retried; null once resolved. */
	nextAttemptAt: string | null; // ISO
	/** Until when a pending claim may be retried with its request id; null once resolved. */
	replayUntil: string | null; // ISO
	/** Whether the banked-reset status was re-read after a restoring claim. */
	statusRefreshed: boolean;
}

/** One banked-reset ledger event as served over the API boundary. */
export interface AnthropicBankedResetEventResponse {
	id: string;
	grantId: string;
	trigger: "manual" | "auto";
	/** Why an auto attempt was claimed; null on manual rows. */
	cause: "expiry" | "weekly-limit" | null;
	attemptSeq: number | null;
	status: AnthropicBankedResetEventStatus;
	reason: string | null;
	cleared: AnthropicBankedResetWindow[];
	resetsLeft: number | null;
	errorMessage: string | null;
	grantEndsAt: string | null; // ISO
	nextAttemptAt: string | null; // ISO
	createdAt: string; // ISO
	resolvedAt: string | null; // ISO
	/**
	 * Present only on a pending manual claim, so the dashboard can retry it
	 * with the same request id after a reload.
	 */
	requestId?: string;
}

// UI display type - used in CLI and web dashboard
export interface AccountDisplay {
	id: string;
	name: string;
	provider: string;
	created: Date;
	lastUsed: Date | null;
	requestCount: number;
	totalRequests: number;
	tokenStatus: "valid" | "expired";
	rateLimitStatus: string;
	sessionInfo: string;
	/** Operator exclusion. Only an explicit enable action clears it. */
	disabled?: boolean;
	paused: boolean;
	rate_limited_until?: number | null;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
	session_start?: number | null;
	session_request_count?: number;
	access_token?: string | null;
	priority: number;
	autoFallbackEnabled: boolean;
	autoRefreshEnabled: boolean;
}

// CLI list item type
export interface AccountListItem {
	id: string;
	name: string;
	provider: string;
	created: Date;
	lastUsed: Date | null;
	requestCount: number;
	totalRequests: number;
	/** Operator exclusion. Only an explicit enable action clears it. */
	disabled?: boolean;
	paused: boolean;
	tokenStatus: "valid" | "expired";
	rateLimitStatus: string;
	sessionInfo: string;
	rate_limited_reason?: RateLimitReason | null;
	rate_limited_at?: number | null;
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
		| "ollama"
		| "ollama-cloud"
		| "grok"
		| "mimo"
		| "grok-subscription";
	priority: number;
	autoFallbackEnabled: boolean;
	autoRefreshEnabled: boolean;
	customEndpoint?: string | null;
}

// Account creation types
export interface AddAccountOptions {
	name: string;
	mode?:
		| "claude-oauth"
		| "console"
		| "zai"
		| "minimax"
		| "anthropic-compatible"
		| "openai-compatible"
		| "openrouter";
	priority?: number;
	customEndpoint?: string;
}

export interface AccountDeleteRequest {
	confirm: string;
}

// Helper coercions for database rows (normalizes SQLite integer/text values)
function toNum(v: unknown): number {
	return Number(v) || 0;
}
/** NULL stays null and a stored 0 stays 0, unlike {@link toNumOrNull}. */
function toPercentOrNull(v: unknown): number | null {
	if (v == null) return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

function toNumOrNull(v: unknown): number | null {
	const n = Number(v);
	return Number.isFinite(n) && n !== 0 ? n : v != null && v !== 0 ? n : null;
}
/**
 * SQLite tri-state INTEGER flag → boolean. NULL stays NULL: on a subscription
 * column it means the provider did not report the flag at all, which is a
 * different fact from a reported `0`.
 *
 *   1 → true · 0 → false · null/undefined → null
 */
function toNullableBoolean(v: unknown): boolean | null {
	return v == null ? null : Number(v) === 1;
}
/**
 * SQLite tri-state INTEGER flag → `1`/`0`/null, keeping the row's own shape.
 *
 *   1 → 1 · 0 → 0 · null/undefined → null
 *
 * `toNumOrNull` cannot carry this column: it folds 0 into null, which is right
 * for the ms-epoch columns it was written for and wrong here, where 0 is
 * "reported as not renewing" and null is "not reported".
 */
function toFlagOrNull(v: unknown): number | null {
	return v == null ? null : Number(v) === 1 ? 1 : 0;
}

// Type mappers
export function toAccount(row: AccountRow): Account {
	return {
		id: row.id,
		name: row.name,
		provider: row.provider || "anthropic",
		api_key: row.api_key,
		refresh_token: row.refresh_token,
		access_token: row.access_token,
		expires_at: toNumOrNull(row.expires_at),
		created_at: toNum(row.created_at),
		last_used: toNumOrNull(row.last_used),
		request_count: toNum(row.request_count),
		total_requests: toNum(row.total_requests),
		rate_limited_until: toNumOrNull(row.rate_limited_until),
		rate_limited_reason: row.rate_limited_reason ?? null,
		rate_limited_at: toNumOrNull(row.rate_limited_at),
		consecutive_rate_limits: toNum(row.consecutive_rate_limits),
		session_start: toNumOrNull(row.session_start),
		session_request_count: toNum(row.session_request_count),
		paused: !!row.paused,
		disabled: !!row.disabled,
		rate_limit_reset: toNumOrNull(row.rate_limit_reset),
		rate_limit_status: row.rate_limit_status || null,
		rate_limit_remaining: toNumOrNull(row.rate_limit_remaining),
		priority: toNum(row.priority),
		auto_fallback_enabled: !!row.auto_fallback_enabled,
		auto_refresh_enabled: !!row.auto_refresh_enabled,
		auto_pause_on_overage_enabled: !!row.auto_pause_on_overage_enabled,
		peak_hours_pause_enabled: !!row.peak_hours_pause_enabled,
		codex_auto_apply_reset_credits_enabled:
			!!row.codex_auto_apply_reset_credits_enabled,
		codex_auto_apply_reset_on_weekly_limit_enabled:
			!!row.codex_auto_apply_reset_on_weekly_limit_enabled,
		codex_fast_mode_enabled: !!row.codex_fast_mode_enabled,
		voice_enabled: !!row.voice_enabled,
		anthropic_auto_apply_banked_resets_enabled:
			!!row.anthropic_auto_apply_banked_resets_enabled,
		anthropic_auto_apply_banked_reset_on_weekly_limit_enabled:
			!!row.anthropic_auto_apply_banked_reset_on_weekly_limit_enabled,
		custom_endpoint: row.custom_endpoint || null,
		billing_type: row.billing_type || null,
		pause_reason: row.pause_reason || null,
		notes: row.notes || null,
		usage_ceiling_5h_pct: toPercentOrNull(row.usage_ceiling_5h_pct),
		usage_ceiling_weekly_pct: toPercentOrNull(row.usage_ceiling_weekly_pct),
		refresh_token_issued_at: toNumOrNull(row.refresh_token_issued_at),
		refresh_token_expires_at: toNumOrNull(row.refresh_token_expires_at),
		renewal_anchor: row.renewal_anchor || null,
		renewal_anchor_source: row.renewal_anchor_source || null,
		renewal_cadence: row.renewal_cadence || null,
		renewal_price_usd_micros: toNumOrNull(row.renewal_price_usd_micros),
		renewal_price_source: row.renewal_price_source || null,
		renewal_auto_start_date: row.renewal_auto_start_date || null,
		identity_external_id: row.identity_external_id ?? null,
		identity_email: row.identity_email ?? null,
		identity_organization_name: row.identity_organization_name ?? null,
		identity_organization_uuid: row.identity_organization_uuid ?? null,
		identity_plan_tier: row.identity_plan_tier ?? null,
		identity_rate_limit_tier: row.identity_rate_limit_tier ?? null,
		identity_subscription_status: row.identity_subscription_status ?? null,
		identity_subscription_started_at: toNumOrNull(
			row.identity_subscription_started_at,
		),
		identity_subscription_ends_at: toNumOrNull(
			row.identity_subscription_ends_at,
		),
		identity_subscription_will_renew: toFlagOrNull(
			row.identity_subscription_will_renew,
		),
		identity_subscription_grace_ends_at: toNumOrNull(
			row.identity_subscription_grace_ends_at,
		),
		identity_subscription_checked_at: toNumOrNull(
			row.identity_subscription_checked_at,
		),
		identity_captured_at: toNumOrNull(row.identity_captured_at),
		identity_profile_fetched_at: toNumOrNull(row.identity_profile_fetched_at),
	};
}

export function toAccountResponse(account: Account): AccountResponse {
	const tokenStatus = account.access_token ? "valid" : "expired";
	const isRateLimited =
		account.rate_limited_until && account.rate_limited_until > Date.now();
	const rateLimitStatus =
		isRateLimited && account.rate_limited_until
			? `Rate limited until ${new Date(account.rate_limited_until).toLocaleString()}`
			: "OK";

	const sessionInfo = account.session_start
		? `Session: ${account.session_request_count} requests`
		: "No active session";

	return {
		id: account.id,
		name: account.name,
		provider: account.provider,
		requestCount: account.request_count,
		totalRequests: account.total_requests,
		lastUsed: account.last_used
			? new Date(account.last_used).toISOString()
			: null,
		created: new Date(account.created_at).toISOString(),
		paused: account.paused,
		disabled: !!account.disabled,
		tokenStatus,
		tokenExpiresAt: account.expires_at
			? new Date(account.expires_at).toISOString()
			: null,
		refreshTokenExpiresAt: account.refresh_token_expires_at
			? new Date(account.refresh_token_expires_at).toISOString()
			: null,
		rateLimitStatus,
		// Minimal honest projection: this mapper has no usage data, so it can only
		// see the proxy's own lock. `/api/accounts` resolves the full cause (weekly
		// exhaustion, provider status) via `resolveRateLimitPresentation`.
		rateLimitCause: isRateLimited ? "rate_limited" : "ok",
		rateLimitCauseResetMs: isRateLimited
			? (account.rate_limited_until ?? null)
			: null,
		rateLimitProviderStatus: account.rate_limit_status ?? null,
		rateLimitReset: account.rate_limit_reset
			? new Date(account.rate_limit_reset).toISOString()
			: null,
		rateLimitRemaining: account.rate_limit_remaining,
		rateLimitedUntil: account.rate_limited_until || null,
		rateLimitedReason: account.rate_limited_reason ?? null,
		rateLimitedAt: account.rate_limited_at ?? null,
		sessionInfo,
		priority: account.priority,
		autoFallbackEnabled: account.auto_fallback_enabled,
		autoRefreshEnabled: account.auto_refresh_enabled,
		autoPauseOnOverageEnabled: account.auto_pause_on_overage_enabled,
		peakHoursPauseEnabled: account.peak_hours_pause_enabled,
		autoApplyResetCreditsEnabled:
			account.codex_auto_apply_reset_credits_enabled,
		autoApplyResetOnWeeklyLimitEnabled:
			account.codex_auto_apply_reset_on_weekly_limit_enabled,
		fastModeEnabled: account.codex_fast_mode_enabled,
		voiceEnabled: account.voice_enabled,
		autoApplyBankedResetsEnabled:
			account.anthropic_auto_apply_banked_resets_enabled,
		autoApplyBankedResetOnWeeklyLimitEnabled:
			account.anthropic_auto_apply_banked_reset_on_weekly_limit_enabled,
		customEndpoint: account.custom_endpoint,
		usageUtilization: null, // Will be filled in by API handler from cache
		usageWindow: null, // Will be filled in by API handler from cache
		usageData: null, // Will be filled in by API handler from cache
		codexCredits: null, // Will be filled in by API handler from cache (codex only)
		codexRateLimitResetCredits: null, // Filled from the read-only Codex reset metadata cache
		usageRateLimitedUntil: null, // Will be filled in by API handler from cache
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		providerOverloadKey: null,
		providerOverloadedUntil: null,
		hasRefreshToken: !!account.refresh_token, // OAuth accounts have refresh tokens
		billingType: account.billing_type,
		notes: account.notes,
		usageCeilings: usageCeilingsOf(account),
		renewalAnchor: account.renewal_anchor,
		renewalAnchorSource:
			(account.renewal_anchor_source as
				| "manual"
				| "derived"
				| "provider"
				| null) ?? null,
		renewalCadence:
			(account.renewal_cadence as "monthly" | "yearly" | "none" | null) ?? null,
		renewalPriceUsd:
			account.renewal_price_usd_micros != null
				? microsToUsd(account.renewal_price_usd_micros)
				: null,
		renewalPriceSource:
			(account.renewal_price_source as "manual" | "derived" | null) ?? null,
		sessionStats: null,
		isPrimary: false,
		identityExternalId: account.identity_external_id,
		identityEmail: account.identity_email,
		identityOrganizationName: account.identity_organization_name,
		identityPlanTier: account.identity_plan_tier,
		identityRateLimitTier: account.identity_rate_limit_tier,
		identitySubscriptionStatus: account.identity_subscription_status,
		identitySubscriptionStartedAt: account.identity_subscription_started_at,
		identitySubscriptionEndsAt: account.identity_subscription_ends_at,
		identitySubscriptionWillRenew: toNullableBoolean(
			account.identity_subscription_will_renew,
		),
		identitySubscriptionGraceEndsAt:
			account.identity_subscription_grace_ends_at,
		identitySubscriptionCheckedAt: account.identity_subscription_checked_at,
		identityCapturedAt: account.identity_captured_at,
		identityProfileFetchedAt: account.identity_profile_fetched_at,
		// Duplicate detection needs sibling context; a single-account mapping
		// can't see other accounts, so default to "not a duplicate". Callers with
		// the full account set overlay computeDuplicateAccountFlags() results.
		isDuplicateAccount: false,
		duplicateAccountIds: [],
	};
}

export function toAccountDisplay(account: Account): AccountDisplay {
	const tokenStatus = account.access_token ? "valid" : "expired";
	const isRateLimited =
		account.rate_limited_until && account.rate_limited_until > Date.now();
	const rateLimitStatus =
		isRateLimited && account.rate_limited_until
			? `Rate limited until ${new Date(account.rate_limited_until).toLocaleString()}`
			: "OK";

	const sessionInfo = account.session_start
		? `Session: ${account.session_request_count} requests`
		: "No active session";

	return {
		id: account.id,
		name: account.name,
		provider: account.provider,
		created: new Date(account.created_at),
		lastUsed: account.last_used ? new Date(account.last_used) : null,
		requestCount: account.request_count,
		totalRequests: account.total_requests,
		tokenStatus,
		rateLimitStatus,
		sessionInfo,
		paused: account.paused,
		disabled: !!account.disabled,
		rate_limited_until: account.rate_limited_until,
		session_start: account.session_start,
		session_request_count: account.session_request_count,
		access_token: account.access_token,
		priority: account.priority,
		autoFallbackEnabled: account.auto_fallback_enabled,
		autoRefreshEnabled: account.auto_refresh_enabled,
	};
}

/**
 * Compute duplicate-account relationships across a set of accounts.
 *
 * Two accounts are duplicates when they share the SAME provider and either:
 *   - a non-null `identityExternalId` (strong match), or
 *   - a non-null `identityEmail`, compared case-insensitively (weak match).
 *
 * Matches are always scoped to the provider — the same email under two
 * different providers is NOT a duplicate. Accounts with both a null external id
 * AND a null email are never flagged (nothing to match on).
 *
 * @returns a Map from account `id` to the sorted, de-duplicated list of ids of
 *   the OTHER accounts it duplicates. Only accounts that duplicate at least one
 *   sibling appear in the map.
 */
export function computeDuplicateAccountFlags(
	accounts: AccountResponse[],
): Map<string, string[]> {
	// Group ids by a provider-scoped signature; any group with >=2 members is a
	// mutual-duplicate cluster. We run one pass for external-id and one for email
	// and union the results per account.
	const groups = new Map<string, string[]>();
	const addToGroup = (key: string, id: string): void => {
		const existing = groups.get(key);
		if (existing) existing.push(id);
		else groups.set(key, [id]);
	};

	for (const acc of accounts) {
		if (acc.identityExternalId != null) {
			addToGroup(
				`${acc.provider}\u0000external:${acc.identityExternalId}`,
				acc.id,
			);
		}
		if (acc.identityEmail != null) {
			addToGroup(
				`${acc.provider}\u0000email:${acc.identityEmail.toLowerCase()}`,
				acc.id,
			);
		}
	}

	// Accumulate the union of duplicate-siblings for each account across passes.
	const dupSets = new Map<string, Set<string>>();
	for (const ids of groups.values()) {
		if (ids.length < 2) continue;
		for (const id of ids) {
			let set = dupSets.get(id);
			if (!set) {
				set = new Set<string>();
				dupSets.set(id, set);
			}
			for (const other of ids) {
				if (other !== id) set.add(other);
			}
		}
	}

	const result = new Map<string, string[]>();
	for (const [id, set] of dupSets) {
		if (set.size > 0) result.set(id, [...set].sort());
	}
	return result;
}
