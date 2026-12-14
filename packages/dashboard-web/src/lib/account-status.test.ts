import { describe, expect, it } from "bun:test";
import type { AccountResponse } from "@clankermux/types";
import {
	deriveAccountStatus,
	formatResetStamp,
	RESET_CREDIT_IMMINENT_THRESHOLD_MS,
	RESET_CREDIT_SOON_THRESHOLD_MS,
	resetCreditUrgencyFor,
} from "./account-status";

// Wednesday 2024-01-03, noon UTC — a fixed, predictable default for the
// assertions below, none of which depend on a peak window.
const NOW = Date.UTC(2024, 0, 3, 12, 0, 0);
const MINUTE = 60_000;

function makeAccount(
	overrides: Partial<AccountResponse> = {},
): AccountResponse {
	return {
		id: "a1",
		name: "acct",
		provider: "openai-compatible",
		requestCount: 0,
		totalRequests: 0,
		lastUsed: null,
		created: "2024-01-01T00:00:00Z",
		paused: false,
		tokenStatus: "valid",
		tokenExpiresAt: null,
		rateLimitStatus: "OK",
		rateLimitCause: "ok",
		rateLimitCauseResetMs: null,
		rateLimitProviderStatus: null,
		rateLimitReset: null,
		rateLimitRemaining: null,
		rateLimitedUntil: null,
		rateLimitedReason: null,
		rateLimitedAt: null,
		sessionInfo: "No active session",
		priority: 0,
		autoFallbackEnabled: false,
		autoRefreshEnabled: false,
		customEndpoint: null,
		usageUtilization: null,
		usageWindow: null,
		usageData: null,
		usageRateLimitedUntil: null,
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: false,
		notes: null,
		sessionStats: null,
		isPrimary: false,
		autoPauseOnOverageEnabled: false,
		peakHoursPauseEnabled: false,
		providerOverloadKey: null,
		providerOverloadedUntil: null,
		billingType: null,
		renewalAnchor: null,
		renewalCadence: null,
		identityExternalId: null,
		identityEmail: null,
		identityOrganizationName: null,
		identityPlanTier: null,
		identityRateLimitTier: null,
		identitySubscriptionStatus: null,
		identitySubscriptionStartedAt: null,
		identitySubscriptionEndsAt: null,
		identitySubscriptionWillRenew: null,
		identitySubscriptionGraceEndsAt: null,
		identitySubscriptionCheckedAt: null,
		identityCapturedAt: null,
		identityProfileFetchedAt: null,
		isDuplicateAccount: false,
		duplicateAccountIds: [],
		...overrides,
	};
}

/**
 * A payload from before the structured `rateLimitCause` trio existed, which is
 * what `deriveAccountStatus`'s display-string fallback is for: a cached payload
 * an older release wrote still renders. Spelled as an explicit `undefined`
 * because `AccountResponse` declares the field.
 */
function legacyAccount(
	overrides: Partial<AccountResponse> = {},
): AccountResponse {
	return makeAccount({ rateLimitCause: undefined, ...overrides });
}

describe("deriveAccountStatus — identity fields", () => {
	it("passes through isPrimary, priority and hasRefreshToken", () => {
		const status = deriveAccountStatus(
			makeAccount({ isPrimary: true, priority: 3, hasRefreshToken: true }),
			NOW,
		);
		expect(status.isPrimary).toBe(true);
		expect(status.priority).toBe(3);
		expect(status.hasRefreshToken).toBe(true);
	});

	it("defaults a healthy account to no chips", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.isRateLimited).toBe(false);
		expect(status.isPaused).toBe(false);
		expect(status.showRateLimitChip).toBe(false);
		expect(status.showForceReset).toBe(false);
		expect(status.staleLockDetected).toBe(false);
		expect(status.isUsageThrottled).toBe(false);
		expect(status.providerOverloadedUntil).toBeNull();
		expect(status.providerOverloadMinutes).toBeNull();
	});

	it("passes through the duplicate-account flags", () => {
		const status = deriveAccountStatus(
			makeAccount({
				isDuplicateAccount: true,
				duplicateAccountIds: ["b2", "c3"],
			}),
			NOW,
		);
		expect(status.isDuplicateAccount).toBe(true);
		expect(status.duplicateAccountIds).toEqual(["b2", "c3"]);
	});

	it("defaults duplicate flags to false / empty when absent", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.isDuplicateAccount).toBeFalsy();
		expect(status.duplicateAccountIds).toEqual([]);
	});
});

