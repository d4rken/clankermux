import { describe, expect, it } from "bun:test";
import type { ScopedFamilyLimit } from "@clankermux/core";
import type { AccountResponse } from "@clankermux/types";
import { computeFiveHourPacing } from "../five-hour-pacing";
import {
	computeFamilyWeeklyUsage,
	computePoolUsage,
	FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT,
	listFamilyRows,
	listLiveScopedFamilies,
	listLiveScopedFamiliesByClass,
	mergeScopedFamilies,
	pickBindingScopedLimit,
	poolClassOutlook,
	scopeResultToClass,
	willRunOutCount,
} from "../pool-usage";

const NOW = 1_700_000_000_000;

function mkAccount(partial: Partial<AccountResponse>): AccountResponse {
	return {
		// Default the id off the name so distinct fixture accounts get distinct
		// ids, as they have in production — per-account dedup keys on id.
		id: partial.id ?? partial.name ?? "id",
		name: partial.name ?? "acc",
		provider: partial.provider ?? "anthropic",
		requestCount: 0,
		totalRequests: 0,
		lastUsed: null,
		created: new Date(NOW).toISOString(),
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
		sessionInfo: "",
		priority: 0,
		autoFallbackEnabled: false,
		autoRefreshEnabled: false,
		autoPauseOnOverageEnabled: false,
		peakHoursPauseEnabled: false,
		customEndpoint: null,
		usageUtilization: null,
		usageWindow: null,
		usageData: null,
		usageRateLimitedUntil: null,
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: true,
		billingType: null,
		sessionStats: null,
		isPrimary: false,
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
		notes: null,
		isDuplicateAccount: false,
		duplicateAccountIds: [],
		...partial,
	};
}

