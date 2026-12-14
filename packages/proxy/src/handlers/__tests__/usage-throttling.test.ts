import { describe, expect, it } from "bun:test";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import type { Account } from "@clankermux/types";
import {
	createUsageThrottledResponse,
	getUsageThrottleStatus,
	getUsageThrottleUntil,
} from "../usage-throttling";

it("keeps Zai weekly pacing active after the short quota resets", () => {
	const now = Date.now();
	const quota = (percentage: number, resetAt: number) => ({
		used: 0,
		remaining: 0,
		percentage,
		resetAt,
		type: "tokens_limit",
	});
	const data = {
		time_limit: quota(100, now + 100000),
		tokens_limit: quota(100, now - 1),
		tokens_limit_weekly: quota(100, now + 86400000),
	};
	const status = getUsageThrottleStatus(
		data,
		{ fiveHourEnabled: true, weeklyEnabled: true },
		now,
		"zai",
	);
	expect(status.throttledWindows).toEqual(["tokens_limit_weekly"]);
	expect(status.throttleUntil).toBe(now + 86400000);
	expect(
		getUsageThrottleStatus(
			data,
			{ fiveHourEnabled: true, weeklyEnabled: false },
			now,
			"zai",
		).throttleUntil,
	).toBeNull();
});

describe("usage pacing with usage ceilings", () => {
	const DAY = 24 * 60 * 60 * 1000;
	const now = Date.UTC(2026, 11, 14, 12, 0, 0);
	// Two days into the week: even burn to 100 is at 28.6%, to 70 at 20%. The
	// 5h window is far behind its own pace either way.
	const data = {
		five_hour: {
			utilization: 1,
			resets_at: new Date(now + 4 * 60 * 60 * 1000).toISOString(),
		},
		seven_day: {
			utilization: 25,
			resets_at: new Date(now + 5 * DAY).toISOString(),
		},
	};
	const settings = { fiveHourEnabled: true, weeklyEnabled: true };

	it("is on pace to 100 without a ceiling", () => {
		expect(
			getUsageThrottleStatus(data, settings, now, "anthropic").throttleUntil,
		).toBeNull();
	});

	it("paces the weekly window to the ceiling", () => {
		const status = getUsageThrottleStatus(
			data,
			settings,
			now,
			"anthropic",
			null,
			{ fiveHourPct: null, weeklyPct: 70 },
		);
		expect(status.throttledWindows).toEqual(["seven_day"]);
		expect(status.throttleUntil).toBeCloseTo(
			now - 2 * DAY + (25 / 70) * 7 * DAY,
			-1,
		);
	});

	// One hour into the 5h window: even burn to 100 is at 20%, to 50 at 10%.
	const HOUR = 60 * 60 * 1000;
	const fiveHourAhead = {
		five_hour: {
			utilization: 15,
			resets_at: new Date(now + 4 * HOUR).toISOString(),
		},
		seven_day: {
			utilization: 1,
			resets_at: new Date(now + 5 * DAY).toISOString(),
		},
	};

	it("paces the 5h window to the 5h ceiling", () => {
		expect(
			getUsageThrottleStatus(fiveHourAhead, settings, now, "anthropic")
				.throttleUntil,
		).toBeNull();
		const status = getUsageThrottleStatus(
			fiveHourAhead,
			settings,
			now,
			"anthropic",
			null,
			{ fiveHourPct: 50, weeklyPct: null },
		);
		expect(status.throttledWindows).toEqual(["five_hour"]);
		expect(status.throttleUntil).toBeCloseTo(
			now - HOUR + (15 / 50) * 5 * HOUR,
			-1,
		);
	});

	it("keeps each ceiling on its own window", () => {
		// A weekly ceiling leaves the 5h pace at 100, and a 5h ceiling the weekly.
		expect(
			getUsageThrottleStatus(fiveHourAhead, settings, now, "anthropic", null, {
				fiveHourPct: null,
				weeklyPct: 50,
			}).throttleUntil,
		).toBeNull();
		expect(
			getUsageThrottleStatus(data, settings, now, "anthropic", null, {
				fiveHourPct: 70,
				weeklyPct: null,
			}).throttleUntil,
		).toBeNull();
	});

	it("paces the Zai short window to the 5h ceiling", () => {
		const quota = (percentage: number, resetAt: number) => ({
			used: 0,
			remaining: 0,
			percentage,
			resetAt,
			type: "tokens_limit",
		});
		const zai = {
			time_limit: quota(0, now + 4 * HOUR),
			tokens_limit: quota(15, now + 4 * HOUR),
			tokens_limit_weekly: quota(1, now + 5 * DAY),
		};
		const status = getUsageThrottleStatus(zai, settings, now, "zai", null, {
			fiveHourPct: 50,
			weeklyPct: null,
		});
		expect(status.throttledWindows).toEqual(["tokens_limit"]);
	});
});

function makeAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		name: "Codex Account",
		provider: "codex",
		refresh_token: "refresh-token",
		access_token: "access-token",
		created_at: Date.now(),
		...overrides,
	});
}

describe("getUsageThrottleUntil", () => {
	it("returns a future resume time when Codex usage is ahead of the pacing line", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 2 * 60 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: { utilization: 80, resets_at: resetAt },
				seven_day: { utilization: 10, resets_at: null },
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleUntil).not.toBeNull();
		expect(throttleUntil).toBeGreaterThan(now);
	});

	it("does not throttle when usage is below the pacing line", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 30 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: { utilization: 10, resets_at: resetAt },
				seven_day: { utilization: 5, resets_at: null },
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleUntil).toBeNull();
	});

	it("does not double-count anthropic-like usage as Alibaba usage", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = now + 2 * 24 * 60 * 60 * 1000;

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: {
					utilization: 10,
					resets_at: new Date(now + 30 * 60 * 1000).toISOString(),
				},
				seven_day: {
					utilization: 10,
					resets_at: new Date(now + 6 * 24 * 60 * 60 * 1000).toISOString(),
				},
				weekly: { percentUsed: 95, resetAt },
				monthly: {
					percentUsed: 10,
					resetAt: now + 20 * 24 * 60 * 60 * 1000,
				},
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleUntil).toBeNull();
	});

	it("reports the latest resume time when two windows throttle at once", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const HOUR_MS = 60 * 60 * 1000;
		const DAY_MS = 24 * HOUR_MS;
		const throttleStatus = getUsageThrottleStatus(
			{
				// 5h: 60% elapsed, 80% used → resumes at now + 1h
				five_hour: {
					utilization: 80,
					resets_at: new Date(now + 2 * HOUR_MS).toISOString(),
				},
				// 7d: ~71% elapsed, 90% used → resumes at now + 1.3d (the later one)
				seven_day: {
					utilization: 90,
					resets_at: new Date(now + 2 * DAY_MS).toISOString(),
				},
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleStatus.throttledWindows.sort()).toEqual([
			"five_hour",
			"seven_day",
		]);
		expect(throttleStatus.throttleUntil).toBe(now + 1.3 * DAY_MS);
	});

	it("can throttle weekly usage independently from the 5-hour window", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const throttleStatus = getUsageThrottleStatus(
			{
				five_hour: {
					utilization: 10,
					resets_at: new Date(now + 30 * 60 * 1000).toISOString(),
				},
				seven_day: {
					utilization: 95,
					resets_at: new Date(now + 2 * 24 * 60 * 60 * 1000).toISOString(),
				},
			},
			{ fiveHourEnabled: false, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleStatus.throttledWindows).toEqual(["seven_day"]);
		expect(throttleStatus.throttleUntil).not.toBeNull();
	});

	it("throttles a limits[]-only account ahead of its 5h pacing line", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 2 * 60 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				limits: [
					{
						kind: "session",
						group: "session",
						percent: 80,
						resets_at: resetAt,
						scope: null,
						is_active: true,
					},
					{
						kind: "weekly_all",
						group: "weekly",
						percent: 10,
						resets_at: null,
						scope: null,
						is_active: true,
					},
				],
			} as never,
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleUntil).not.toBeNull();
		expect(throttleUntil).toBeGreaterThan(now);
	});

	it("throttles a limits[]-only weekly window independently of the 5h window", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const status = getUsageThrottleStatus(
			{
				limits: [
					{
						kind: "session",
						group: "session",
						percent: 10,
						resets_at: new Date(now + 30 * 60 * 1000).toISOString(),
						scope: null,
						is_active: true,
					},
					{
						kind: "weekly_all",
						group: "weekly",
						percent: 95,
						resets_at: new Date(now + 2 * 24 * 60 * 60 * 1000).toISOString(),
						scope: null,
						is_active: true,
					},
				],
			} as never,
			{ fiveHourEnabled: false, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(status.throttledWindows).toEqual(["seven_day"]);
		expect(status.throttleUntil).not.toBeNull();
	});

	it("does not throttle a limits[]-only account that is below pace", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const throttleUntil = getUsageThrottleUntil(
			{
				limits: [
					{
						kind: "session",
						group: "session",
						percent: 5,
						resets_at: new Date(now + 30 * 60 * 1000).toISOString(),
						scope: null,
						is_active: true,
					},
				],
			} as never,
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleUntil).toBeNull();
	});

	it("caps throttleUntil at the window reset when utilization exceeds 100%", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const resetAt = new Date(now + 60 * 60 * 1000).toISOString();

		const throttleUntil = getUsageThrottleUntil(
			{
				five_hour: { utilization: 120, resets_at: resetAt },
				seven_day: { utilization: 10, resets_at: null },
			},
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(throttleUntil).toBe(new Date(resetAt).getTime());
	});
});