describe("deriveAccountStatus — rate-limit status", () => {
	it("flags a hard rate_limited status as limited and offers Force Reset", () => {
		const status = deriveAccountStatus(
			legacyAccount({ rateLimitStatus: "rate_limited (30m)" }),
			NOW,
		);
		expect(status.isHardLimited).toBe(true);
		expect(status.isRateLimited).toBe(true);
		expect(status.showRateLimitChip).toBe(true);
		expect(status.showForceReset).toBe(true);
	});

	it("treats a soft warning as usable: chip shows, no hard-limit, no Force Reset", () => {
		const status = deriveAccountStatus(
			legacyAccount({ rateLimitStatus: "allowed_warning (10m)" }),
			NOW,
		);
		expect(status.isHardLimited).toBe(false);
		// starts with "allowed" → not the bare warning icon
		expect(status.isRateLimited).toBe(false);
		// non-OK status → the colored health chip still renders
		expect(status.showRateLimitChip).toBe(true);
		expect(status.showForceReset).toBe(false);
	});

	it("shows the health chip for an 'allowed' status without the warning icon", () => {
		const status = deriveAccountStatus(
			legacyAccount({ rateLimitStatus: "allowed (242m)" }),
			NOW,
		);
		expect(status.isRateLimited).toBe(false);
		expect(status.showRateLimitChip).toBe(true);
	});

	it("hides the chip entirely for an OK status", () => {
		const status = deriveAccountStatus(
			makeAccount({ rateLimitStatus: "OK" }),
			NOW,
		);
		expect(status.showRateLimitChip).toBe(false);
		expect(status.isRateLimited).toBe(false);
	});

	it("recognizes blocked, payment_required and queueing_hard as hard limits", () => {
		expect(
			deriveAccountStatus(legacyAccount({ rateLimitStatus: "blocked" }), NOW)
				.isHardLimited,
		).toBe(true);
		expect(
			deriveAccountStatus(
				legacyAccount({ rateLimitStatus: "payment_required" }),
				NOW,
			).isHardLimited,
		).toBe(true);
		expect(
			deriveAccountStatus(
				legacyAccount({ rateLimitStatus: "queueing_hard (15m)" }),
				NOW,
			).isHardLimited,
		).toBe(true);
	});

	it("prefers the structured cause over the display string", () => {
		const status = deriveAccountStatus(
			makeAccount({
				// Legacy string says soft; the resolved cause says blocked.
				rateLimitStatus: "allowed_warning (10m)",
				rateLimitCause: "blocked",
			}),
			NOW,
		);
		expect(status.isHardLimited).toBe(true);
		expect(status.isRateLimited).toBe(true);
	});

	it("treats a usage_exhausted cause as limited but SUPPRESSES Force Reset", () => {
		const status = deriveAccountStatus(
			makeAccount({
				rateLimitStatus: "usage_exhausted (2760m)",
				rateLimitCause: "usage_exhausted",
				rateLimitCauseResetMs: NOW + 2760 * MINUTE,
				// Even with a live lock, the lock is legitimate: force-resetting it
				// only lets the router burn fresh 429s against a spent window.
				rateLimitedUntil: NOW + 30 * MINUTE,
			}),
			NOW,
		);
		expect(status.isUsageExhausted).toBe(true);
		expect(status.showRateLimitChip).toBe(true);
		expect(status.isRateLimited).toBe(true);
		expect(status.isHardLimited).toBe(true);
		expect(status.isBlockedByLegacyLock).toBe(true);
		expect(status.showForceReset).toBe(false);
		expect(status.staleLockDetected).toBe(false);
		expect(status.rateLimitCauseResetMs).toBe(NOW + 2760 * MINUTE);
	});

	it("treats an `unknown` cause as limited but not hard (no Force Reset without a lock)", () => {
		const status = deriveAccountStatus(
			makeAccount({
				rateLimitStatus: "some_new_status (5m)",
				rateLimitCause: "unknown",
				rateLimitProviderStatus: "some_new_status",
			}),
			NOW,
		);
		// We do not understand this account's state, so it must not read as fine…
		expect(status.isRateLimited).toBe(true);
		expect(status.showRateLimitChip).toBe(true);
		// …but an unrecognized status is not evidence of an account-wide block.
		expect(status.isHardLimited).toBe(false);
		expect(status.showForceReset).toBe(false);
	});

	it("offers Force Reset for an `unknown` cause only because of the lock", () => {
		const status = deriveAccountStatus(
			makeAccount({
				rateLimitStatus: "some_new_status (5m)",
				rateLimitCause: "unknown",
				rateLimitedUntil: NOW + 5 * MINUTE,
			}),
			NOW,
		);
		expect(status.isHardLimited).toBe(false);
		expect(status.isBlockedByLegacyLock).toBe(true);
		expect(status.showForceReset).toBe(true);
	});

	it("hides the chip for an `ok` cause even when the legacy string disagrees", () => {
		const status = deriveAccountStatus(
			makeAccount({ rateLimitStatus: "OK", rateLimitCause: "ok" }),
			NOW,
		);
		expect(status.showRateLimitChip).toBe(false);
		expect(status.isRateLimited).toBe(false);
	});

	it("treats queueing_soft as a soft limit, not a hard one", () => {
		const status = deriveAccountStatus(
			legacyAccount({ rateLimitStatus: "queueing_soft (5m)" }),
			NOW,
		);
		expect(status.isHardLimited).toBe(false);
		expect(status.showForceReset).toBe(false);
		// non-OK status still surfaces the colored chip
		expect(status.showRateLimitChip).toBe(true);
	});
});

describe("deriveAccountStatus — paused gating", () => {
	it("suppresses the chip and Force Reset while paused", () => {
		const status = deriveAccountStatus(
			legacyAccount({ paused: true, rateLimitStatus: "rate_limited (30m)" }),
			NOW,
		);
		expect(status.isPaused).toBe(true);
		// chip and Force Reset are both gated on !paused
		expect(status.showRateLimitChip).toBe(false);
		expect(status.showForceReset).toBe(false);
		// the underlying hard-limit fact is still reported
		expect(status.isHardLimited).toBe(true);
		expect(status.isRateLimited).toBe(true);
	});
});

describe("deriveAccountStatus — legacy lock", () => {
	it("offers Force Reset when rateLimitedUntil is in the future even on an OK status", () => {
		const status = deriveAccountStatus(
			makeAccount({ rateLimitedUntil: NOW + 5 * MINUTE }),
			NOW,
		);
		expect(status.isBlockedByLegacyLock).toBe(true);
		expect(status.showForceReset).toBe(true);
	});

	it("ignores an expired legacy lock", () => {
		const status = deriveAccountStatus(
			makeAccount({ rateLimitedUntil: NOW - 5 * MINUTE }),
			NOW,
		);
		expect(status.isBlockedByLegacyLock).toBe(false);
		expect(status.showForceReset).toBe(false);
	});
});

describe("deriveAccountStatus — stale lock detection", () => {
	it("fires when locked but usage shows capacity below 100%", () => {
		const status = deriveAccountStatus(
			legacyAccount({
				rateLimitStatus: "rate_limited (30m)",
				usageUtilization: 50,
			}),
			NOW,
		);
		expect(status.staleLockDetected).toBe(true);
	});

	it("fires at 0% utilization (the clearest stale case, guarding against falsy 0)", () => {
		const status = deriveAccountStatus(
			legacyAccount({
				rateLimitStatus: "rate_limited (30m)",
				usageUtilization: 0,
			}),
			NOW,
		);
		expect(status.staleLockDetected).toBe(true);
	});

	it("does not fire at exactly 100% utilization", () => {
		const status = deriveAccountStatus(
			legacyAccount({
				rateLimitStatus: "rate_limited (30m)",
				usageUtilization: 100,
			}),
			NOW,
		);
		expect(status.staleLockDetected).toBe(false);
	});

	it("does not fire without numeric usage data", () => {
		const status = deriveAccountStatus(
			legacyAccount({
				rateLimitStatus: "rate_limited (30m)",
				usageUtilization: null,
			}),
			NOW,
		);
		expect(status.staleLockDetected).toBe(false);
	});

	it("does not fire when the account is not force-resettable", () => {
		const status = deriveAccountStatus(
			makeAccount({ rateLimitStatus: "OK", usageUtilization: 50 }),
			NOW,
		);
		expect(status.staleLockDetected).toBe(false);
	});
});