describe("computePoolUsage", () => {
	it("returns empty for empty accounts", () => {
		const result = computePoolUsage([], "five_hour", NOW);
		expect(result.classes).toEqual([]);
		expect(result.bindingClass).toBeNull();
		expect(result.contributing).toEqual([]);
		expect(result.excluded).toEqual([]);
		expect(result.fallback).toEqual([]);
		expect(result.notApplicable).toEqual([]);
		expect(result.earliestResetMs).toBeNull();
		expect(result.earliestResetAccountName).toBeNull();
	});

	it("keeps the flat lists a VIEW over the class list, never a second opinion", () => {
		// The invariant that replaced the pool average: one account, one verdict.
		// While the flat lists were pushed to inside the classification loop they
		// were a second recording of the same decision, and nothing stopped a
		// later edit from updating one and not the other.
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "reporting",
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 30,
						resets_at: new Date(NOW + 1_000_000).toISOString(),
					},
					seven_day: { utilization: 10, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "spent",
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 100,
						resets_at: new Date(NOW + 2_000_000).toISOString(),
					},
					seven_day: { utilization: 10, resets_at: null },
				} as never,
			}),
			mkAccount({ name: "paused", provider: "anthropic", paused: true }),
			mkAccount({ name: "blind", provider: "anthropic", usageData: null }),
			// A different servable class, so the projection has to span classes.
			mkAccount({
				name: "codex",
				provider: "codex",
				usageData: {
					five_hour: { utilization: 55, resets_at: null },
					seven_day: { utilization: 5, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		const bars = result.classes.flatMap((c) => c.accounts);

		expect(result.contributing.map((c) => c.accountId).sort()).toEqual(
			bars
				.filter((b) => b.state === "reporting")
				.map((b) => b.accountId)
				.sort(),
		);
		expect(result.exhausted.map((e) => e.accountId).sort()).toEqual(
			bars
				.filter((b) => b.state === "exhausted")
				.map((b) => b.accountId)
				.sort(),
		);
		expect(result.excluded.map((e) => e.accountId).sort()).toEqual(
			bars
				.filter((b) => b.state === "unknown")
				.map((b) => b.accountId)
				.sort(),
		);
		// Every eligible account lands in exactly one of the three, and nowhere
		// twice.
		const flat = [
			...result.contributing,
			...result.exhausted,
			...result.excluded,
		].map((e) => e.accountId);
		expect(flat.length).toBe(bars.length);
		expect(new Set(flat).size).toBe(bars.length);

		// The VALUES agree too, not just the membership.
		for (const c of result.contributing) {
			const bar = bars.find((b) => b.accountId === c.accountId);
			expect(bar?.pct).toBe(c.pct);
			expect(bar?.resetMs).toBe(c.resetMs);
		}
		for (const e of [...result.exhausted, ...result.excluded]) {
			const bar = bars.find((b) => b.accountId === e.accountId);
			expect(bar?.reason).toBe(e.reason);
			expect(bar?.resetMs).toBe(e.resetMs);
		}
	});

	it("reads Anthropic and Codex as SEPARATE servable classes", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "anthro-a",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 40, resets_at: null },
					seven_day: { utilization: 20, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "codex-b",
				provider: "codex",
				usageData: {
					five_hour: { utilization: 60, resets_at: null },
					seven_day: { utilization: 30, resets_at: null },
				} as never,
			}),
		];

		// A Claude request cannot be served by a Codex account, so the two never
		// pool: 40 and 60 are one class each, and the mean of them (50) describes
		// no decision anyone makes.
		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.contributing).toHaveLength(2);
		expect(five.excluded).toEqual([]);
		expect(five.fallback).toEqual([]);
		expect(
			five.classes.map((c) => [c.leastUsed?.name, c.leastUsed?.pct]),
		).toEqual([
			["anthro-a", 40],
			["codex-b", 60],
		]);
		expect(five.classes.map((c) => c.worst?.pct)).toEqual([40, 60]);

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(
			seven.classes.map((c) => [c.leastUsed?.name, c.leastUsed?.pct]),
		).toEqual([
			["anthro-a", 20],
			["codex-b", 30],
		]);
	});

	it("Alibaba contributes to both pools via percentUsed", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "alibaba",
				provider: "alibaba-coding-plan",
				usageData: {
					five_hour: { percentUsed: 45, resetAt: NOW + 1_000_000 },
					weekly: { percentUsed: 70, resetAt: NOW + 2_000_000 },
					monthly: { percentUsed: 80, resetAt: NOW + 3_000_000 },
				} as never,
			}),
		];

		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.contributing).toHaveLength(1);
		expect(five.contributing[0].pct).toBe(45);
		expect(five.contributing[0].resetMs).toBe(NOW + 1_000_000);

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.contributing).toHaveLength(1);
		expect(seven.contributing[0].pct).toBe(70);
		expect(seven.contributing[0].resetMs).toBe(NOW + 2_000_000);
	});

	it("Zai contributes to 5h via tokens_limit.percentage but is fallback for 7d", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "zai-1",
				provider: "zai",
				hasRefreshToken: false,
				usageData: {
					tokens_limit: { percentage: 33, resetAt: NOW + 1000 },
					time_limit: { percentage: 90, resetAt: NOW + 2000 },
				} as never,
			}),
		];

		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.contributing).toHaveLength(1);
		expect(five.contributing[0].pct).toBe(33);
		expect(five.fallback).toEqual([]);

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.contributing).toEqual([]);
		expect(seven.fallback).toEqual([
			{ accountId: "zai-1", name: "zai-1", provider: "zai" },
		]);
	});

	it("keeps two identically-named fallback accounts apart", () => {
		// Names are user-set. The row carries the account id so a consumer
		// deduping the two windows' fallback lists cannot collapse two accounts
		// into one.
		const accounts: AccountResponse[] = [
			mkAccount({
				id: "acc-8",
				name: "spare",
				provider: "claude-console-api",
				hasRefreshToken: false,
				usageData: null,
			}),
			mkAccount({
				id: "acc-9",
				name: "spare",
				provider: "openrouter",
				hasRefreshToken: false,
				usageData: null,
			}),
		];

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.fallback.map((f) => f.accountId)).toEqual(["acc-8", "acc-9"]);
	});

	describe("an account with no 5-hour window", () => {
		const weeklyOnly = (pct: number) =>
			({
				five_hour: null,
				seven_day: {
					utilization: pct,
					resets_at: new Date(NOW + 3 * 86_400_000).toISOString(),
				},
				limits: [
					{
						kind: "weekly_all",
						group: "weekly",
						percent: pct,
						resets_at: new Date(NOW + 3 * 86_400_000).toISOString(),
						scope: null,
						is_active: true,
					},
				],
			}) as never;

		it("is not applicable on the 5h window, and still reads on the weekly one", () => {
			const accounts = [
				mkAccount({ name: "ultra", usageData: weeklyOnly(40) }),
				mkAccount({
					name: "codex",
					provider: "codex",
					usageData: weeklyOnly(10),
				}),
			];

			const five = computePoolUsage(accounts, "five_hour", NOW);
			expect(five.notApplicable).toEqual(["ultra", "codex"]);
			expect(five.fallback).toEqual([]);
			expect(five.classes).toEqual([]);
			expect(five.excluded).toEqual([]);

			const seven = computePoolUsage(accounts, "seven_day", NOW);
			expect(seven.notApplicable).toEqual([]);
			expect(seven.contributing.map((c) => c.accountId)).toEqual([
				"ultra",
				"codex",
			]);
		});

		it("is not applicable on the 5h window even while paused or cooling", () => {
			// A paused or cooling account with no 5h window has no 5h bar of any kind.
			const accounts = [
				mkAccount({ name: "paused", paused: true, usageData: weeklyOnly(40) }),
				mkAccount({
					name: "cooling",
					rateLimitedUntil: NOW + 60_000,
					usageData: weeklyOnly(40),
				}),
				mkAccount({
					name: "max",
					usageData: {
						five_hour: {
							utilization: 30,
							resets_at: new Date(NOW + 3_600_000).toISOString(),
						},
						seven_day: { utilization: 10, resets_at: null },
					} as never,
				}),
			];

			const five = computePoolUsage(accounts, "five_hour", NOW);
			expect(five.notApplicable).toEqual(["paused", "cooling"]);
			expect(five.classes).toHaveLength(1);
			expect(five.classes[0].accounts.map((bar) => bar.accountId)).toEqual([
				"max",
			]);
			expect(five.classes[0].eligibleTotal).toBe(1);
		});

		it("keeps an unread or unrecognised 5h payload on today's path", () => {
			const accounts = [
				mkAccount({
					name: "missing-key",
					usageData: {
						seven_day: { utilization: 10, resets_at: null },
					} as never,
				}),
				mkAccount({ name: "no-data", usageData: null }),
			];

			const five = computePoolUsage(accounts, "five_hour", NOW);
			expect(five.notApplicable).toEqual([]);
			expect(
				five.classes[0].accounts.map((bar) => [bar.accountId, bar.state]),
			).toEqual([
				["missing-key", "unknown"],
				["no-data", "unknown"],
			]);
		});
	});

	it("claude-console-api goes to fallback for both pools", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "console",
				provider: "claude-console-api",
				hasRefreshToken: false,
				usageData: null,
			}),
		];

		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.fallback).toEqual([
			{
				accountId: "console",
				name: "console",
				provider: "claude-console-api",
			},
		]);
		expect(five.excluded).toEqual([]);
		expect(five.contributing).toEqual([]);

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.fallback).toEqual([
			{
				accountId: "console",
				name: "console",
				provider: "claude-console-api",
			},
		]);
	});

	it("Anthropic with seven_day.utilization null: contributing to 5h, no_usage_data for 7d", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "anthro",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 25, resets_at: null },
					seven_day: { utilization: null, resets_at: null },
				} as never,
			}),
		];

		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.contributing).toHaveLength(1);
		expect(five.contributing[0].pct).toBe(25);

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.contributing).toEqual([]);
		expect(seven.excluded).toEqual([
			{
				accountId: "anthro",
				name: "anthro",
				reason: "no_usage_data",
				resetMs: null,
			},
		]);
	});

	it("paused account → excluded reason paused", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "p",
				provider: "anthropic",
				paused: true,
				usageData: {
					five_hour: { utilization: 50, resets_at: null },
					seven_day: { utilization: 50, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.contributing).toEqual([]);
		expect(result.exhausted).toEqual([
			{ accountId: "p", name: "p", reason: "paused", resetMs: null },
		]);
		expect(result.excluded).toEqual([]);
		// Counted as capacity that cannot serve, never as a reporting account.
		expect(result.classes[0].capacityCount).toBe(1);
		expect(result.classes[0].reportingCount).toBe(0);
	});

	it("rate_limited account (rateLimitedUntil > now) counts as exhausted capacity", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "active",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 20, resets_at: null },
					seven_day: { utilization: 20, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "rl",
				provider: "anthropic",
				rateLimitedUntil: NOW + 60_000,
				usageData: {
					five_hour: { utilization: 90, resets_at: null },
					seven_day: { utilization: 90, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		// One account still reporting, at 20%, out of two with capacity.
		expect(result.classes[0].leastUsed).toEqual({
			accountId: "active",
			name: "active",
			pct: 20,
			resetMs: null,
		});
		expect(result.classes[0].reportingCount).toBe(1);
		expect(result.classes[0].capacityCount).toBe(2);
		expect(result.contributing).toHaveLength(1);
		expect(result.exhausted).toEqual([
			{
				accountId: "rl",
				name: "rl",
				reason: "rate_limited",
				resetMs: NOW + 60_000,
			},
		]);
		expect(result.excluded).toEqual([]);
	});

	it("token_expired requires hasRefreshToken=true and parsed time < now", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "te",
				provider: "anthropic",
				hasRefreshToken: true,
				tokenExpiresAt: new Date(NOW - 60_000).toISOString(),
				usageData: {
					five_hour: { utilization: 50, resets_at: null },
					seven_day: { utilization: 50, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.exhausted).toEqual([
			{ accountId: "te", name: "te", reason: "token_expired", resetMs: null },
		]);
		expect(result.excluded).toEqual([]);
		expect(result.classes[0].leastUsed).toBeNull();
	});

	it("usage_rate_limited when usageRateLimitedUntil > now AND no usageData", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "url",
				provider: "anthropic",
				usageRateLimitedUntil: NOW + 60_000,
				usageData: null,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.exhausted).toEqual([
			{
				accountId: "url",
				name: "url",
				reason: "usage_rate_limited",
				resetMs: NOW + 60_000,
			},
		]);
		expect(result.excluded).toEqual([]);
		expect(result.classes[0].leastUsed).toBeNull();
	});

	it("no_usage_data when eligible provider has usageData === null and is not rate-limited", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "nud",
				provider: "anthropic",
				usageData: null,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.excluded).toEqual([
			{ accountId: "nud", name: "nud", reason: "no_usage_data", resetMs: null },
		]);
	});

	it("API-key provider (hasRefreshToken=false) with tokenStatus=expired is NOT token_expired excluded", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "api-key",
				provider: "zai",
				hasRefreshToken: false,
				tokenStatus: "expired",
				tokenExpiresAt: new Date(NOW - 60_000).toISOString(),
				usageData: {
					tokens_limit: { percentage: 22, resetAt: NOW + 1000 },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.excluded).toEqual([]);
		expect(result.contributing).toHaveLength(1);
		expect(result.contributing[0].pct).toBe(22);
	});

	it("earliestResetMs filters nulls and picks min; earliestResetAccountName matches", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "a",
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 10,
						resets_at: new Date(NOW + 5_000_000).toISOString(),
					},
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "b",
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 20,
						resets_at: new Date(NOW + 1_000_000).toISOString(),
					},
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "c",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 30, resets_at: null },
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.earliestResetMs).toBe(NOW + 1_000_000);
		expect(result.earliestResetAccountName).toBe("b");
	});

	it("single contributing → it is both the least-used and the worst", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "solo",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 42, resets_at: null },
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.contributing).toHaveLength(1);
		expect(result.classes[0].leastUsed?.name).toBe("solo");
		expect(result.classes[0].leastUsed?.pct).toBe(42);
		expect(result.classes[0].worst?.pct).toBe(42);
		expect(result.classes[0].singlePointOfFailure).toBe(true);
	});

	it("Anthropic with seven_day_opus/seven_day_sonnet populated: only seven_day counts", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "anthro",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 10, resets_at: null },
					seven_day: { utilization: 50, resets_at: null },
					seven_day_opus: { utilization: 90, resets_at: null },
					seven_day_sonnet: { utilization: 99, resets_at: null },
					seven_day_oauth_apps: { utilization: 88, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "seven_day", NOW);
		expect(result.contributing).toHaveLength(1);
		expect(result.contributing[0].pct).toBe(50);
		expect(result.classes[0].leastUsed?.pct).toBe(50);
	});

	it("three contributing accounts 30/60/87 → least-used 30, worst 87", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "low",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 30, resets_at: null },
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "mid",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 60, resets_at: null },
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "high",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 87, resets_at: null },
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		// The class is headlined by the account with the most room, because that
		// is the one routing can still use. The mean (59) sits between three
		// accounts and describes none of them.
		expect(result.classes[0].leastUsed?.name).toBe("low");
		expect(result.classes[0].leastUsed?.pct).toBe(30);
		expect(result.classes[0].worst?.name).toBe("high");
		expect(result.classes[0].worst?.pct).toBe(87);
	});

	describe("atRisk projection", () => {
		const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
		const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;
		const HOUR_MS = 60 * 60 * 1000;

		const isoAt = (ms: number): string => new Date(ms).toISOString();

		/** One weekly reading, with the observation time the estimator needs. */
		function weeklyAccount(
			name: string,
			provider: string,
			pct: number,
			resetMs: number,
		): AccountResponse {
			return mkAccount({
				name,
				provider,
				usageData: {
					seven_day: { utilization: pct, resets_at: isoAt(resetMs) },
				} as never,
				usageAsOfIso: isoAt(NOW),
			});
		}

		it("withholds a projection built on minutes of evidence", () => {
			// Codex-1 as observed live: 1% used 623 s after the weekly window
			// started. Extrapolated that is a 17-hour run-out well inside the
			// week; measured, it is one reading's worth of noise.
			const resetMs = NOW - 623_000 + SEVEN_DAY_MS;
			const result = computePoolUsage(
				[weeklyAccount("codex-1", "codex", 1, resetMs)],
				"seven_day",
				NOW,
			);

			expect(result.atRisk).toEqual([]);
			expect(result.learning).toEqual([
				{
					accountId: "codex-1",
					name: "codex-1",
					pct: 1,
					resetMs,
					state: "learning",
				},
			]);
			expect(willRunOutCount(result, "seven_day")).toEqual({
				willRunOut: 0,
				capacity: 1,
				spent: 0,
				learning: 1,
			});
		});

		it("flags an unstarted window and refuses its sliding reset", () => {
			// Nothing spent and the structural start tracks the reading: the
			// provider re-stamps resets_at = now + 7d every poll, so naming it the
			// earliest reset would advertise a deadline that never arrives.
			const resetMs = NOW + SEVEN_DAY_MS;
			const result = computePoolUsage(
				[weeklyAccount("codex-2", "codex", 0, resetMs)],
				"seven_day",
				NOW,
			);

			expect(result.classes[0].accounts[0].unstarted).toBe(true);
			expect(result.learning).toHaveLength(1);
			expect(result.learning[0].state).toBe("unstarted");
			expect(result.classes[0].unstartedCount).toBe(1);
			expect(result.classes[0].earliestResetMs).toBeNull();
			expect(result.earliestResetMs).toBeNull();
		});

		it("still states the earliest reset a started window carries", () => {
			const startedResetMs = NOW + 2 * 24 * HOUR_MS;
			const result = computePoolUsage(
				[
					weeklyAccount("started", "codex", 40, startedResetMs),
					weeklyAccount("unstarted", "codex", 0, NOW + SEVEN_DAY_MS),
				],
				"seven_day",
				NOW,
			);

			expect(result.earliestResetMs).toBe(startedResetMs);
			expect(result.classes[0].earliestResetMs).toBe(startedResetMs);
			expect(result.classes[0].earliestResetAccountName).toBe("started");
			expect(result.classes[0].unstartedCount).toBe(1);
		});

		it("scopes the learning list to the class it is asked about", () => {
			const result = computePoolUsage(
				[
					weeklyAccount("codex-1", "codex", 1, NOW - 623_000 + SEVEN_DAY_MS),
					weeklyAccount(
						"claude-1",
						"anthropic",
						2,
						NOW - 623_000 + SEVEN_DAY_MS,
					),
				],
				"seven_day",
				NOW,
			);
			expect(result.learning.map((l) => l.accountId).sort()).toEqual([
				"claude-1",
				"codex-1",
			]);

			for (const pool of result.classes) {
				const scoped = scopeResultToClass(result, pool);
				expect(scoped.learning.map((l) => l.accountId)).toEqual(
					pool.accounts.map((a) => a.accountId),
				);
			}
		});

		it("reproduces the live all-learning Codex pool", () => {
			// 2026-09-05T14:09Z: one account 623 s into its week at 1%, one that
			// has not started. Nothing is projectable, one reset is real.
			const codex1ResetMs = NOW - 623_000 + SEVEN_DAY_MS;
			const result = computePoolUsage(
				[
					weeklyAccount("codex-1", "codex", 1, codex1ResetMs),
					weeklyAccount("codex-2", "codex", 0, NOW + SEVEN_DAY_MS),
				],
				"seven_day",
				NOW,
			);

			expect(willRunOutCount(result, "seven_day")).toEqual({
				willRunOut: 0,
				capacity: 2,
				spent: 0,
				learning: 2,
			});
			expect(result.classes[0].unstartedCount).toBe(1);
			// Only the UNSTARTED bar is kept out of the reset candidates: a
			// learning account whose window is genuinely running still has a real
			// deadline.
			expect(result.earliestResetMs).toBe(codex1ResetMs);
		});

		it("re-anchors the weekly at-risk projection at a served burn anchor", () => {
			// Gift reset 12h ago (60% → ~0), then 40% burned since. Structurally,
			// 40% over 5.5 elapsed days clears the reset with days to spare; the
			// anchored pace of 40%/12h exhausts 18h out — inside the 36h left.
			const resetMs = NOW + 1.5 * 24 * HOUR_MS;
			const account = mkAccount({
				name: "gifted",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 5, resets_at: null },
					seven_day: {
						utilization: 40,
						resets_at: new Date(resetMs).toISOString(),
					},
				} as never,
				usageAsOfIso: new Date(NOW).toISOString(),
				burnAnchors: {
					sevenDay: {
						anchorMs: NOW - 12 * HOUR_MS,
						anchorPct: 0,
						windowResetMs: resetMs,
					},
				},
			});

			const withAnchor = computePoolUsage([account], "seven_day", NOW);
			expect(withAnchor.atRisk).toHaveLength(1);
			expect(withAnchor.atRisk[0].exhaustsAtMs).toBe(NOW + 18 * HOUR_MS);

			const plain = mkAccount({
				...account,
				burnAnchors: null,
			});
			const without = computePoolUsage([plain], "seven_day", NOW);
			expect(without.atRisk).toHaveLength(0);
		});

		it("ignores an anchor keyed to another window instance", () => {
			const resetMs = NOW + 1.5 * 24 * HOUR_MS;
			const account = mkAccount({
				name: "stale-anchored",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 5, resets_at: null },
					seven_day: {
						utilization: 40,
						resets_at: new Date(resetMs).toISOString(),
					},
				} as never,
				usageAsOfIso: new Date(NOW).toISOString(),
				burnAnchors: {
					sevenDay: {
						anchorMs: NOW - 12 * HOUR_MS,
						anchorPct: 0,
						// The PREVIOUS window's reset: must not re-anchor this one.
						windowResetMs: resetMs - SEVEN_DAY_MS,
					},
				},
			});

			const result = computePoolUsage([account], "seven_day", NOW);
			expect(result.atRisk).toHaveLength(0);
		});

		function mkAnthropicAt(
			name: string,
			pct: number,
			resetMs: number | null,
		): AccountResponse {
			return mkAccount({
				name,
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: pct,
						resets_at: resetMs == null ? null : new Date(resetMs).toISOString(),
					},
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			});
		}

		it("flags account burning faster than linear pace as at-risk", () => {
			// 4.5h elapsed of a 5h window, 90% used → time-to-exhaust 30m, remaining 30m
			// Use 91% to push timeToExhaust strictly below remaining.
			const elapsedMs = 4.5 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("burner", 91, resetMs);

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.atRisk).toHaveLength(1);
			expect(result.atRisk[0].name).toBe("burner");
			expect(result.atRisk[0].pct).toBe(91);
			expect(result.atRisk[0].resetMs).toBe(resetMs);
			expect(result.atRisk[0].remainingMs).toBe(FIVE_HOUR_MS - elapsedMs);
			expect(result.atRisk[0].exhaustsAtMs).toBeGreaterThan(NOW);
			expect(result.atRisk[0].exhaustsAtMs).toBeLessThan(resetMs);
		});

		it("does not flag account on linear pace boundary (timeToExhaust === remaining)", () => {
			// 1h elapsed of 5h window, 20% used → on perfect linear pace; will exactly
			// reach 100% at reset. timeToExhaustMs === remainingMs, not strictly less.
			const elapsedMs = 1 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("steady", 20, resetMs);

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.atRisk).toEqual([]);
		});

		it("does not flag account strictly under linear pace", () => {
			// 1h elapsed of 5h window, 10% used → timeToExhaust = 9h, remaining = 4h.
			// Far under pace; should never appear in atRisk.
			const elapsedMs = 1 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("slow", 10, resetMs);

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.contributing).toHaveLength(1);
			expect(result.atRisk).toEqual([]);
		});

		it("skips contributing accounts with resetMs === null", () => {
			const account = mkAnthropicAt("nullreset", 95, null);

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.contributing).toHaveLength(1);
			expect(result.atRisk).toEqual([]);
		});

		it("skips contributing accounts with 0% usage (no rate to project)", () => {
			const elapsedMs = 1 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("idle", 0, resetMs);

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.atRisk).toEqual([]);
		});

		it("does not include exhausted accounts in atRisk (they are already in exhausted)", () => {
			const elapsedMs = 4.5 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const burner = mkAnthropicAt("burner", 95, resetMs);
			const exhaustedAccount = mkAccount({
				name: "exh",
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 100,
						resets_at: new Date(NOW + 60_000).toISOString(),
					},
					seven_day: { utilization: 0, resets_at: null },
				} as never,
			});

			const result = computePoolUsage(
				[burner, exhaustedAccount],
				"five_hour",
				NOW,
			);

			expect(result.atRisk).toHaveLength(1);
			expect(result.atRisk[0].name).toBe("burner");
			expect(result.exhausted.map((e) => e.name)).toContain("exh");
		});

		it("projects 7d window correctly using SEVEN_DAY_MS", () => {
			// 6 days elapsed of 7d window, 95% used → timeToExhaust ≈ 6d * 0.05/0.95 ≈ 7.6h
			// remaining = 24h, so 7.6h < 24h → at risk.
			const elapsedMs = 6 * 24 * 60 * 60 * 1000;
			const resetMs = NOW + (SEVEN_DAY_MS - elapsedMs);
			const account = mkAccount({
				name: "weekly-burner",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 0, resets_at: null },
					seven_day: {
						utilization: 95,
						resets_at: new Date(resetMs).toISOString(),
					},
				} as never,
			});

			const result = computePoolUsage([account], "seven_day", NOW);

			expect(result.atRisk).toHaveLength(1);
			expect(result.atRisk[0].name).toBe("weekly-burner");
			expect(result.atRisk[0].resetMs).toBe(resetMs);
		});

		// The at-risk list reads the same shared estimator the progress bars and
		// the forecast lines do, so a trustworthy server-side regression outranks
		// the lifetime average here too. Before that, this list was the only
		// surface still projecting purely from the window-long average, and it
		// could flag an account the bar next to it called safe.
		it("prefers a usable regression prediction over the lifetime average", () => {
			// One hour into a five-hour window at 20%: exactly on flat pace, so the
			// lifetime average projects exhaustion AT the reset and flags nothing.
			// The recent slope is far steeper and runs out an hour from now.
			const elapsedMs = 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("recent-burst", 20, resetMs);
			account.prediction = {
				fiveHour: {
					state: "rising",
					slopePerHour: 80,
					etaExhaustMs: NOW + 60 * 60 * 1000,
					predictedAtReset: null,
					resetsAtMs: resetMs,
					willExhaustBeforeReset: true,
					lowConfidence: false,
				},
			};

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.atRisk).toHaveLength(1);
			expect(result.atRisk[0].name).toBe("recent-burst");
			expect(result.atRisk[0].exhaustsAtMs).toBe(NOW + 60 * 60 * 1000);
			expect(result.atRisk[0].timeToExhaustMs).toBe(60 * 60 * 1000);
		});

		it("clears an at-risk flag when the recent trend has gone flat", () => {
			// 91% at 4.5h in: the lifetime average projects exhaustion before the
			// reset. The account has since gone idle, so the regression holds flat
			// and there is nothing to warn about.
			const elapsedMs = 4.5 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("gone-idle", 91, resetMs);
			account.prediction = {
				fiveHour: {
					state: "stable",
					slopePerHour: 0,
					etaExhaustMs: null,
					predictedAtReset: null,
					resetsAtMs: resetMs,
					willExhaustBeforeReset: false,
					lowConfidence: false,
				},
			};

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.atRisk).toEqual([]);
		});

		it("keeps the lifetime average when the prediction is untrustworthy", () => {
			const elapsedMs = 4.5 * 60 * 60 * 1000;
			const resetMs = NOW + (FIVE_HOUR_MS - elapsedMs);
			const account = mkAnthropicAt("burner", 91, resetMs);
			account.prediction = {
				fiveHour: {
					state: "stable",
					slopePerHour: 0,
					etaExhaustMs: null,
					predictedAtReset: null,
					resetsAtMs: resetMs,
					willExhaustBeforeReset: false,
					// Low-confidence fits never replace the lifetime average.
					lowConfidence: true,
				},
			};

			const result = computePoolUsage([account], "five_hour", NOW);

			expect(result.atRisk).toHaveLength(1);
			expect(result.atRisk[0].name).toBe("burner");
		});
	});

	it("contributes a limits[]-only anthropic account to both pools via the normalizer", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "limits-only",
				provider: "anthropic",
				usageData: {
					limits: [
						{
							kind: "session",
							group: "session",
							percent: 40,
							resets_at: new Date(NOW + 1_000_000).toISOString(),
							scope: null,
							is_active: true,
						},
						{
							kind: "weekly_all",
							group: "weekly",
							percent: 70,
							resets_at: new Date(NOW + 2_000_000).toISOString(),
							scope: null,
							is_active: true,
						},
					],
				} as never,
			}),
		];

		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.contributing).toEqual([
			{
				accountId: "limits-only",
				name: "limits-only",
				pct: 40,
				resetMs: NOW + 1_000_000,
			},
		]);

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.contributing).toEqual([
			{
				accountId: "limits-only",
				name: "limits-only",
				pct: 70,
				resetMs: NOW + 2_000_000,
			},
		]);
	});

	it("marks a limits[]-only account at 100% weekly as seven_day_exhausted", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "limits-exhausted",
				provider: "anthropic",
				usageData: {
					limits: [
						{
							kind: "session",
							group: "session",
							percent: 10,
							resets_at: null,
							scope: null,
							is_active: true,
						},
						{
							kind: "weekly_all",
							group: "weekly",
							percent: 100,
							resets_at: new Date(NOW + 5_000_000).toISOString(),
							scope: null,
							is_active: true,
						},
					],
				} as never,
			}),
		];

		const result = computePoolUsage(accounts, "five_hour", NOW);
		expect(result.exhausted).toEqual([
			{
				accountId: "limits-exhausted",
				name: "limits-exhausted",
				reason: "seven_day_exhausted",
				resetMs: NOW + 5_000_000,
			},
		]);
	});

	it("counts accounts exhausted in another quota window as unavailable 5h capacity", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "codex",
				provider: "codex",
				usageData: {
					five_hour: { utilization: 28, resets_at: null },
					seven_day: { utilization: 35, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "weekly-exhausted",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 31, resets_at: null },
					seven_day: {
						utilization: 100,
						resets_at: new Date(NOW + 5_000_000).toISOString(),
					},
				} as never,
			}),
			mkAccount({
				name: "five-hour-exhausted",
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 100,
						resets_at: new Date(NOW + 1_000_000).toISOString(),
					},
					seven_day: { utilization: 30, resets_at: null },
				} as never,
			}),
			mkAccount({
				name: "both-exhausted",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 0, resets_at: null },
					seven_day: { utilization: 100, resets_at: null },
				} as never,
			}),
		];

		const fiveHour = computePoolUsage(accounts, "five_hour", NOW);
		expect(fiveHour.contributing).toEqual([
			{ accountId: "codex", name: "codex", pct: 28, resetMs: null },
		]);
		expect(fiveHour.exhausted).toEqual([
			{
				accountId: "weekly-exhausted",
				name: "weekly-exhausted",
				reason: "seven_day_exhausted",
				resetMs: NOW + 5_000_000,
			},
			{
				accountId: "five-hour-exhausted",
				name: "five-hour-exhausted",
				reason: "five_hour_exhausted",
				resetMs: NOW + 1_000_000,
			},
			{
				accountId: "both-exhausted",
				name: "both-exhausted",
				reason: "seven_day_exhausted",
				resetMs: null,
			},
		]);
		expect(fiveHour.earliestResetMs).toBe(NOW + 1_000_000);
		expect(fiveHour.earliestResetAccountName).toBe("five-hour-exhausted");

		const sevenDay = computePoolUsage(accounts, "seven_day", NOW);
		expect(sevenDay.contributing).toEqual([
			{ accountId: "codex", name: "codex", pct: 35, resetMs: null },
		]);
		expect(sevenDay.exhausted).toEqual([
			{
				accountId: "weekly-exhausted",
				name: "weekly-exhausted",
				reason: "seven_day_exhausted",
				resetMs: NOW + 5_000_000,
			},
			{
				accountId: "five-hour-exhausted",
				name: "five-hour-exhausted",
				reason: "five_hour_exhausted",
				resetMs: NOW + 1_000_000,
			},
			{
				accountId: "both-exhausted",
				name: "both-exhausted",
				reason: "seven_day_exhausted",
				resetMs: null,
			},
		]);
		expect(sevenDay.earliestResetMs).toBe(NOW + 1_000_000);
		expect(sevenDay.earliestResetAccountName).toBe("five-hour-exhausted");
	});
});