describe("per-family weekly windows are NOT account-wide throttle evidence", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;

	it("emits no window for a limits[] scoped entry that is ahead of pace", () => {
		// Throttling a whole account because ONE family is ahead of its weekly
		// pace delays every other family on it. That decision belongs to the
		// family-weekly gate, which knows the requested family.
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const weeklyReset = new Date(now + 5 * DAY_MS).toISOString();
		const status = getUsageThrottleStatus(
			{
				limits: [
					{
						kind: "session",
						group: "session",
						percent: 5,
						resets_at: new Date(now + 4 * 60 * 60 * 1000).toISOString(),
						scope: null,
						is_active: true,
					},
					{
						kind: "weekly_all",
						group: "weekly",
						percent: 10,
						resets_at: weeklyReset,
						scope: null,
						is_active: true,
					},
					{
						// 90% two days into a 7-day window: far ahead of the ~28.6%
						// an even burn would be at.
						kind: "weekly_scoped",
						group: "weekly",
						percent: 90,
						resets_at: weeklyReset,
						scope: { model: { id: "opus", display_name: "Opus" } },
						is_active: true,
					},
				],
			} as never,
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(status.throttledWindows).toEqual([]);
		expect(status.throttleUntil).toBeNull();
	});

	it("still throttles the ACCOUNT-WIDE weekly window in the same payload", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const weeklyReset = new Date(now + 5 * DAY_MS).toISOString();
		const status = getUsageThrottleStatus(
			{
				limits: [
					{
						kind: "weekly_all",
						group: "weekly",
						percent: 90,
						resets_at: weeklyReset,
						scope: null,
						is_active: true,
					},
					{
						kind: "weekly_scoped",
						group: "weekly",
						percent: 90,
						resets_at: weeklyReset,
						scope: { model: { id: "opus", display_name: "Opus" } },
						is_active: true,
					},
				],
			} as never,
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(status.throttledWindows).toEqual(["seven_day"]);
	});

	it("ignores the legacy flat seven_day_opus/seven_day_sonnet keys", () => {
		// Null upstream since the scoped windows moved into limits[]; a stale
		// payload that still carries them must not resurrect account-wide pacing.
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const status = getUsageThrottleStatus(
			{
				five_hour: {
					utilization: 5,
					resets_at: new Date(now + 4 * 60 * 60 * 1000).toISOString(),
				},
				seven_day: {
					utilization: 10,
					resets_at: new Date(now + 5 * DAY_MS).toISOString(),
				},
				seven_day_opus: {
					utilization: 90,
					resets_at: new Date(now + 5 * DAY_MS).toISOString(),
				},
				seven_day_sonnet: {
					utilization: 95,
					resets_at: new Date(now + 5 * DAY_MS).toISOString(),
				},
			} as never,
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(status.throttledWindows).toEqual([]);
		expect(status.throttleUntil).toBeNull();
	});
});

describe("getUsageThrottleUntil — MiniMax", () => {
	const HOUR_MS = 60 * 60 * 1000;

	function minimaxData(
		fiveHour: {
			utilization: number;
			resetAt: number | null;
			intervalMs: number | null;
		} | null,
		sevenDay: {
			utilization: number;
			resetAt: number | null;
			intervalMs: number | null;
		} | null = null,
	) {
		const wrap = (
			w: {
				utilization: number;
				resetAt: number | null;
				intervalMs: number | null;
			} | null,
		) =>
			w
				? {
						utilization: w.utilization,
						remainingPercent: 100 - w.utilization,
						resetAt: w.resetAt,
						intervalMs: w.intervalMs,
					}
				: null;
		return {
			five_hour: wrap(fiveHour),
			seven_day: wrap(sevenDay),
		} as never;
	}

	it("throttles a five_hour window that is ahead of pace", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		// 5h window, 1h left → 80% elapsed, 90% used → ahead of pace.
		const status = getUsageThrottleStatus(
			minimaxData({
				utilization: 90,
				resetAt: now + HOUR_MS,
				intervalMs: 5 * HOUR_MS,
			}),
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"minimax",
		);

		expect(status.throttledWindows).toEqual(["five_hour"]);
		// startMs = reset - 5h = now - 4h; resume = start + 90% * 5h = now + 0.5h.
		expect(status.throttleUntil).toBe(now + 0.5 * HOUR_MS);
	});

	it("follows the data-derived interval rather than a fixed 5h duration", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		// Same reading, but the API reports a 2h window: startMs = now - 1h,
		// resume = start + 90% * 2h = now + 0.8h.
		const status = getUsageThrottleStatus(
			minimaxData({
				utilization: 90,
				resetAt: now + HOUR_MS,
				intervalMs: 2 * HOUR_MS,
			}),
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"minimax",
		);

		expect(status.throttledWindows).toEqual(["five_hour"]);
		expect(status.throttleUntil).toBe(now + 0.8 * HOUR_MS);
	});

	it("does not throttle a window that is behind pace", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const throttleUntil = getUsageThrottleUntil(
			minimaxData({
				utilization: 10,
				resetAt: now + HOUR_MS,
				intervalMs: 5 * HOUR_MS,
			}),
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"minimax",
		);

		expect(throttleUntil).toBeNull();
	});

	it("throttles the seven_day window and tolerates a null five_hour", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		const DAY_MS = 24 * HOUR_MS;
		const status = getUsageThrottleStatus(
			minimaxData(null, {
				utilization: 90,
				resetAt: now + 2 * DAY_MS,
				intervalMs: 7 * DAY_MS,
			}),
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"minimax",
		);

		expect(status.throttledWindows).toEqual(["seven_day"]);
		expect(status.throttleUntil).toBe(now + 1.3 * DAY_MS);
	});

	it("emits no window when intervalMs is missing or unusable (fail open)", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		for (const intervalMs of [null, 0, -HOUR_MS, Number.NaN]) {
			const status = getUsageThrottleStatus(
				minimaxData({
					utilization: 90,
					resetAt: now + HOUR_MS,
					intervalMs,
				}),
				{ fiveHourEnabled: true, weeklyEnabled: true },
				now,
				"minimax",
			);
			expect(status.throttledWindows).toEqual([]);
			expect(status.throttleUntil).toBeNull();
		}
	});

	it("does not read a MiniMax payload as an Anthropic one", () => {
		const now = Date.UTC(2026, 3, 28, 12, 0, 0);
		// The MiniMax shape has top-level five_hour/seven_day keys, so the generic
		// Anthropic branch matches it structurally and reads `resets_at`, which
		// MiniMax never carries. Passing "anthropic" here proves the provider
		// argument (not the shape) is what selects the MiniMax reader.
		const status = getUsageThrottleStatus(
			minimaxData({
				utilization: 90,
				resetAt: now + HOUR_MS,
				intervalMs: 5 * HOUR_MS,
			}),
			{ fiveHourEnabled: true, weeklyEnabled: true },
			now,
			"anthropic",
		);

		expect(status.throttledWindows).toEqual([]);
		expect(status.throttleUntil).toBeNull();
	});
});