describe("deriveAccountStatus — usage throttling", () => {
	it("is true while the throttle window is in the future", () => {
		const status = deriveAccountStatus(
			makeAccount({ usageThrottledUntil: NOW + MINUTE }),
			NOW,
		);
		expect(status.isUsageThrottled).toBe(true);
	});

	it("is false once the throttle window has passed", () => {
		const status = deriveAccountStatus(
			makeAccount({ usageThrottledUntil: NOW - MINUTE }),
			NOW,
		);
		expect(status.isUsageThrottled).toBe(false);
	});
});

describe("deriveAccountStatus — provider overload", () => {
	it("rounds the remaining cooldown up to whole minutes", () => {
		const status = deriveAccountStatus(
			makeAccount({ providerOverloadedUntil: NOW + 90_000 }),
			NOW,
		);
		expect(status.providerOverloadedUntil).toBe(NOW + 90_000);
		expect(status.providerOverloadMinutes).toBe(2);
	});

	it("reports a minimum of 1 minute for a sub-minute cooldown", () => {
		const status = deriveAccountStatus(
			makeAccount({ providerOverloadedUntil: NOW + 10_000 }),
			NOW,
		);
		expect(status.providerOverloadMinutes).toBe(1);
	});

	it("clears once the cooldown has expired", () => {
		const status = deriveAccountStatus(
			makeAccount({ providerOverloadedUntil: NOW - 10_000 }),
			NOW,
		);
		expect(status.providerOverloadedUntil).toBeNull();
		expect(status.providerOverloadMinutes).toBeNull();
	});
});

describe("deriveAccountStatus — family-scoped overload buckets", () => {
	it("defaults to no bucket-derived state when the field is absent", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.overloadedFamilies).toEqual([]);
		expect(status.probingFamilies).toEqual([]);
		expect(status.isProviderProbing).toBe(false);
	});

	it("drives the generic chip from the PROVIDER-WIDE bucket only", () => {
		const status = deriveAccountStatus(
			makeAccount({
				// Legacy scalar carries the max across all buckets; the structured
				// field must win and scope the generic chip to the wide bucket.
				providerOverloadedUntil: NOW + 5 * MINUTE,
				providerOverload: [
					{
						family: "haiku",
						state: "open",
						until: NOW + 5 * MINUTE,
						probeActive: false,
					},
					{
						family: null,
						state: "open",
						until: NOW + 2 * MINUTE,
						probeActive: false,
					},
				],
			}),
			NOW,
		);
		expect(status.providerOverloadedUntil).toBe(NOW + 2 * MINUTE);
		expect(status.providerOverloadMinutes).toBe(2);
		expect(status.overloadedFamilies).toEqual([
			{ family: "haiku", until: NOW + 5 * MINUTE, minutes: 5 },
		]);
	});

	it("a family-only incident yields family chips but no generic chip", () => {
		const status = deriveAccountStatus(
			makeAccount({
				providerOverloadedUntil: NOW + 90_000, // legacy max — must be ignored
				providerOverload: [
					{
						family: "haiku",
						state: "open",
						until: NOW + 90_000,
						probeActive: false,
					},
				],
			}),
			NOW,
		);
		expect(status.providerOverloadedUntil).toBeNull();
		expect(status.providerOverloadMinutes).toBeNull();
		expect(status.overloadedFamilies).toEqual([
			{ family: "haiku", until: NOW + 90_000, minutes: 2 },
		]);
	});

	it("sorts multiple open families by name", () => {
		const status = deriveAccountStatus(
			makeAccount({
				providerOverload: [
					{
						family: "sonnet",
						state: "open",
						until: NOW + MINUTE,
						probeActive: false,
					},
					{
						family: "haiku",
						state: "open",
						until: NOW + MINUTE,
						probeActive: false,
					},
				],
			}),
			NOW,
		);
		expect(status.overloadedFamilies.map((f) => f.family)).toEqual([
			"haiku",
			"sonnet",
		]);
	});

	it("reports half-open buckets as probing (family and provider-wide)", () => {
		const status = deriveAccountStatus(
			makeAccount({
				providerOverload: [
					{
						family: "haiku",
						state: "half-open",
						until: null,
						probeActive: true,
					},
					{ family: null, state: "half-open", until: null, probeActive: false },
				],
			}),
			NOW,
		);
		expect(status.probingFamilies).toEqual(["haiku"]);
		expect(status.isProviderProbing).toBe(true);
		expect(status.overloadedFamilies).toEqual([]);
		expect(status.providerOverloadedUntil).toBeNull();
	});

	it("drops an open bucket whose deadline has already passed", () => {
		const status = deriveAccountStatus(
			makeAccount({
				providerOverload: [
					{
						family: "haiku",
						state: "open",
						until: NOW - 10_000,
						probeActive: false,
					},
				],
			}),
			NOW,
		);
		expect(status.overloadedFamilies).toEqual([]);
		expect(status.probingFamilies).toEqual([]);
	});

	it("still honors the legacy scalar when the structured field is absent", () => {
		const status = deriveAccountStatus(
			makeAccount({ providerOverloadedUntil: NOW + 90_000 }),
			NOW,
		);
		expect(status.providerOverloadedUntil).toBe(NOW + 90_000);
		expect(status.providerOverloadMinutes).toBe(2);
	});
});