describe("computeFamilyWeeklyUsage", () => {
	const FUTURE_RESET = NOW + 3 * 86_400_000;

	function scopedEntry(
		displayName: string,
		percent: number,
		resetMs: number = FUTURE_RESET,
	) {
		return {
			kind: "weekly_scoped",
			group: "weekly",
			percent,
			resets_at: resetMs == null ? null : new Date(resetMs).toISOString(),
			scope: {
				model: {
					id: displayName.toLowerCase().replace(/\s+/g, "-"),
					display_name: displayName,
				},
			},
			is_active: true,
		};
	}

	function mkScopedAccount(
		name: string,
		entries: ReturnType<typeof scopedEntry>[],
		partial: Partial<AccountResponse> = {},
	): AccountResponse {
		return mkAccount({
			name,
			provider: "anthropic",
			usageData: { limits: entries } as never,
			...partial,
		});
	}

	it("returns [] when no account has weekly_scoped windows", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "flat",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 10, resets_at: null },
					seven_day: { utilization: 20, resets_at: null },
				} as never,
			}),
		];
		expect(computeFamilyWeeklyUsage(accounts, NOW)).toEqual([]);
	});

	it("single account + single family → one entry, not elevated", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("acct-a", [scopedEntry("Fable", 45)]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result).toHaveLength(1);
		expect(result[0].family).toBe("fable");
		expect(result[0].label).toBe("Fable");
		expect(result[0].worstPct).toBe(45);
		expect(result[0].worstAccountName).toBe("acct-a");
		expect(result[0].earliestResetMs).toBe(FUTURE_RESET);
		expect(result[0].elevated).toBe(false);
		expect(result[0].accounts).toHaveLength(1);
		expect(result[0].accounts[0]).toEqual({
			accountId: "acct-a",
			name: "acct-a",
			pct: 45,
			resetMs: FUTURE_RESET,
			exhaustsAtMs: null,
		});
	});

	it("two accounts same family → worst pct + accounts sorted desc", () => {
		const earlyReset = NOW + 1 * 86_400_000;
		const accounts: AccountResponse[] = [
			mkScopedAccount("low", [scopedEntry("Fable", 30, earlyReset)]),
			mkScopedAccount("high", [scopedEntry("Fable", 92)]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result).toHaveLength(1);
		expect(result[0].family).toBe("fable");
		expect(result[0].worstPct).toBe(92);
		expect(result[0].worstAccountName).toBe("high");
		expect(result[0].earliestResetMs).toBe(earlyReset);
		expect(result[0].accounts.map((a) => a.pct)).toEqual([92, 30]);
		expect(result[0].accounts.map((a) => a.name)).toEqual(["high", "low"]);
	});

	it("two accounts different families → two entries sorted desc by worstPct", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("fab", [scopedEntry("Fable", 40)]),
			mkScopedAccount("op", [scopedEntry("Claude Opus 4.8", 88)]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result).toHaveLength(2);
		expect(result[0].family).toBe("opus");
		expect(result[0].worstPct).toBe(88);
		expect(result[1].family).toBe("fable");
		expect(result[1].worstPct).toBe(40);
	});

	it("elevated boundary: 80 true, 79 false, 100 true", () => {
		const at80 = computeFamilyWeeklyUsage(
			[mkScopedAccount("a", [scopedEntry("Fable", 80)])],
			NOW,
		);
		expect(at80[0].elevated).toBe(true);
		expect(FAMILY_WEEKLY_ELEVATED_THRESHOLD_PCT).toBe(80);

		const at79 = computeFamilyWeeklyUsage(
			[mkScopedAccount("a", [scopedEntry("Fable", 79)])],
			NOW,
		);
		expect(at79[0].elevated).toBe(false);

		const at100 = computeFamilyWeeklyUsage(
			[mkScopedAccount("a", [scopedEntry("Fable", 100)])],
			NOW,
		);
		expect(at100[0].elevated).toBe(true);
	});

	it("excludes paused and rate-limited accounts", () => {
		const paused = computeFamilyWeeklyUsage(
			[
				mkScopedAccount("paused", [scopedEntry("Fable", 99)], {
					paused: true,
				}),
			],
			NOW,
		);
		expect(paused).toEqual([]);

		const rl = computeFamilyWeeklyUsage(
			[
				mkScopedAccount("rl", [scopedEntry("Fable", 99)], {
					rateLimitedUntil: NOW + 60_000,
				}),
			],
			NOW,
		);
		expect(rl).toEqual([]);
	});

	it("surfaces a family limit even when the account-wide weekly window is healthy", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "mixed",
				provider: "anthropic",
				usageData: {
					limits: [
						{
							kind: "weekly_all",
							group: "weekly",
							percent: 20,
							resets_at: new Date(FUTURE_RESET).toISOString(),
							scope: null,
							is_active: true,
						},
						scopedEntry("Fable", 100),
					],
				} as never,
			}),
		];

		const seven = computePoolUsage(accounts, "seven_day", NOW);
		// Account-wide weekly stays healthy at 20% (family limit does not fold in).
		expect(seven.classes[0].leastUsed?.pct).toBe(20);
		expect(seven.familyWeekly).toHaveLength(1);
		expect(seven.familyWeekly[0].family).toBe("fable");
		expect(seven.familyWeekly[0].worstPct).toBe(100);
		expect(seven.familyWeekly[0].elevated).toBe(true);
	});

	it("excludes weekly_scoped entries with a PAST resets_at (normalizer drops them)", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("stale", [
				scopedEntry("Fable", 99, NOW - 1 * 86_400_000),
			]),
		];
		expect(computeFamilyWeeklyUsage(accounts, NOW)).toEqual([]);
	});

	it("counts exhausted and elevated accounts separately from worstPct", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("out", [scopedEntry("Fable", 100)]),
			mkScopedAccount("high", [scopedEntry("Fable", 88)]),
			mkScopedAccount("fine-a", [scopedEntry("Fable", 12)]),
			mkScopedAccount("fine-b", [scopedEntry("Fable", 5)]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result).toHaveLength(1);
		// worstPct is ONE account; the counts are what make it a pool statement.
		expect(result[0].worstPct).toBe(100);
		expect(result[0].accounts).toHaveLength(4);
		expect(result[0].exhaustedCount).toBe(1);
		expect(result[0].elevatedCount).toBe(2);
	});

	it("exhaustedCount is 0 while the family is merely elevated", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("high", [scopedEntry("Fable", 99)]),
			mkScopedAccount("fine", [scopedEntry("Fable", 10)]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result[0].exhaustedCount).toBe(0);
		expect(result[0].elevatedCount).toBe(1);
		expect(result[0].elevated).toBe(true);
	});

	it("excludes accounts whose account-wide weekly window is exhausted", () => {
		const spentAccountWide = mkAccount({
			name: "acct-wide-spent",
			provider: "anthropic",
			usageData: {
				limits: [
					{
						kind: "weekly_all",
						group: "weekly",
						percent: 100,
						resets_at: new Date(FUTURE_RESET).toISOString(),
						scope: null,
						is_active: true,
					},
					scopedEntry("Fable", 100),
				],
			} as never,
		});
		const healthy = mkScopedAccount("healthy", [scopedEntry("Fable", 20)]);

		const result = computeFamilyWeeklyUsage([spentAccountWide, healthy], NOW);
		// The spent account cannot serve ANY family, so it must not drive the
		// family headline — the tile already reports it under `exhausted`.
		expect(result).toHaveLength(1);
		expect(result[0].worstPct).toBe(20);
		expect(result[0].accounts.map((a) => a.name)).toEqual(["healthy"]);
		expect(result[0].exhaustedCount).toBe(0);
		expect(result[0].elevated).toBe(false);

		const seven = computePoolUsage(
			[spentAccountWide, healthy],
			"seven_day",
			NOW,
		);
		expect(seven.exhausted.map((e) => e.name)).toContain("acct-wide-spent");
		expect(seven.familyWeekly).toEqual(result);
	});

	it("excludes accounts whose account-wide 5h window is exhausted", () => {
		const accounts: AccountResponse[] = [
			mkAccount({
				name: "five-spent",
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 100, resets_at: null },
					seven_day: { utilization: 30, resets_at: null },
					limits: [scopedEntry("Fable", 100)],
				} as never,
			}),
		];
		expect(computeFamilyWeeklyUsage(accounts, NOW)).toEqual([]);
	});

	it("collapses one account's Mythos + Fable windows into a single row", () => {
		// getModelFamily() maps Mythos-class display names onto "fable", so ONE
		// account can report two scoped windows for the same family. Two rows would
		// make `accounts.length` read as two accounts in the badge denominator.
		const accounts: AccountResponse[] = [
			mkScopedAccount("solo", [
				scopedEntry("Fable", 100),
				scopedEntry("Mythos 5", 20),
			]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result).toHaveLength(1);
		expect(result[0].family).toBe("fable");
		expect(result[0].accounts).toHaveLength(1);
		expect(result[0].accounts[0].name).toBe("solo");
		// The binding (highest) window wins.
		expect(result[0].accounts[0].pct).toBe(100);
		expect(result[0].worstPct).toBe(100);
		expect(result[0].exhaustedCount).toBe(1);
		expect(result[0].elevatedCount).toBe(1);
	});

	it("dedupes by account id, so same-named distinct accounts stay separate rows", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("dupe-name", [scopedEntry("Fable", 90)], { id: "id-1" }),
			mkScopedAccount("dupe-name", [scopedEntry("Fable", 20)], { id: "id-2" }),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result[0].accounts).toHaveLength(2);
		expect(result[0].accounts.map((a) => a.pct)).toEqual([90, 20]);
	});

	it("keeps the sooner-clearing window when an account's two rows tie on pct", () => {
		const early = NOW + 1 * 86_400_000;
		const late = NOW + 5 * 86_400_000;
		const accounts: AccountResponse[] = [
			mkScopedAccount("solo", [
				scopedEntry("Fable", 88, late),
				scopedEntry("Mythos 5", 88, early),
			]),
		];
		const result = computeFamilyWeeklyUsage(accounts, NOW);
		expect(result[0].accounts).toHaveLength(1);
		expect(result[0].accounts[0].resetMs).toBe(early);
	});

	it("computePoolUsage familyWeekly is [] for five_hour even when seven_day is non-empty", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("a", [scopedEntry("Fable", 60)]),
		];
		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.familyWeekly).toEqual([]);
		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.familyWeekly.length).toBeGreaterThan(0);
	});

	it("computePoolUsage seven_day familyWeekly deep-equals computeFamilyWeeklyUsage", () => {
		const accounts: AccountResponse[] = [
			mkScopedAccount("a", [scopedEntry("Fable", 60)]),
			mkScopedAccount("b", [scopedEntry("Claude Opus 4.8", 91)]),
		];
		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.familyWeekly).toEqual(computeFamilyWeeklyUsage(accounts, NOW));
	});

	describe("at-risk projection", () => {
		const DAY = 86_400_000;
		// A reset 3 days out puts the scoped window's start 4 days BEHIND now
		// (scoped weeklies are 7 days), so `elapsed` is 4d and the lifetime
		// average is exactly (100 - pct) / pct * 4d. Every expectation below is
		// derived from those two numbers rather than from the implementation.
		const RESET_3D = NOW + 3 * DAY;

		it("projects an account past its scoped reset and reports the instant", () => {
			// 80% over 4d burns 20%/d, so the remaining 20% takes 1d — inside the
			// 3d left on the window.
			const result = computeFamilyWeeklyUsage(
				[mkScopedAccount("hot", [scopedEntry("Fable", 80, RESET_3D)])],
				NOW,
			);
			expect(result).toHaveLength(1);
			expect(result[0].accounts[0].exhaustsAtMs).toBe(NOW + DAY);
			expect(result[0].atRiskCount).toBe(1);
			expect(result[0].learningCount).toBe(0);
			expect(result[0].soonestExhaustsAtMs).toBe(NOW + DAY);
		});

		it("withholds a family projection built on minutes of evidence", () => {
			// 1% used 623 s in extrapolates to a 17-hour run-out inside the week.
			// Dropping it from atRiskCount without saying so would read as "this
			// family is fine"; the count says which it is.
			const resetMs = NOW - 623_000 + 7 * DAY;
			const result = computeFamilyWeeklyUsage(
				[mkScopedAccount("young", [scopedEntry("Fable", 1, resetMs)])],
				NOW,
			);

			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].atRiskCount).toBe(0);
			expect(result[0].learningCount).toBe(1);
		});

		it("leaves an account that clears its reset unprojected", () => {
			// 50% over 4d needs another 4d for the rest, but the window resets in 3d.
			const result = computeFamilyWeeklyUsage(
				[mkScopedAccount("steady", [scopedEntry("Fable", 50, RESET_3D)])],
				NOW,
			);
			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].atRiskCount).toBe(0);
			expect(result[0].soonestExhaustsAtMs).toBeNull();
		});

		it("does not count an already-exhausted account as at risk", () => {
			// >=100% is spent, not projected to become spent: it belongs to
			// exhaustedCount, and double-counting it here would inflate the
			// user-visible "N of M projected to run out".
			const result = computeFamilyWeeklyUsage(
				[mkScopedAccount("spent", [scopedEntry("Fable", 100, RESET_3D)])],
				NOW,
			);
			expect(result[0].exhaustedCount).toBe(1);
			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].atRiskCount).toBe(0);
			expect(result[0].soonestExhaustsAtMs).toBeNull();
		});

		it("reports 0% as unprojected rather than as an immediate run-out", () => {
			const result = computeFamilyWeeklyUsage(
				[mkScopedAccount("idle", [scopedEntry("Fable", 0, RESET_3D)])],
				NOW,
			);
			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].atRiskCount).toBe(0);
			// 0% is no evidence of burn, so the account is waiting for evidence
			// rather than known to be safe.
			expect(result[0].learningCount).toBe(1);
		});

		it("counts each at-risk account and takes the soonest instant", () => {
			// Both burn past the reset; 90% over 4d has ~10.7h left, 80% has 1d,
			// so the soonest is the 90% account.
			const result = computeFamilyWeeklyUsage(
				[
					mkScopedAccount("later", [scopedEntry("Fable", 80, RESET_3D)]),
					mkScopedAccount("sooner", [scopedEntry("Fable", 90, RESET_3D)]),
					mkScopedAccount("fine", [scopedEntry("Fable", 50, RESET_3D)]),
				],
				NOW,
			);
			expect(result).toHaveLength(1);
			expect(result[0].accounts).toHaveLength(3);
			expect(result[0].atRiskCount).toBe(2);
			const sooner = result[0].accounts.find((a) => a.name === "sooner");
			expect(result[0].soonestExhaustsAtMs).toBe(
				sooner?.exhaustsAtMs ?? Number.NaN,
			);
			expect(result[0].soonestExhaustsAtMs).toBe(NOW + (10 / 90) * 4 * DAY);
		});

		it("projects each family independently", () => {
			const result = computeFamilyWeeklyUsage(
				[
					mkScopedAccount("multi", [
						scopedEntry("Fable", 80, RESET_3D),
						scopedEntry("Claude Opus 4.8", 50, RESET_3D),
					]),
				],
				NOW,
			);
			const fable = result.find((f) => f.family === "fable");
			const opus = result.find((f) => f.family !== "fable");
			expect(fable?.atRiskCount).toBe(1);
			expect(fable?.soonestExhaustsAtMs).toBe(NOW + DAY);
			expect(opus?.atRiskCount).toBe(0);
			expect(opus?.soonestExhaustsAtMs).toBeNull();
		});

		it("projects across every window folded into one family, not just the binding one", () => {
			// Both display names normalize to `fable`. The 90% window BINDS the
			// displayed percent but clears in 12h, so it is not projected to exhaust
			// ((10/90) * 6.5d elapsed ~= 17h > 12h). The 80% window is the one that
			// actually runs out, in 1d. Taking only the binding window's projection
			// would report this account as not at risk at all.
			const result = computeFamilyWeeklyUsage(
				[
					mkScopedAccount("dual", [
						scopedEntry("Fable", 90, NOW + 12 * 3_600_000),
						scopedEntry("Mythos 5", 80, RESET_3D),
					]),
				],
				NOW,
			);
			expect(result).toHaveLength(1);
			expect(result[0].family).toBe("fable");
			// The binding window still owns the displayed percent and reset.
			expect(result[0].accounts).toHaveLength(1);
			expect(result[0].accounts[0].pct).toBe(90);
			expect(result[0].accounts[0].resetMs).toBe(NOW + 12 * 3_600_000);
			// ...but the projection comes from the window that actually runs out.
			expect(result[0].accounts[0].exhaustsAtMs).toBe(NOW + DAY);
			expect(result[0].atRiskCount).toBe(1);
			expect(result[0].soonestExhaustsAtMs).toBe(NOW + DAY);
		});

		it("never reports an account as both exhausted and at risk for one family", () => {
			// Fable at 100% binds the row; Mythos at 80% would fold in a 1d
			// projection. Counting both would put one account in exhaustedCount AND
			// atRiskCount, and print a run-out time beside the 100% on the same row.
			const result = computeFamilyWeeklyUsage(
				[
					mkScopedAccount("spent-and-burning", [
						scopedEntry("Fable", 100, RESET_3D),
						scopedEntry("Mythos 5", 80, RESET_3D),
					]),
				],
				NOW,
			);
			expect(result).toHaveLength(1);
			expect(result[0].accounts).toHaveLength(1);
			expect(result[0].accounts[0].pct).toBe(100);
			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].exhaustedCount).toBe(1);
			expect(result[0].atRiskCount).toBe(0);
			expect(result[0].soonestExhaustsAtMs).toBeNull();
		});

		it("withholds the run-out instant when one folded window is still learning", () => {
			// Fable at 80% over 4d projects a 1d run-out; Mythos at 0% has no
			// measured burn. The fold takes the EARLIEST instant, and the unmeasured
			// window could have been the earliest, so the account is learning, not
			// at risk: it must not sit in BOTH atRiskCount and learningCount, and
			// the row must not carry the confident window's instant.
			const result = computeFamilyWeeklyUsage(
				[
					mkScopedAccount("mixed-learning", [
						scopedEntry("Fable", 80, RESET_3D),
						scopedEntry("Mythos 5", 0, RESET_3D),
					]),
				],
				NOW,
			);
			expect(result).toHaveLength(1);
			expect(result[0].family).toBe("fable");
			expect(result[0].accounts).toHaveLength(1);
			expect(result[0].accounts[0].pct).toBe(80);
			expect(result[0].learningCount).toBe(1);
			expect(result[0].atRiskCount).toBe(0);
			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].soonestExhaustsAtMs).toBeNull();
		});

		it("keeps a folded family unprojected when no constituent window runs out", () => {
			const result = computeFamilyWeeklyUsage(
				[
					mkScopedAccount("dual-safe", [
						scopedEntry("Fable", 90, NOW + 12 * 3_600_000),
						scopedEntry("Mythos 5", 50, RESET_3D),
					]),
				],
				NOW,
			);
			expect(result[0].accounts[0].exhaustsAtMs).toBeNull();
			expect(result[0].atRiskCount).toBe(0);
			expect(result[0].soonestExhaustsAtMs).toBeNull();
		});

		it("drops a window whose reset has already passed rather than projecting it", () => {
			// normalizeWeeklyScoped rejects `resets_at <= now`, so the family never
			// reaches the bucket at all — there is no row to project from, and in
			// particular no row that would be projected against a reset in the past.
			expect(
				computeFamilyWeeklyUsage(
					[mkScopedAccount("stale", [scopedEntry("Fable", 80, NOW - DAY)])],
					NOW,
				),
			).toEqual([]);
		});
	});

	describe("pickBindingScopedLimit", () => {
		const DAY = 86_400_000;

		function limit(
			percent: number,
			resetsAtMs: number,
			displayName = "Fable",
		): ScopedFamilyLimit {
			return {
				family: "fable",
				percent,
				resetsAtMs,
				isActive: true,
				displayName,
			};
		}

		it("returns null for no limits", () => {
			expect(pickBindingScopedLimit([])).toBeNull();
		});

		it("takes the highest percent", () => {
			const binding = pickBindingScopedLimit([
				limit(40, NOW + DAY),
				limit(70, NOW + 3 * DAY, "Mythos"),
			]);
			expect(binding?.percent).toBe(70);
		});

		it("breaks a percent tie on the earlier reset", () => {
			const binding = pickBindingScopedLimit([
				limit(55, NOW + 3 * DAY),
				limit(55, NOW + DAY, "Mythos"),
			]);
			expect(binding?.displayName).toBe("Mythos");
		});
	});

	describe("listLiveScopedFamilies", () => {
		it("lists every family reported, deduplicated, with its label", () => {
			const families = listLiveScopedFamilies(
				[
					mkScopedAccount("a", [
						scopedEntry("Fable", 20),
						scopedEntry("Claude Opus 5", 30),
					]),
					mkScopedAccount("b", [scopedEntry("Fable", 60)]),
				],
				NOW,
			);

			expect(families).toEqual([
				{ family: "fable", displayName: "Fable" },
				{ family: "opus", displayName: "Claude Opus 5" },
			]);
		});

		it("keeps a paused account's family — the chart is not the aggregate", () => {
			// computeFamilyWeeklyUsage excludes unavailable accounts from the
			// NUMBER; the panel still has to exist so its recorded history can be
			// read.
			const families = listLiveScopedFamilies(
				[mkScopedAccount("p", [scopedEntry("Fable", 90)], { paused: true })],
				NOW,
			);

			expect(families.map((f) => f.family)).toEqual(["fable"]);
		});

		it("ignores accounts with no usage data or no scoped windows", () => {
			expect(
				listLiveScopedFamilies(
					[
						mkAccount({ name: "empty", provider: "anthropic" }),
						mkAccount({
							name: "flat",
							provider: "anthropic",
							usageData: {
								five_hour: { utilization: 10, resets_at: null },
								seven_day: { utilization: 20, resets_at: null },
							} as never,
						}),
					],
					NOW,
				),
			).toEqual([]);
		});
	});

	describe("mergeScopedFamilies", () => {
		it("unions live and recorded families, sorted by family", () => {
			expect(
				mergeScopedFamilies(
					[{ family: "opus", displayName: "Claude Opus 5" }],
					[{ family: "fable", displayName: "Fable" }],
				),
			).toEqual([
				{ family: "fable", displayName: "Fable" },
				{ family: "opus", displayName: "Claude Opus 5" },
			]);
		});

		it("prefers the live label for a family both sources know", () => {
			expect(
				mergeScopedFamilies(
					[{ family: "opus", displayName: "Claude Opus 5" }],
					[{ family: "opus", displayName: "Claude Opus 4.8" }],
				),
			).toEqual([{ family: "opus", displayName: "Claude Opus 5" }]);
		});

		it("keeps a recorded family that reports nothing live right now", () => {
			// Between a window's reset and the next poll no account reports it.
			// Dropping it here would make the panel blink out at every rollover.
			expect(
				mergeScopedFamilies([], [{ family: "fable", displayName: "Fable" }]),
			).toEqual([{ family: "fable", displayName: "Fable" }]);
		});
	});
});