describe("getUsageThrottleStatus — budget end", () => {
	const HOUR_MS = 60 * 60 * 1000;
	const DAY_MS = 24 * HOUR_MS;
	const now = Date.UTC(2026, 9, 2, 12, 0, 0);
	const settings = { fiveHourEnabled: true, weeklyEnabled: true };
	const codexUsage = (
		fiveHour: { utilization: number; resetMs: number },
		sevenDay: { utilization: number; resetMs: number },
	) => ({
		five_hour: {
			utilization: fiveHour.utilization,
			resets_at: new Date(fiveHour.resetMs).toISOString(),
		},
		seven_day: {
			utilization: sevenDay.utilization,
			resets_at: new Date(sevenDay.resetMs).toISOString(),
		},
	});

	it("paces the seven_day window to an earlier budget end", () => {
		// Opened 2 days ago, resets in 5 days, 90% used, budget ends in 12 h.
		const data = codexUsage(
			{ utilization: 0, resetMs: now + HOUR_MS },
			{ utilization: 90, resetMs: now + 5 * DAY_MS },
		);
		const paced = getUsageThrottleStatus(
			data,
			settings,
			now,
			"codex",
			now + 12 * HOUR_MS,
		);
		expect(paced.throttledWindows).toEqual(["seven_day"]);
		expect(paced.throttleUntil).toBeCloseTo(now + 6 * HOUR_MS, 0);

		const unpaced = getUsageThrottleUntil(data, settings, now, "codex");
		expect(unpaced).toBeCloseTo(now - 2 * DAY_MS + 0.9 * 7 * DAY_MS, 0);
	});

	it("leaves the five_hour window paced to its own reset", () => {
		// 60% used 2 h into the 5h window (40%), so it resumes 3 h in; seven_day
		// is behind pace.
		const fiveHourReset = now + 3 * HOUR_MS;
		const data = codexUsage(
			{ utilization: 60, resetMs: fiveHourReset },
			{ utilization: 1, resetMs: now + 5 * DAY_MS },
		);
		const withEnd = getUsageThrottleStatus(
			data,
			settings,
			now,
			"codex",
			now + 30 * 60 * 1000,
		);
		expect(withEnd.throttledWindows).toEqual(["five_hour"]);
		expect(withEnd.throttleUntil).toBe(
			getUsageThrottleUntil(data, settings, now, "codex"),
		);
		expect(withEnd.throttleUntil).toBe(now + HOUR_MS);
	});
});

describe("createUsageThrottledResponse", () => {
	it("returns HTTP 529 with Retry-After and an Anthropic-style overload body", async () => {
		const response = createUsageThrottledResponse([
			makeAccount({ name: "Codex A" }),
			makeAccount({ id: "acc-2", name: "Codex B" }),
		]);

		expect(response.status).toBe(529);
		expect(response.headers.get("Retry-After")).toBe("60");

		const body = (await response.json()) as {
			type: string;
			error: { type: string; message: string };
		};
		expect(body.type).toBe("error");
		expect(body.error.type).toBe("overloaded_error");
		expect(body.error.message).toContain("Codex A");
		expect(body.error.message).toContain("Codex B");
	});
});