describe("deriveAccountStatus — peak windows", () => {
	// Zai peak: 14:00–18:00 SGT (UTC+8). 07:00 UTC == 15:00 SGT.
	it("flags a zai account during peak hours", () => {
		const status = deriveAccountStatus(
			makeAccount({ provider: "zai" }),
			Date.UTC(2024, 0, 3, 7, 0, 0),
		);
		expect(status.showPeakChip).toBe(true);
		expect(status.isPeak).toBe(true);
		expect(status.peakChipLabel).toBe("Peak hours (14:00–18:00 SGT)");
	});

	it("labels a zai account off-peak outside the window", () => {
		// 00:00 UTC == 08:00 SGT → off-peak
		const status = deriveAccountStatus(
			makeAccount({ provider: "zai" }),
			Date.UTC(2024, 0, 3, 0, 0, 0),
		);
		expect(status.showPeakChip).toBe(true);
		expect(status.isPeak).toBe(false);
		expect(status.peakChipLabel).toBe("Off-peak hours");
	});

	// Anthropic ran a weekday 5–11am PT limit reduction from ~2026-03-27 until
	// 2026-05-06, when it was removed. No peak chip for anthropic accounts, even
	// inside what used to be the window.
	it("does not show a peak chip for an anthropic account", () => {
		const status = deriveAccountStatus(
			makeAccount({ provider: "anthropic" }),
			Date.UTC(2024, 0, 3, 15, 0, 0), // Wed 15:00 UTC — the retired window
		);
		expect(status.showPeakChip).toBe(false);
		expect(status.isPeak).toBe(false);
	});

	it("does not show a peak chip for providers without peak windows", () => {
		const status = deriveAccountStatus(
			makeAccount({ provider: "codex" }),
			Date.UTC(2024, 0, 3, 15, 0, 0),
		);
		expect(status.showPeakChip).toBe(false);
		expect(status.isPeak).toBe(false);
	});
});

describe("deriveAccountStatus — renewal", () => {
	it("surfaces no renewal for an account without an anchor", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.renewalNextDate).toBeNull();
		expect(status.renewalDaysLeft).toBeNull();
		expect(status.renewalUrgency).toBe("none");
	});

	it("surfaces a 'soon' renewal for a monthly anchor 5 days out", () => {
		// NOW = 2024-01-03 UTC; in any local TZ a monthly anchor on the 8th of
		// the current month is a few days away. Use a one-time date for a
		// deterministic 5-day gap independent of timezone month boundaries.
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2024-01-08",
				renewalCadence: "none",
			}),
			NOW,
		);
		expect(status.renewalNextDate).not.toBeNull();
		expect(status.renewalDaysLeft).toBe(5);
		expect(status.renewalUrgency).toBe("soon");
	});

	it("surfaces an 'imminent' renewal for a one-time date 1 day out", () => {
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2024-01-04",
				renewalCadence: "none",
			}),
			NOW,
		);
		expect(status.renewalDaysLeft).toBe(1);
		expect(status.renewalUrgency).toBe("imminent");
	});

	it("surfaces a 'past' renewal for an elapsed one-time date", () => {
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2024-01-01",
				renewalCadence: "none",
			}),
			NOW,
		);
		expect(status.renewalDaysLeft).toBe(-2);
		expect(status.renewalUrgency).toBe("past");
	});

	it("shows the renewal chip when an anchor is set and the account is healthy", () => {
		const status = deriveAccountStatus(
			makeAccount({ renewalAnchor: "2024-01-08", renewalCadence: "none" }),
			NOW,
		);
		expect(status.renewalNextDate).not.toBeNull();
		expect(status.showRenewalChip).toBe(true);
	});

	it("does not show the renewal chip without an anchor", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.showRenewalChip).toBe(false);
	});

	it("suppresses the renewal chip while the subscription is expired", () => {
		// Real provider state (expired) must dominate static renewal metadata: a
		// past one-time date would otherwise render a misleading renewal chip
		// alongside the red "Subscription expired" badge.
		const status = deriveAccountStatus(
			makeAccount({
				paused: true,
				pauseReason: "subscription_expired",
				renewalAnchor: "2024-01-01",
				renewalCadence: "none",
			}),
			NOW,
		);
		expect(status.isSubscriptionExpired).toBe(true);
		// The underlying renewal facts are still derived…
		expect(status.renewalNextDate).not.toBeNull();
		// …but the chip is suppressed.
		expect(status.showRenewalChip).toBe(false);
	});

	it("suppresses the renewal chip while expired even with a future renewal date", () => {
		const status = deriveAccountStatus(
			makeAccount({
				paused: true,
				pauseReason: "subscription_expired",
				renewalAnchor: "2024-02-01",
				renewalCadence: "monthly",
			}),
			NOW,
		);
		expect(status.isSubscriptionExpired).toBe(true);
		expect(status.showRenewalChip).toBe(false);
	});

	it("suppresses the renewal chip while usage access is denied", () => {
		const status = deriveAccountStatus(
			makeAccount({
				paused: true,
				pauseReason: "usage_permission_denied",
				renewalAnchor: "2024-02-01",
				renewalCadence: "monthly",
			}),
			NOW,
		);
		expect(status.isUsagePermissionDenied).toBe(true);
		expect(status.showRenewalChip).toBe(false);
	});
});

describe("deriveAccountStatus — subscription expired", () => {
	it("flags isSubscriptionExpired, and not the usage-access reason", () => {
		// Two different facts: one is the usage endpoint refusing, the other is
		// the plan no longer covering the service. They get separate chips.
		const status = deriveAccountStatus(
			makeAccount({ paused: true, pauseReason: "subscription_expired" }),
			NOW,
		);
		expect(status.isPaused).toBe(true);
		expect(status.isSubscriptionExpired).toBe(true);
		expect(status.isUsagePermissionDenied).toBe(false);
	});

	it("keeps usage_permission_denied on its own flag", () => {
		const status = deriveAccountStatus(
			makeAccount({ paused: true, pauseReason: "usage_permission_denied" }),
			NOW,
		);
		expect(status.isUsagePermissionDenied).toBe(true);
		expect(status.isSubscriptionExpired).toBe(false);
	});

	it("does not flag manually paused accounts", () => {
		const status = deriveAccountStatus(
			makeAccount({ paused: true, pauseReason: "manual" }),
			NOW,
		);
		expect(status.isUsagePermissionDenied).toBe(false);
		expect(status.isSubscriptionExpired).toBe(false);
	});

	it("does not flag unpaused accounts even with a stale reason", () => {
		const status = deriveAccountStatus(
			makeAccount({ paused: false, pauseReason: "subscription_expired" }),
			NOW,
		);
		expect(status.isSubscriptionExpired).toBe(false);
	});
});