describe("classifyQuotaExhaustion reasons are window-aware", () => {
	// An account out of BOTH windows used to read "five_hour_exhausted"
	// everywhere, because the 5h test ran first unconditionally. On a weekly
	// panel that told the reader to wait for a lift in an hour that would
	// restore no weekly capacity at all.
	const bothSpent = mkAccount({
		name: "both",
		provider: "anthropic",
		usageData: {
			five_hour: {
				utilization: 100,
				resets_at: new Date(NOW + 1_000_000).toISOString(),
			},
			seven_day: {
				utilization: 100,
				resets_at: new Date(NOW + 5_000_000).toISOString(),
			},
		} as never,
	});

	it("names the weekly window in the weekly result", () => {
		const sevenDay = computePoolUsage([bothSpent], "seven_day", NOW);
		expect(sevenDay.exhausted).toEqual([
			{
				accountId: "both",
				name: "both",
				reason: "seven_day_exhausted",
				resetMs: NOW + 5_000_000,
			},
		]);
	});

	it("names the 5-hour window in the 5-hour result", () => {
		const fiveHour = computePoolUsage([bothSpent], "five_hour", NOW);
		expect(fiveHour.exhausted).toEqual([
			{
				accountId: "both",
				name: "both",
				reason: "five_hour_exhausted",
				resetMs: NOW + 1_000_000,
			},
		]);
	});

	it("excludes the same account either way", () => {
		// The reason label moves; the set of accounts that can serve right now
		// does not. That is the invariant the window-awareness must not break.
		expect(
			computePoolUsage([bothSpent], "seven_day", NOW).contributing,
		).toEqual([]);
		expect(
			computePoolUsage([bothSpent], "five_hour", NOW).contributing,
		).toEqual([]);
	});
});

describe("poolClassOutlook", () => {
	function classOf(accounts: AccountResponse[]) {
		const pool = computePoolUsage(accounts, "seven_day", NOW).classes[0];
		if (!pool) throw new Error("no class");
		return pool;
	}

	it("says On pace when every reporting account has a reset to project against", () => {
		const outlook = poolClassOutlook(
			classOf([
				mkAccount({
					name: "a",
					provider: "anthropic",
					usageData: {
						seven_day: {
							utilization: 20,
							resets_at: new Date(NOW + 5_000_000).toISOString(),
						},
					} as never,
				}),
			]),
		);
		expect(outlook).toEqual({ label: "On pace", tone: "success" });
	});

	it("weakens to Low usage when a reporting account has no reset", () => {
		// Nothing to be on pace FOR: without a reset there is no window to run
		// out of, so the stronger word would claim a projection that does not
		// exist.
		const outlook = poolClassOutlook(
			classOf([
				mkAccount({
					name: "a",
					provider: "anthropic",
					usageData: {
						seven_day: { utilization: 20, resets_at: null },
					} as never,
				}),
			]),
		);
		expect(outlook).toEqual({ label: "Low usage", tone: "success" });
	});
});

describe("willRunOutCount", () => {
	// One of each unavailability the exhausted list mixes together, plus an
	// account that really is projected to run out. Only quota exhaustion of the
	// window in question may reach the numerator.
	const ACCOUNTS: AccountResponse[] = [
		mkAccount({ name: "paused", provider: "anthropic", paused: true }),
		mkAccount({
			name: "token-expired",
			provider: "anthropic",
			hasRefreshToken: true,
			tokenExpiresAt: new Date(NOW - 60_000).toISOString(),
		}),
		mkAccount({
			name: "five-hour-spent",
			provider: "anthropic",
			usageData: {
				five_hour: {
					utilization: 100,
					resets_at: new Date(NOW + 1_000_000).toISOString(),
				},
				seven_day: {
					utilization: 40,
					resets_at: new Date(NOW + 5_000_000).toISOString(),
				},
			} as never,
		}),
		mkAccount({
			name: "weekly-spent",
			provider: "anthropic",
			usageData: {
				five_hour: {
					utilization: 10,
					resets_at: new Date(NOW + 1_000_000).toISOString(),
				},
				seven_day: {
					utilization: 100,
					resets_at: new Date(NOW + 5_000_000).toISOString(),
				},
			} as never,
		}),
		// Burning fast enough on both windows to be projected out before either
		// resets: 90% used a short way into each window.
		mkAccount({
			name: "at-risk",
			provider: "anthropic",
			usageData: {
				five_hour: {
					utilization: 90,
					resets_at: new Date(NOW + 4 * 3_600_000).toISOString(),
				},
				seven_day: {
					utilization: 90,
					resets_at: new Date(NOW + 6 * 86_400_000).toISOString(),
				},
			} as never,
		}),
	];

	it("counts only weekly exhaustion and at-risk on the weekly window", () => {
		const sevenDay = computePoolUsage(ACCOUNTS, "seven_day", NOW);
		expect(sevenDay.atRisk.map((a) => a.name)).toEqual(["at-risk"]);
		// weekly-spent + at-risk. Paused, token-expired and the 5h-spent account
		// are all in `exhausted` and none of them is a weekly forecast.
		expect(willRunOutCount(sevenDay, "seven_day")).toEqual({
			willRunOut: 2,
			capacity: 2,
			// Of those two, ONE is already at 100% and one is only forecast to get
			// there. Callers word the halves differently — "spent or projected"
			// versus "projected" — so the split is part of the contract, not an
			// incidental extra field.
			spent: 1,
			// Every contributing account here has a full window of evidence, so
			// none of them is withheld.
			learning: 0,
		});
	});

	it("counts only 5-hour exhaustion and at-risk on the 5-hour window", () => {
		const fiveHour = computePoolUsage(ACCOUNTS, "five_hour", NOW);
		expect(fiveHour.atRisk.map((a) => a.name)).toEqual(["at-risk"]);
		expect(willRunOutCount(fiveHour, "five_hour")).toEqual({
			willRunOut: 2,
			capacity: 2,
			spent: 1,
			learning: 0,
		});
	});
});