describe("deriveAccountStatus — provider-reported renewal anchor", () => {
	/** 2024-01-20 noon UTC — 17 days after NOW. */
	const PERIOD_END = Date.UTC(2024, 0, 20, 12, 0, 0);

	it("renders the reported period end rather than the next recurrence", () => {
		// The anchor and the cadence both say "monthly", but the only date the
		// provider actually reported is this one. A capture that stopped
		// succeeding must not invent the next month's date and label it "Renews".
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2023-12-20",
				renewalCadence: "monthly",
				renewalAnchorSource: "provider",
				identitySubscriptionEndsAt: Date.UTC(2023, 11, 20, 12, 0, 0),
			}),
			NOW,
		);
		expect(status.renewalNextDate?.getFullYear()).toBe(2023);
		expect(status.renewalUrgency).toBe("past");
	});

	it("keeps a future reported end as the renewal date", () => {
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2024-01-20",
				renewalCadence: "monthly",
				renewalAnchorSource: "provider",
				identitySubscriptionEndsAt: PERIOD_END,
			}),
			NOW,
		);
		expect(status.renewalDaysLeft).toBe(17);
		expect(status.showRenewalChip).toBe(true);
	});

	it("falls back to the stored anchor when no period end was captured", () => {
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2024-01-20",
				renewalCadence: "monthly",
				renewalAnchorSource: "provider",
				identitySubscriptionEndsAt: null,
			}),
			NOW,
		);
		expect(status.renewalDaysLeft).toBe(17);
	});

	it("leaves a derived anchor on the recurrence", () => {
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2023-12-20",
				renewalCadence: "monthly",
				renewalAnchorSource: "derived",
			}),
			NOW,
		);
		expect(status.renewalNextDate?.getFullYear()).toBe(2024);
		expect(status.renewalUrgency).not.toBe("past");
	});
});

describe("deriveAccountStatus — D4 provider anchor with no captured period", () => {
	it("D4: renders a past provider anchor literally instead of advancing it", () => {
		// `provider` says the anchor is a date the provider reported, not a
		// recurrence to project forward. With no captured period end, the last
		// reported date is all there is — 2023-12-20, already past — so
		// advancing it to the next month invents a renewal nobody stated.
		const status = deriveAccountStatus(
			makeAccount({
				renewalAnchor: "2023-12-20",
				renewalCadence: "monthly",
				renewalAnchorSource: "provider",
				identitySubscriptionEndsAt: null,
			}),
			NOW,
		);

		expect(status.renewalNextDate?.getFullYear()).toBe(2023);
		expect(status.renewalUrgency).toBe("past");
	});
});

describe("deriveAccountStatus — refresh-token re-auth deadline", () => {
	const DAY = 24 * 60 * 60 * 1000;

	it("warns inside the final week with the deadline attached", () => {
		const deadline = NOW + 5 * DAY;
		const status = deriveAccountStatus(
			makeAccount({
				refreshTokenExpiresAt: new Date(deadline).toISOString(),
			}),
			NOW,
		);
		expect(status.isReauthDueSoon).toBe(true);
		expect(status.reauthDeadlineMs).toBe(deadline);
	});

	it("stays quiet while the deadline is further out, but still reports it", () => {
		// The date is surfaced for the whole life of the token; only the WARNING
		// is gated, so an account 60 days out still shows its date in the list.
		const deadline = NOW + 60 * DAY;
		const status = deriveAccountStatus(
			makeAccount({
				refreshTokenExpiresAt: new Date(deadline).toISOString(),
			}),
			NOW,
		);
		expect(status.isReauthDueSoon).toBe(false);
		expect(status.reauthDeadlineMs).toBe(deadline);
	});

	it("treats a missing deadline as unknown, never as distant", () => {
		// Every non-Anthropic provider lands here: no deadline reported at all.
		const status = deriveAccountStatus(
			makeAccount({ refreshTokenExpiresAt: null }),
			NOW,
		);
		expect(status.reauthDeadlineMs).toBeNull();
		expect(status.isReauthDueSoon).toBe(false);
	});

	it("ignores an unparseable deadline instead of rendering Invalid Date", () => {
		const status = deriveAccountStatus(
			makeAccount({ refreshTokenExpiresAt: "not-a-date" }),
			NOW,
		);
		expect(status.reauthDeadlineMs).toBeNull();
		expect(status.isReauthDueSoon).toBe(false);
	});

	it("suppresses the warning once the account is already paused for reauth", () => {
		// The deadline has passed and the terminal "Needs re-authentication" chip
		// is the accurate one; showing both would state the same fact twice.
		const status = deriveAccountStatus(
			makeAccount({
				paused: true,
				pauseReason: "oauth_invalid_grant",
				refreshTokenExpiresAt: new Date(NOW - DAY).toISOString(),
			}),
			NOW,
		);
		expect(status.isNeedsReauth).toBe(true);
		expect(status.isReauthDueSoon).toBe(false);
	});
});

describe("deriveAccountStatus — needs reauth", () => {
	it("flags isNeedsReauth when paused with pause_reason oauth_invalid_grant", () => {
		const status = deriveAccountStatus(
			makeAccount({ paused: true, pauseReason: "oauth_invalid_grant" }),
			NOW,
		);
		expect(status.isPaused).toBe(true);
		expect(status.isNeedsReauth).toBe(true);
		// Distinct from the subscription-expired state.
		expect(status.isUsagePermissionDenied).toBe(false);
	});

	it("does not flag other pause reasons", () => {
		for (const reason of [
			"manual",
			"failure_threshold",
			"subscription_expired",
		]) {
			const status = deriveAccountStatus(
				makeAccount({ paused: true, pauseReason: reason }),
				NOW,
			);
			expect(status.isNeedsReauth).toBe(false);
		}
	});

	it("does not flag unpaused accounts even with a stale reason", () => {
		const status = deriveAccountStatus(
			makeAccount({ paused: false, pauseReason: "oauth_invalid_grant" }),
			NOW,
		);
		expect(status.isNeedsReauth).toBe(false);
	});
});