describe("servable class earliest reset", () => {
	function classReset(fiveHourResets: Array<number | null>) {
		const accounts = fiveHourResets.map((resetMs, i) =>
			mkAccount({
				name: `acc-${i}`,
				provider: "anthropic",
				usageData: {
					five_hour: {
						utilization: 20,
						resets_at: resetMs == null ? null : new Date(resetMs).toISOString(),
					},
				} as never,
			}),
		);
		const pool = computePoolUsage(accounts, "five_hour", NOW).classes[0];
		if (!pool) throw new Error("no class");
		return pool;
	}

	it("offers the soonest FUTURE reset, never a past one", () => {
		// A reset already behind us is a stale reading, not an imminent
		// recovery; offering it advertised a lift that had come and gone.
		const pool = classReset([NOW - 60_000, NOW + 90_000]);
		expect(pool.earliestResetMs).toBe(NOW + 90_000);
		expect(pool.earliestResetAccountName).toBe("acc-1");
	});

	it("reports no reset when every reading is in the past", () => {
		const pool = classReset([NOW - 60_000, NOW - 10_000]);
		expect(pool.earliestResetMs).toBeNull();
		expect(pool.earliestResetAccountName).toBeNull();
	});
});

describe("listFamilyRows", () => {
	const FUTURE_RESET = NOW + 3 * 86_400_000;

	function scopedEntry(
		displayName: string,
		percent: number,
		resetMs: number = FUTURE_RESET,
	) {
		return {
			kind: "weekly_scoped",
			group: "weekly",
			percent,
			resets_at: new Date(resetMs).toISOString(),
			scope: {
				model: {
					id: displayName.toLowerCase().replace(/\s+/g, "-"),
					display_name: displayName,
				},
			},
			is_active: true,
		};
	}

	function mkScopedAccount(
		name: string,
		entries: ReturnType<typeof scopedEntry>[],
		partial: Partial<AccountResponse> = {},
	): AccountResponse {
		return mkAccount({
			name,
			provider: "anthropic",
			usageData: { limits: entries } as never,
			...partial,
		});
	}

	it("returns [] when no account reports a scoped weekly window", () => {
		expect(
			listFamilyRows(
				[
					mkAccount({
						name: "flat",
						provider: "anthropic",
						usageData: {
							seven_day: { utilization: 20, resets_at: null },
						} as never,
					}),
				],
				NOW,
			),
		).toEqual([]);
	});

	it("joins the live family to its aggregate, with account ids on the rows", () => {
		const rows = listFamilyRows(
			[mkScopedAccount("acct-a", [scopedEntry("Fable", 45)])],
			NOW,
		);

		expect(rows).toHaveLength(1);
		expect(rows[0].family).toBe("fable");
		expect(rows[0].displayName).toBe("Fable");
		expect(rows[0].reportingCount).toBe(1);
		expect(rows[0].unavailableReporters).toBe(0);
		expect(rows[0].usage?.worstPct).toBe(45);
		expect(rows[0].usage?.accounts[0].accountId).toBe("acct-a");
	});

	it("keeps a family only unavailable accounts report, with no aggregate", () => {
		// The family is real — a live account reports the window — but nobody
		// who has it can serve. Dropping the row would read as "no such limit".
		const rows = listFamilyRows(
			[mkScopedAccount("paused", [scopedEntry("Fable", 45)], { paused: true })],
			NOW,
		);

		expect(rows).toHaveLength(1);
		expect(rows[0].usage).toBeNull();
		expect(rows[0].reportingCount).toBe(0);
		expect(rows[0].unavailableReporters).toBe(1);
	});

	it("counts both sides of a mixed family", () => {
		const rows = listFamilyRows(
			[
				mkScopedAccount("live", [scopedEntry("Fable", 45)]),
				mkScopedAccount("paused", [scopedEntry("Fable", 90)], {
					paused: true,
				}),
			],
			NOW,
		);

		expect(rows).toHaveLength(1);
		expect(rows[0].reportingCount).toBe(1);
		expect(rows[0].unavailableReporters).toBe(1);
		// The paused account's 90% must not drive the figure: it cannot serve
		// this family, or any other.
		expect(rows[0].usage?.worstPct).toBe(45);
	});

	it("counts an account reporting two windows of one family once", () => {
		// getModelFamily() folds Mythos-class display names onto "fable", so a
		// plain count would put the same account in the denominator twice.
		const rows = listFamilyRows(
			[
				mkScopedAccount(
					"paused",
					[scopedEntry("Fable", 45), scopedEntry("Mythos", 60)],
					{ paused: true },
				),
			],
			NOW,
		);

		expect(rows).toHaveLength(1);
		expect(rows[0].unavailableReporters).toBe(1);
		expect(rows[0].unavailableAccounts).toEqual([
			expect.objectContaining({
				accountId: "paused",
				pct: 60,
				reason: "paused",
			}),
		]);
	});

	it("orders the worst family first and unreadable ones last", () => {
		const rows = listFamilyRows(
			[
				mkScopedAccount("a", [scopedEntry("Fable", 20)]),
				mkScopedAccount("b", [scopedEntry("Opus", 80)]),
				mkScopedAccount("c", [scopedEntry("Haiku", 50)], { paused: true }),
			],
			NOW,
		);

		expect(rows.map((r) => r.displayName)).toEqual(["Opus", "Fable", "Haiku"]);
	});

	describe("unopened accounts", () => {
		/** An account with account-wide windows and the given scoped entries. */
		function mkWindowedAccount(
			name: string,
			entries: ReturnType<typeof scopedEntry>[],
			partial: Partial<AccountResponse> = {},
		): AccountResponse {
			return mkAccount({
				name,
				provider: "anthropic",
				usageData: {
					five_hour: { utilization: 10, resets_at: null },
					seven_day: {
						utilization: 20,
						resets_at: new Date(FUTURE_RESET).toISOString(),
					},
					limits: entries,
				} as never,
				...partial,
			});
		}

		it("counts a servable sibling that reports no window for the family", () => {
			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
					mkWindowedAccount("untouched", []),
				],
				NOW,
			);

			expect(rows).toHaveLength(1);
			expect(rows[0].reportingCount).toBe(1);
			expect(rows[0].unopenedCount).toBe(1);
			expect(rows[0].unopenedAccounts).toEqual([
				{
					accountId: expect.any(String),
					name: "untouched",
					provider: "anthropic",
				},
			]);
			expect(rows[0].unavailableReporters).toBe(0);
		});

		it("counts a servable sibling carrying the idle 0%-no-reset entry", () => {
			// The live Claude-4 shape: the Fable window is present at 0% with no
			// reset instead of omitted. Same fact as an absent entry — the account
			// has not touched Fable this week — so it belongs in the same count.
			const idleEntry = {
				kind: "weekly_scoped",
				group: "weekly",
				percent: 0,
				resets_at: null,
				scope: { model: { id: null, display_name: "Fable" }, surface: null },
				is_active: false,
			} as unknown as ReturnType<typeof scopedEntry>;

			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
					mkWindowedAccount("idle", [idleEntry]),
				],
				NOW,
			);

			expect(rows).toHaveLength(1);
			expect(rows[0].reportingCount).toBe(1);
			expect(rows[0].unopenedCount).toBe(1);
			expect(rows[0].unopenedAccounts).toEqual([
				{ accountId: expect.any(String), name: "idle", provider: "anthropic" },
			]);
		});

		it("counts a sibling that reports only another family", () => {
			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
					mkWindowedAccount("opus-only", [scopedEntry("Opus", 30)]),
				],
				NOW,
			);

			const fable = rows.find((r) => r.family === "fable");
			expect(fable?.unopenedCount).toBe(1);
			// And symmetrically for the other row.
			expect(rows.find((r) => r.family === "opus")?.unopenedCount).toBe(1);
		});

		it("does not count a sibling that cannot serve right now", () => {
			for (const blocked of [
				{ paused: true },
				{ rateLimitedUntil: NOW + 60_000 },
			]) {
				const rows = listFamilyRows(
					[
						mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
						mkWindowedAccount("untouched", [], blocked),
					],
					NOW,
				);
				expect(rows[0].unopenedCount).toBe(0);
				expect(rows[0].unavailableAccounts).toEqual([
					expect.objectContaining({ name: "untouched", pct: 0 }),
				]);
				expect(rows[0].unavailableReporters).toBe(0);
			}
		});

		it("does not count a sibling whose account-wide week has rolled over", () => {
			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
					mkWindowedAccount("rolled-over", [], {
						usageData: {
							five_hour: { utilization: 10, resets_at: null },
							seven_day: {
								utilization: 20,
								resets_at: new Date(NOW - 60_000).toISOString(),
							},
							limits: [],
						} as never,
					}),
				],
				NOW,
			);

			expect(rows[0].unopenedCount).toBe(0);
		});

		it("does not count an account outside the reporting class", () => {
			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
					mkWindowedAccount("codex", [], { provider: "codex" }),
				],
				NOW,
			);

			expect(rows[0].unopenedCount).toBe(0);
		});

		it("does not count a sibling whose Fable entry is present but unusable", () => {
			// `percent: null` drops the entry from the usable readings while the
			// payload still names Fable. That is unreadable, never untouched.
			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)]),
					mkWindowedAccount("malformed", [
						{ ...scopedEntry("Fable", 0), percent: null },
					] as never),
				],
				NOW,
			);

			expect(rows[0].unopenedCount).toBe(0);
		});

		it("counts nobody when the family's only reporter is paused", () => {
			// The reporting-class gate is built from UNPAUSED accounts, matching
			// the server. Without that, a family nobody live reports would label
			// every sibling untouched.
			const rows = listFamilyRows(
				[
					mkWindowedAccount("reporter", [scopedEntry("Fable", 45)], {
						paused: true,
					}),
					mkWindowedAccount("untouched", []),
				],
				NOW,
			);

			expect(rows).toHaveLength(1);
			expect(rows[0].unavailableReporters).toBe(1);
			expect(rows[0].unopenedCount).toBe(0);
		});
	});
});

describe("listLiveScopedFamiliesByClass", () => {
	function scopedEntry(displayName: string, percent: number) {
		return {
			kind: "weekly_scoped",
			group: "weekly",
			percent,
			resets_at: new Date(NOW + 3 * 86_400_000).toISOString(),
			scope: {
				model: {
					id: displayName.toLowerCase().replace(/\s+/g, "-"),
					display_name: displayName,
				},
			},
			is_active: true,
		};
	}

	it("keys each family by the servable class that reports it", () => {
		const byClass = listLiveScopedFamiliesByClass(
			[
				mkAccount({
					name: "a",
					provider: "anthropic",
					usageData: { limits: [scopedEntry("Fable", 20)] } as never,
				}),
				mkAccount({
					name: "b",
					provider: "bedrock",
					usageData: { limits: [scopedEntry("Claude Opus 5", 30)] } as never,
				}),
			],
			NOW,
		);

		// anthropic and bedrock share one servable class, so both land together.
		expect([...byClass.keys()]).toEqual(["anthropic"]);
		expect(byClass.get("anthropic")).toEqual([
			{ family: "fable", displayName: "Fable" },
			{ family: "opus", displayName: "Claude Opus 5" },
		]);
	});

	it("leaves the flat family list it feeds unchanged", () => {
		const accounts = [
			mkAccount({
				name: "a",
				provider: "anthropic",
				usageData: {
					limits: [scopedEntry("Fable", 20), scopedEntry("Claude Opus 5", 30)],
				} as never,
			}),
			mkAccount({
				name: "b",
				provider: "anthropic",
				usageData: { limits: [scopedEntry("Fable", 60)] } as never,
			}),
		];

		expect(listLiveScopedFamilies(accounts, NOW)).toEqual([
			{ family: "fable", displayName: "Fable" },
			{ family: "opus", displayName: "Claude Opus 5" },
		]);
	});
});

describe("the daily window", () => {
	const HOUR = 60 * 60 * 1000;
	const devin = (
		daily: { utilization: number; resetAt: number | null } | null,
		weekly: { utilization: number; resetAt: number | null } | null,
	) =>
		mkAccount({
			name: "Devin-1",
			provider: "devin",
			usageData: {
				kind: "devin",
				quotaBased: true,
				daily,
				weekly,
				planName: "Team",
				email: null,
				accountId: null,
			} as never,
		});

	it("gives a devin account its own class on both its windows", () => {
		const accounts = [
			devin(
				{ utilization: 40, resetAt: NOW + 6 * HOUR },
				{ utilization: 65, resetAt: NOW + 3 * 24 * HOUR },
			),
		];

		const daily = computePoolUsage(accounts, "daily", NOW);
		expect(daily.classes.map((c) => c.classId)).toEqual(["devin"]);
		expect(daily.contributing).toEqual([
			{
				accountId: "Devin-1",
				name: "Devin-1",
				pct: 40,
				resetMs: NOW + 6 * HOUR,
			},
		]);
		expect(daily.fallback).toEqual([]);

		const weekly = computePoolUsage(accounts, "seven_day", NOW);
		expect(weekly.classes.map((c) => c.classId)).toEqual(["devin"]);
		expect(weekly.contributing[0]?.pct).toBe(65);
	});

	it("keeps devin out of the 5-hour pool rather than reading daily as one", () => {
		const fiveHour = computePoolUsage(
			[
				devin(
					{ utilization: 40, resetAt: NOW + 6 * HOUR },
					{ utilization: 65, resetAt: NOW + 3 * 24 * HOUR },
				),
			],
			"five_hour",
			NOW,
		);
		expect(fiveHour.classes).toEqual([]);
		expect(fiveHour.fallback.map((f) => f.provider)).toEqual(["devin"]);
	});

	it("keeps a 5-hour provider out of the daily pool", () => {
		const daily = computePoolUsage(
			[
				mkAccount({
					name: "Claude-1",
					usageData: {
						five_hour: {
							utilization: 30,
							resets_at: new Date(NOW + HOUR).toISOString(),
						},
						seven_day: {
							utilization: 50,
							resets_at: new Date(NOW + 3 * 24 * HOUR).toISOString(),
						},
					} as never,
				}),
			],
			"daily",
			NOW,
		);
		expect(daily.classes).toEqual([]);
		expect(daily.fallback.map((f) => f.provider)).toEqual(["anthropic"]);
	});

	it("reports the daily reason on the daily surface and weekly on the weekly one", () => {
		const accounts = [
			devin(
				{ utilization: 100, resetAt: NOW + 6 * HOUR },
				{ utilization: 100, resetAt: NOW + 3 * 24 * HOUR },
			),
		];
		expect(computePoolUsage(accounts, "daily", NOW).exhausted[0]?.reason).toBe(
			"daily_exhausted",
		);
		expect(
			computePoolUsage(accounts, "seven_day", NOW).exhausted[0]?.reason,
		).toBe("seven_day_exhausted");
	});

	it("excludes an account spent on its weekly window from the daily pool too", () => {
		const daily = computePoolUsage(
			[
				devin(
					{ utilization: 20, resetAt: NOW + 6 * HOUR },
					{ utilization: 100, resetAt: NOW + 3 * 24 * HOUR },
				),
			],
			"daily",
			NOW,
		);
		expect(daily.contributing).toEqual([]);
		expect(daily.exhausted[0]?.reason).toBe("seven_day_exhausted");
	});

	it("excludes an account spent on its daily window from the weekly pool too", () => {
		// Spent on one window, room on the other: it still cannot serve a request
		// right now, so the weekly pool must not count it as capacity.
		const weekly = computePoolUsage(
			[
				devin(
					{ utilization: 100, resetAt: NOW + 6 * HOUR },
					{ utilization: 20, resetAt: NOW + 3 * 24 * HOUR },
				),
			],
			"seven_day",
			NOW,
		);
		expect(weekly.contributing).toEqual([]);
		expect(weekly.exhausted[0]?.reason).toBe("daily_exhausted");
	});

	it("holds a nulled daily window as unknown, never as unconstrained", () => {
		// Devin does not say whether a nulled window is one the plan lacks or one
		// it could not read, so the account is withheld from capacity rather than
		// dropped from the pool as having nothing to spend.
		const daily = computePoolUsage(
			[devin(null, { utilization: 20, resetAt: NOW + 3 * 24 * HOUR })],
			"daily",
			NOW,
		);
		expect(daily.fallback).toEqual([]);
		expect(daily.contributing).toEqual([]);
		expect(daily.excluded[0]?.reason).toBe("no_usage_data");
		expect(daily.classes[0]?.capacityCount).toBe(0);

		// Its weekly window still reports, so the account is not invisible.
		const weekly = computePoolUsage(
			[devin(null, { utilization: 20, resetAt: NOW + 3 * 24 * HOUR })],
			"seven_day",
			NOW,
		);
		expect(weekly.contributing[0]?.pct).toBe(20);
	});

	it("keeps a calendar day's reset even when nothing has been spent on it", () => {
		// The unstarted heuristic reads a 0% window whose derived start coincides
		// with the reading as a sliding placeholder, and suppresses its reset. A
		// calendar day reproduces that coincidence honestly for the first minutes
		// of every cycle — Devin's day rolls over at a fixed hour whether or not
		// anything was spent — so the reset stays a real deadline.
		const justRolledOver = computePoolUsage(
			[
				mkAccount({
					name: "Devin-1",
					provider: "devin",
					usageAsOfIso: new Date(NOW).toISOString(),
					usageData: {
						kind: "devin",
						quotaBased: true,
						daily: { utilization: 0, resetAt: NOW + 24 * HOUR },
						weekly: { utilization: 10, resetAt: NOW + 3 * 24 * HOUR },
						planName: "Team",
						email: null,
						accountId: null,
					} as never,
				}),
			],
			"daily",
			NOW,
		);
		expect(justRolledOver.classes[0]?.unstartedCount).toBe(0);
		expect(justRolledOver.earliestResetMs).toBe(NOW + 24 * HOUR);

		// A rolling window with the same shape IS still treated as unstarted, so
		// the opt-out is the calendar window's and not a blanket loosening.
		const rolling = computePoolUsage(
			[
				mkAccount({
					name: "Claude-1",
					usageAsOfIso: new Date(NOW).toISOString(),
					usageData: {
						five_hour: {
							utilization: 0,
							resets_at: new Date(NOW + 5 * HOUR).toISOString(),
						},
						seven_day: {
							utilization: 10,
							resets_at: new Date(NOW + 3 * 24 * HOUR).toISOString(),
						},
					} as never,
				}),
			],
			"five_hour",
			NOW,
		);
		expect(rolling.classes[0]?.unstartedCount).toBe(1);
		expect(rolling.earliestResetMs).toBeNull();
	});

	it("withholds a plan reporting no window from capacity on both its windows", () => {
		for (const window of ["daily", "seven_day"] as const) {
			const result = computePoolUsage([devin(null, null)], window, NOW);
			expect(result.contributing).toEqual([]);
			expect(result.classes[0]?.capacityCount).toBe(0);
			expect(result.excluded[0]?.reason).toBe("no_usage_data");
		}
		// The 5-hour pool is a different statement: Devin runs no such window, so
		// the account is absent from it rather than unknown within it.
		const fiveHour = computePoolUsage([devin(null, null)], "five_hour", NOW);
		expect(fiveHour.classes).toEqual([]);
		expect(fiveHour.fallback.map((f) => f.provider)).toEqual(["devin"]);
	});
});