describe("deriveAccountStatus — codex on-credits", () => {
	it("flags a codex account drawing on purchased credits past its weekly limit", () => {
		const status = deriveAccountStatus(
			makeAccount({
				provider: "codex",
				codexCredits: {
					hasCredits: true,
					balance: 2430.25,
					unlimited: false,
					planType: "prolite",
					weeklyUsedPct: 100,
				},
			}),
			NOW,
		);
		expect(status.isOnCredits).toBe(true);
		expect(status.creditsBalance).toBe(2430.25);
		expect(status.creditsPlanType).toBe("prolite");
	});

	it("does not flag an unlimited codex account", () => {
		const status = deriveAccountStatus(
			makeAccount({
				provider: "codex",
				codexCredits: {
					hasCredits: true,
					balance: null,
					unlimited: true,
					planType: "pro",
					weeklyUsedPct: 100,
				},
			}),
			NOW,
		);
		expect(status.isOnCredits).toBe(false);
		expect(status.creditsBalance).toBeNull();
		// balance and plan are both gated on isOnCredits — neither surfaces when
		// the account is not actually drawing on credits (e.g. unlimited).
		expect(status.creditsPlanType).toBeNull();
	});

	it("does not flag a codex account below its weekly limit", () => {
		const status = deriveAccountStatus(
			makeAccount({
				provider: "codex",
				codexCredits: {
					hasCredits: true,
					balance: 100,
					unlimited: false,
					planType: "prolite",
					weeklyUsedPct: 42,
				},
			}),
			NOW,
		);
		expect(status.isOnCredits).toBe(false);
		expect(status.creditsBalance).toBeNull();
	});

	it("does not flag a non-codex account even with credit-like data", () => {
		const status = deriveAccountStatus(
			makeAccount({
				provider: "anthropic",
				codexCredits: {
					hasCredits: true,
					balance: 500,
					unlimited: false,
					planType: "prolite",
					weeklyUsedPct: 100,
				},
			}),
			NOW,
		);
		expect(status.isOnCredits).toBe(false);
		expect(status.creditsBalance).toBeNull();
	});

	it("does not flag a codex account with null codexCredits", () => {
		const status = deriveAccountStatus(
			makeAccount({ provider: "codex", codexCredits: null }),
			NOW,
		);
		expect(status.isOnCredits).toBe(false);
		expect(status.creditsBalance).toBeNull();
		expect(status.creditsPlanType).toBeNull();
	});
});

describe("deriveAccountStatus — reset-credit urgency", () => {
	function makeResetAccount(
		expiries: Array<{
			status: "available" | "redeeming" | "redeemed" | "unknown";
			expiresAt: string | null;
		}>,
		overrides: Partial<AccountResponse> = {},
	): AccountResponse {
		return makeAccount({
			provider: "codex",
			codexRateLimitResetCredits: {
				availableCount: expiries.filter((e) => e.status === "available").length,
				credits: expiries.map((e) => ({
					status: e.status,
					expiresAt: e.expiresAt,
					title: "Full reset",
					description: null,
				})),
				fetchedAt: new Date(NOW).toISOString(),
			},
			...overrides,
		});
	}

	it("reports 'none' with no reset-credit metadata at all", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.resetCreditUrgency).toBe("none");
		expect(status.resetCreditNextExpiry).toBeNull();
		expect(status.resetCreditAvailableExpiries).toEqual([]);
	});

	it("reports 'imminent' when the soonest expiry is 59 minutes out", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "available",
					expiresAt: new Date(NOW + 59 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("imminent");
	});

	it("reports 'soon' when the soonest expiry is 61 minutes out", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "available",
					expiresAt: new Date(NOW + 61 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("soon");
	});

	it("reports 'soon' when the soonest expiry is 23 hours out", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "available",
					expiresAt: new Date(NOW + 23 * 60 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("soon");
	});

	it("reports 'none' when the soonest expiry is 25 hours out", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "available",
					expiresAt: new Date(NOW + 25 * 60 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("none");
		expect(status.resetCreditNextExpiry?.getTime()).toBe(
			NOW + 25 * 60 * MINUTE,
		);
	});

	it("uses the soonest of several available expiries", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "available",
					expiresAt: new Date(NOW + 48 * 60 * MINUTE).toISOString(),
				},
				{
					status: "available",
					expiresAt: new Date(NOW + 30 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("imminent");
		expect(status.resetCreditAvailableExpiries).toHaveLength(2);
		expect(status.resetCreditNextExpiry?.getTime()).toBe(NOW + 30 * MINUTE);
	});

	it("ignores already-expired credits (expired-only → 'none')", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "available",
					expiresAt: new Date(NOW - 5 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("none");
		expect(status.resetCreditNextExpiry).toBeNull();
	});

	it("ignores non-available (redeemed) credits even with near expiries", () => {
		const status = deriveAccountStatus(
			makeResetAccount([
				{
					status: "redeemed",
					expiresAt: new Date(NOW + 10 * MINUTE).toISOString(),
				},
			]),
			NOW,
		);
		expect(status.resetCreditUrgency).toBe("none");
	});

	it("passes the armed flag through from autoApplyResetCreditsEnabled", () => {
		const armed = deriveAccountStatus(
			makeResetAccount([], { autoApplyResetCreditsEnabled: true }),
			NOW,
		);
		expect(armed.resetCreditAutoApplyArmed).toBe(true);

		const unarmed = deriveAccountStatus(
			makeResetAccount([], { autoApplyResetCreditsEnabled: false }),
			NOW,
		);
		expect(unarmed.resetCreditAutoApplyArmed).toBe(false);

		// Absent field (older server) → not armed.
		const absent = deriveAccountStatus(makeAccount(), NOW);
		expect(absent.resetCreditAutoApplyArmed).toBe(false);
	});

	it("passes the weekly-limit armed flag through from autoApplyResetOnWeeklyLimitEnabled", () => {
		const armed = deriveAccountStatus(
			makeResetAccount([], { autoApplyResetOnWeeklyLimitEnabled: true }),
			NOW,
		);
		expect(armed.resetCreditAutoApplyOnWeeklyLimitArmed).toBe(true);

		const unarmed = deriveAccountStatus(
			makeResetAccount([], { autoApplyResetOnWeeklyLimitEnabled: false }),
			NOW,
		);
		expect(unarmed.resetCreditAutoApplyOnWeeklyLimitArmed).toBe(false);

		// Absent field (older server) → not armed.
		const absent = deriveAccountStatus(makeAccount(), NOW);
		expect(absent.resetCreditAutoApplyOnWeeklyLimitArmed).toBe(false);
	});

	it("derives the two auto-apply flags independently", () => {
		const status = deriveAccountStatus(
			makeResetAccount([], {
				autoApplyResetCreditsEnabled: true,
				autoApplyResetOnWeeklyLimitEnabled: false,
			}),
			NOW,
		);
		expect(status.resetCreditAutoApplyArmed).toBe(true);
		expect(status.resetCreditAutoApplyOnWeeklyLimitArmed).toBe(false);
	});
});