describe("usage ceilings", () => {
	const HOUR = 3_600_000;
	const fiveHourReset = new Date(NOW + 2 * HOUR).toISOString();
	const weeklyReset = new Date(NOW + 4 * 86_400_000).toISOString();

	function ceilinged(
		name: string,
		fiveHour: number,
		weekly: number,
		usageCeilings: AccountResponse["usageCeilings"],
		partial: Partial<AccountResponse> = {},
	): AccountResponse {
		return mkAccount({
			name,
			provider: "anthropic",
			usageAsOfIso: new Date(NOW).toISOString(),
			usageData: {
				five_hour: { utilization: fiveHour, resets_at: fiveHourReset },
				seven_day: { utilization: weekly, resets_at: weeklyReset },
			} as never,
			usageCeilings,
			...partial,
		});
	}

	it("measures a ceilinged reading to its ceiling", () => {
		const result = computePoolUsage(
			[
				ceilinged("lent", 10, 30, { fiveHourPct: null, weeklyPct: 60 }),
				ceilinged("own", 10, 40, { fiveHourPct: null, weeklyPct: null }),
			],
			"seven_day",
			NOW,
		);
		const bars = result.classes[0].accounts;
		const lent = bars.find((b) => b.accountId === "lent");
		expect(lent?.pct).toBe(50);
		expect(lent?.ceilingPct).toBe(60);
		expect(lent?.windowReading?.pct).toBe(50);
		const own = bars.find((b) => b.accountId === "own");
		expect(own?.pct).toBe(40);
		expect(own?.ceilingPct).toBeUndefined();
		// 30 of 60 is less room than 40 of 100.
		expect(result.classes[0].leastUsed?.accountId).toBe("own");
	});

	it("leaves a window without a ceiling on its own scale", () => {
		const result = computePoolUsage(
			[ceilinged("lent", 10, 30, { fiveHourPct: null, weeklyPct: 60 })],
			"five_hour",
			NOW,
		);
		expect(result.contributing[0].pct).toBe(10);
	});

	it("holds an account at its ceiling as spent on that window", () => {
		const accounts = [
			ceilinged("held", 55, 20, { fiveHourPct: 50, weeklyPct: null }),
		];
		const five = computePoolUsage(accounts, "five_hour", NOW);
		expect(five.contributing).toEqual([]);
		expect(five.exhausted).toEqual([
			{
				accountId: "held",
				name: "held",
				reason: "five_hour_ceiling",
				resetMs: Date.parse(fiveHourReset),
			},
		]);
		expect(willRunOutCount(five, "five_hour").spent).toBe(1);
		// Held on either window, like a real spend; the reason names the cause.
		const seven = computePoolUsage(accounts, "seven_day", NOW);
		expect(seven.exhausted[0]?.reason).toBe("five_hour_ceiling");
		expect(willRunOutCount(seven, "seven_day").spent).toBe(0);
	});

	it("reports a real spend ahead of a ceiling on the same window", () => {
		const result = computePoolUsage(
			[ceilinged("spent", 100, 20, { fiveHourPct: 50, weeklyPct: null })],
			"five_hour",
			NOW,
		);
		expect(result.exhausted[0]?.reason).toBe("five_hour_exhausted");
	});

	it("takes the server's hold when the shown reading is still under", () => {
		const result = computePoolUsage(
			[
				ceilinged(
					"header-held",
					20,
					58,
					{ fiveHourPct: null, weeklyPct: 60 },
					{
						usageCeilingHolds: [
							{
								axis: "weekly",
								family: null,
								reason: "at_ceiling",
								ceilingPct: 60,
								utilizationPct: 61,
								resetAt: NOW + 86_400_000,
							},
						],
					},
				),
			],
			"seven_day",
			NOW,
		);
		expect(result.exhausted[0]).toMatchObject({
			reason: "seven_day_ceiling",
			resetMs: NOW + 86_400_000,
		});
	});

	it("holds a ceilinged account without a usable reading", () => {
		const result = computePoolUsage(
			[
				ceilinged(
					"blind",
					20,
					20,
					{ fiveHourPct: 50, weeklyPct: null },
					{
						usageCeilingHolds: [
							{
								axis: "five_hour",
								family: null,
								reason: "usage_unknown",
								ceilingPct: 50,
								utilizationPct: null,
								resetAt: null,
							},
						],
					},
				),
			],
			"five_hour",
			NOW,
		);
		expect(result.exhausted[0]).toMatchObject({
			reason: "ceiling_usage_unknown",
			resetMs: null,
		});
	});

	it("projects a ceilinged account to its ceiling", () => {
		// Three of five hours elapsed at 30%: 10 %/h reaches 100 long after the
		// reset, and 40 in an hour, before it.
		const uncapped = computePoolUsage(
			[ceilinged("lent", 30, 10, { fiveHourPct: null, weeklyPct: null })],
			"five_hour",
			NOW,
		);
		expect(uncapped.atRisk).toEqual([]);
		const result = computePoolUsage(
			[ceilinged("lent", 30, 10, { fiveHourPct: 40, weeklyPct: null })],
			"five_hour",
			NOW,
		);
		expect(result.atRisk).toHaveLength(1);
		expect(result.atRisk[0].pct).toBe(75);
		expect(result.atRisk[0].exhaustsAtMs).toBeCloseTo(NOW + HOUR, -3);
	});

	it("measures family windows to the weekly ceiling", () => {
		const reset = NOW + 3 * 86_400_000;
		const result = computeFamilyWeeklyUsage(
			[
				mkAccount({
					name: "lent",
					provider: "anthropic",
					usageCeilings: { fiveHourPct: null, weeklyPct: 50 },
					usageData: {
						limits: [
							{
								kind: "weekly_scoped",
								group: "weekly",
								percent: 50,
								resets_at: new Date(reset).toISOString(),
								scope: { model: { id: "fable", display_name: "Fable" } },
								is_active: true,
							},
						],
					} as never,
				}),
			],
			NOW,
		);
		expect(result[0].accounts[0].pct).toBe(100);
		expect(result[0].exhaustedCount).toBe(1);
	});

	it("counts a weekly-ceiling hold as no 5h lift", () => {
		const accounts = [
			ceilinged("held", 55, 65, { fiveHourPct: 50, weeklyPct: 60 }),
			ceilinged("waiting", 55, 20, { fiveHourPct: 50, weeklyPct: null }),
		];
		const pacing = computeFiveHourPacing(
			computePoolUsage(accounts, "five_hour", NOW),
			computePoolUsage(accounts, "seven_day", NOW),
			NOW,
		);
		expect(pacing.waiting).toBe(1);
		expect(pacing.classes[0].unavailable).toBe(1);
		expect(pacing.nextLiftMs).toBe(Date.parse(fiveHourReset));
	});

	describe("server holds without a usage payload", () => {
		const unknownHold = (
			axis: "five_hour" | "weekly" | "weekly_scoped",
		): NonNullable<AccountResponse["usageCeilingHolds"]>[number] => ({
			axis,
			family: axis === "weekly_scoped" ? "fable" : null,
			reason: "usage_unknown",
			ceilingPct: 60,
			utilizationPct: null,
			resetAt: null,
		});
		const blind = (partial: Partial<AccountResponse>) =>
			ceilinged(
				"blind",
				0,
				0,
				{ fiveHourPct: 60, weeklyPct: 60 },
				{ usageData: null, usageAsOfIso: null, ...partial },
			);

		it("holds an account with no payload at all on an unknown reading", () => {
			const result = computePoolUsage(
				[blind({ usageCeilingHolds: [unknownHold("five_hour")] })],
				"seven_day",
				NOW,
			);
			expect(result.exhausted).toEqual([
				{
					accountId: "blind",
					name: "blind",
					reason: "ceiling_usage_unknown",
					resetMs: null,
				},
			]);
		});

		it("dates an account-wide hold the server reports at the ceiling", () => {
			const resetAt = NOW + 86_400_000;
			const result = computePoolUsage(
				[
					blind({
						usageCeilingHolds: [
							{
								axis: "weekly_oauth_apps",
								family: null,
								reason: "at_ceiling",
								ceilingPct: 60,
								utilizationPct: 64,
								resetAt,
							},
						],
					}),
				],
				"seven_day",
				NOW,
			);
			expect(result.exhausted[0]).toMatchObject({
				reason: "seven_day_ceiling",
				resetMs: resetAt,
			});
		});

		it("leaves a family-only hold to the family surfaces", () => {
			const result = computePoolUsage(
				[blind({ usageCeilingHolds: [unknownHold("weekly_scoped")] })],
				"seven_day",
				NOW,
			);
			expect(result.exhausted).toEqual([]);
			expect(result.classes[0].accounts[0]).toMatchObject({
				state: "unknown",
				reason: "no_usage_data",
			});
		});

		it("reads an unheld account with no payload as no data", () => {
			const result = computePoolUsage([blind({})], "five_hour", NOW);
			expect(result.exhausted).toEqual([]);
			expect(result.classes[0].accounts[0]).toMatchObject({
				state: "unknown",
				reason: "no_usage_data",
			});
		});

		it("holds an account whose retained payload is stale", () => {
			const result = computePoolUsage(
				[
					ceilinged(
						"stale",
						20,
						20,
						{ fiveHourPct: 60, weeklyPct: 60 },
						{
							usageAsOfIso: new Date(NOW - 25 * 60_000).toISOString(),
							usageCeilingHolds: [unknownHold("weekly")],
						},
					),
				],
				"five_hour",
				NOW,
			);
			expect(result.exhausted[0]).toMatchObject({
				reason: "ceiling_usage_unknown",
				resetMs: null,
			});
		});
	});
});