describe("resetCreditUrgencyFor", () => {
	it("is red under an hour, amber under a day and none beyond or without a date", () => {
		const at = (ms: number) => resetCreditUrgencyFor(new Date(NOW + ms), NOW);
		expect(at(RESET_CREDIT_IMMINENT_THRESHOLD_MS - 1)).toBe("imminent");
		expect(at(RESET_CREDIT_IMMINENT_THRESHOLD_MS)).toBe("soon");
		expect(at(RESET_CREDIT_SOON_THRESHOLD_MS - 1)).toBe("soon");
		expect(at(RESET_CREDIT_SOON_THRESHOLD_MS)).toBe("none");
		expect(resetCreditUrgencyFor(null, NOW)).toBe("none");
	});
});

describe("deriveAccountStatus — Anthropic banked resets", () => {
	function makeBankedAccount(
		grants: Array<{ resetsLeft: number; endsAt: string | null }>,
		overrides: Partial<AccountResponse> = {},
	): AccountResponse {
		return makeAccount({
			provider: "anthropic",
			hasRefreshToken: true,
			anthropicBankedResets: {
				eligible: true,
				ineligibleReason: null,
				exhausted: [],
				cooldownUntil: null,
				weeklyResetsAt: null,
				nextGrantId: "g0",
				grants: grants.map((grant, index) => ({
					id: `g${index}`,
					label: null,
					resetsLeft: grant.resetsLeft,
					resetsTotal: 2,
					endsAt: grant.endsAt,
					startsAt: null,
					clears: ["seven_day"],
					paused: false,
					usableNow: true,
					useRequiresLimit: true,
					isNext: index === 0,
				})),
				resetsLeftTotal: grants.reduce((sum, g) => sum + g.resetsLeft, 0),
				fetchedAt: new Date(NOW).toISOString(),
			},
			...overrides,
		});
	}

	it("takes the soonest future use-by date among grants with resets left", () => {
		const status = deriveAccountStatus(
			makeBankedAccount([
				{ resetsLeft: 1, endsAt: new Date(NOW + 3 * 86_400_000).toISOString() },
				// Spent: its sooner date must not color the chip.
				{ resetsLeft: 0, endsAt: new Date(NOW + 30 * MINUTE).toISOString() },
				// Already past its use-by date.
				{ resetsLeft: 1, endsAt: new Date(NOW - MINUTE).toISOString() },
				{
					resetsLeft: 1,
					endsAt: new Date(NOW + 5 * 60 * MINUTE).toISOString(),
				},
				{ resetsLeft: 1, endsAt: null },
			]),
			NOW,
		);
		expect(status.bankedResetNextExpiry?.getTime()).toBe(NOW + 5 * 60 * MINUTE);
		expect(status.bankedResetExpiries.map((date) => date.getTime())).toEqual([
			NOW + 5 * 60 * MINUTE,
			NOW + 3 * 86_400_000,
		]);
		expect(status.bankedResetUrgency).toBe("soon");
	});

	it("reports none without grants or dates", () => {
		expect(deriveAccountStatus(makeAccount(), NOW).bankedResetUrgency).toBe(
			"none",
		);
		const undated = deriveAccountStatus(
			makeBankedAccount([{ resetsLeft: 1, endsAt: null }]),
			NOW,
		);
		expect(undated.bankedResetNextExpiry).toBeNull();
		expect(undated.bankedResetUrgency).toBe("none");
	});

	it("passes both auto-apply flags through independently of the Codex ones", () => {
		const status = deriveAccountStatus(
			makeBankedAccount([], {
				autoApplyBankedResetsEnabled: false,
				autoApplyBankedResetOnWeeklyLimitEnabled: true,
				autoApplyResetCreditsEnabled: true,
			}),
			NOW,
		);
		expect(status.bankedResetAutoApplyArmed).toBe(false);
		expect(status.bankedResetAutoApplyOnWeeklyLimitArmed).toBe(true);
	});
});

describe("deriveAccountStatus — exhausted scoped families (family-weekly chip)", () => {
	const RESET_ISO = "2024-01-05T12:00:00.000Z"; // two days after NOW
	const RESET_MS = Date.parse(RESET_ISO);

	function fableExhaustedUsage() {
		return {
			limits: [
				{
					kind: "weekly_scoped",
					group: "weekly",
					percent: 100,
					resets_at: RESET_ISO,
					scope: { model: { id: null, display_name: "Fable" }, surface: null },
					is_active: true,
				},
			],
		} as unknown as AccountResponse["usageData"];
	}

	it("surfaces an exhausted scoped family from usageData", () => {
		const status = deriveAccountStatus(
			makeAccount({ usageData: fableExhaustedUsage() }),
			NOW,
		);
		expect(status.exhaustedScopedFamilies).toEqual([
			{
				familyKey: "fable",
				label: "Fable",
				resetsAtMs: RESET_MS,
				hoursLeft: 48,
			},
		]);
	});

	it("never enables Force Reset by itself (the account is routable)", () => {
		const status = deriveAccountStatus(
			makeAccount({ usageData: fableExhaustedUsage() }),
			NOW,
		);
		expect(status.showForceReset).toBe(false);
		expect(status.isHardLimited).toBe(false);
	});

	it("is suppressed while the ACCOUNT-WIDE weekly-exhaustion chip already shows", () => {
		const status = deriveAccountStatus(
			makeAccount({
				usageData: fableExhaustedUsage(),
				rateLimitCause: "usage_exhausted",
				rateLimitCauseBinding: "weekly",
			} as Partial<AccountResponse>),
			NOW,
		);
		expect(status.isUsageExhausted).toBe(true);
		expect(status.exhaustedScopedFamilies).toEqual([]);
	});

	it("stays visible during a SESSION (5h) exhaustion — different information", () => {
		const status = deriveAccountStatus(
			makeAccount({
				usageData: fableExhaustedUsage(),
				rateLimitCause: "usage_exhausted",
				rateLimitCauseBinding: "session",
			} as Partial<AccountResponse>),
			NOW,
		);
		expect(status.exhaustedScopedFamilies).toHaveLength(1);
	});

	it("is empty when no scoped window is exhausted", () => {
		const status = deriveAccountStatus(makeAccount(), NOW);
		expect(status.exhaustedScopedFamilies).toEqual([]);
	});
});

it("treats usage_permission_denied as a durable access pause", () => {
	const status = deriveAccountStatus(
		makeAccount({ paused: true, pauseReason: "usage_permission_denied" }),
		NOW,
	);
	expect(status.isUsagePermissionDenied).toBe(true);
	expect(status.showForceReset).toBe(false);
});
it("does not offer a quota reset for an organization access restriction", () => {
	const status = deriveAccountStatus(
		makeAccount({
			rateLimitedReason: "org_permission_denied",
			rateLimitedUntil: NOW + 60_000,
			usageUtilization: 5,
		}),
		NOW,
	);
	expect(status.showForceReset).toBe(false);
	expect(status.staleLockDetected).toBe(false);
});

describe("deriveAccountStatus: usage-ceiling holds", () => {
	const HOUR = 3_600_000;
	type Hold = NonNullable<AccountResponse["usageCeilingHolds"]>[number];
	const hold = (overrides: Partial<Hold> = {}): Hold => ({
		axis: "weekly",
		family: null,
		reason: "at_ceiling",
		ceilingPct: 60,
		utilizationPct: 61,
		resetAt: NOW + 30 * HOUR,
		...overrides,
	});
	const scoped = (family: string, overrides: Partial<Hold> = {}): Hold =>
		hold({ axis: "weekly_scoped", family, ...overrides });
	const unknown = {
		reason: "usage_unknown",
		utilizationPct: null,
		resetAt: null,
	} as const;
	const stamp = (ms: number, window: string) =>
		formatResetStamp(new Date(ms).toISOString(), window, NOW);
	const statusOf = (holds: Hold[]) =>
		deriveAccountStatus(
			makeAccount({ provider: "anthropic", usageCeilingHolds: holds }),
			NOW,
		);

	it("holds a family until its latest blocker resets", () => {
		const status = statusOf([
			scoped("fable", { resetAt: NOW + 50 * HOUR }),
			scoped("fable", { resetAt: NOW + 20 * HOUR }),
		]);
		expect(status.usageCeilingFamilyHolds).toEqual([
			{
				family: "fable",
				reason: "at_ceiling",
				untilMs: NOW + 50 * HOUR,
				untilLabel: stamp(NOW + 50 * HOUR, "seven_day"),
			},
		]);
	});

	it("holds a family with no date when any of its blockers has no reading", () => {
		for (const holds of [
			[scoped("fable"), scoped("fable", unknown)],
			[scoped("fable", unknown), scoped("fable")],
		]) {
			expect(statusOf(holds).usageCeilingFamilyHolds).toEqual([
				{
					family: "fable",
					reason: "usage_unknown",
					untilMs: null,
					untilLabel: null,
				},
			]);
		}
	});

	it("holds a family with no date when any of its blockers is undated", () => {
		expect(
			statusOf([scoped("fable"), scoped("fable", { resetAt: null })])
				.usageCeilingFamilyHolds,
		).toEqual([
			{
				family: "fable",
				reason: "at_ceiling",
				untilMs: null,
				untilLabel: null,
			},
		]);
	});

	it("keeps each family's hold separate", () => {
		const status = statusOf([
			scoped("opus", { resetAt: NOW + 10 * HOUR }),
			scoped("fable", unknown),
		]);
		expect(
			status.usageCeilingFamilyHolds.map((h) => [
				h.family,
				h.reason,
				h.untilMs,
			]),
		).toEqual([
			["fable", "usage_unknown", null],
			["opus", "at_ceiling", NOW + 10 * HOUR],
		]);
	});

	it("holds the account until the latest account-wide reset, stamped as the bars stamp it", () => {
		const status = statusOf([
			hold({ axis: "five_hour", resetAt: NOW + 2 * HOUR }),
			hold({ resetAt: NOW + 30 * HOUR }),
		]);
		expect(status.usageCeilingHold).toEqual({
			reason: "at_ceiling",
			untilMs: NOW + 30 * HOUR,
			untilLabel: stamp(NOW + 30 * HOUR, "seven_day"),
		});
		expect(status.usageCeilingFamilyHolds).toEqual([]);
	});

	it("stamps a 5h hold as the 5h bar does, in 24-hour form", () => {
		const resetAt = NOW + 2 * HOUR;
		const label = statusOf([hold({ axis: "five_hour", resetAt })])
			.usageCeilingHold?.untilLabel;
		expect(label).toBe(stamp(resetAt, "five_hour"));
		expect(label).not.toMatch(/AM|PM/i);
	});

	it("holds the account with no date when any account-wide blocker is unknown or undated", () => {
		expect(
			statusOf([hold(), hold({ axis: "five_hour", ...unknown })])
				.usageCeilingHold,
		).toEqual({ reason: "usage_unknown", untilMs: null, untilLabel: null });
		expect(
			statusOf([hold(), hold({ axis: "weekly_oauth_apps", resetAt: null })])
				.usageCeilingHold,
		).toEqual({ reason: "at_ceiling", untilMs: null, untilLabel: null });
	});
});
