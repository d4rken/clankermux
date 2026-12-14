import { describe, expect, it } from "bun:test";
import type { UsagePrediction } from "@clankermux/types";
import {
	toRunwayAccountInput,
	toScopedFamilyRunwayInput,
} from "../api-key-runway";
import {
	computeCapacityRunway,
	estimateWindowExhaustion,
	type RunwayAccountInput,
	type WindowExhaustionInput,
	weeklyTimeToFull,
} from "../capacity-runway";
import { computeExpectedPct, computeThrottleResumeAt } from "../throttle-utils";
import { computeUsagePrediction } from "../usage-prediction";
import { computeWorkloadHeadroom } from "../workload-headroom";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function prediction(overrides: Partial<UsagePrediction> = {}): UsagePrediction {
	return {
		state: "rising",
		slopePerHour: 10,
		etaExhaustMs: null,
		predictedAtReset: null,
		resetsAtMs: null,
		willExhaustBeforeReset: false,
		lowConfidence: false,
		...overrides,
	};
}

describe("estimateWindowExhaustion with a target below 100", () => {
	// A weekly window ten hours old at 30%: 3 %/h.
	const weekly: WindowExhaustionInput = {
		utilizationPct: 30,
		resetsAtMs: NOW + 5 * DAY,
		windowStartMs: NOW - 10 * HOUR,
		prediction: null,
		lifetimeConfidence: "full",
		observedAtMs: NOW,
	};

	const cases: Array<{
		name: string;
		input: Partial<WindowExhaustionInput>;
		source: string;
		exhaustsAtMs: number | null;
	}> = [
		{
			name: "default target is 100",
			input: {},
			source: "lifetime-primary",
			exhaustsAtMs: NOW + (70 / 3) * HOUR,
		},
		{
			name: "observation-anchored lifetime to 60",
			input: { targetPct: 60 },
			source: "lifetime-primary",
			exhaustsAtMs: NOW + 10 * HOUR,
		},
		{
			name: "now-anchored lifetime to 60",
			input: { targetPct: 60, lifetimeConfidence: "low" },
			source: "lifetime-average",
			exhaustsAtMs: NOW + 10 * HOUR,
		},
		{
			name: "burn anchor: 10% at -4h, 30% now, 5 %/h to 60",
			input: {
				targetPct: 60,
				anchor: {
					anchorMs: NOW - 4 * HOUR,
					anchorPct: 10,
					windowResetMs: NOW + 5 * DAY,
				},
			},
			source: "lifetime-primary",
			exhaustsAtMs: NOW + 6 * HOUR,
		},
		{
			name: "reading at the target is spent",
			input: { targetPct: 30 },
			source: "already-exhausted",
			exhaustsAtMs: NOW,
		},
		{
			name: "reading over the target is spent",
			input: { targetPct: 25 },
			source: "already-exhausted",
			exhaustsAtMs: NOW,
		},
		{
			name: "a target of 0 is ignored",
			input: { targetPct: 0 },
			source: "lifetime-primary",
			exhaustsAtMs: NOW + (70 / 3) * HOUR,
		},
		{
			name: "a target above 100 is ignored",
			input: { targetPct: 150 },
			source: "lifetime-primary",
			exhaustsAtMs: NOW + (70 / 3) * HOUR,
		},
		{
			name: "a non-finite target is ignored",
			input: { targetPct: Number.NaN },
			source: "lifetime-primary",
			exhaustsAtMs: NOW + (70 / 3) * HOUR,
		},
	];
	for (const c of cases) {
		it(c.name, () => {
			const estimate = estimateWindowExhaustion({ ...weekly, ...c.input }, NOW);
			expect(estimate.source).toBe(c.source as never);
			if (c.exhaustsAtMs === null) expect(estimate.exhaustsAtMs).toBeNull();
			else expect(estimate.exhaustsAtMs).toBeCloseTo(c.exhaustsAtMs, -1);
		});
	}

	// A 5h window at 30% with a regression of 10 %/h anchored at NOW.
	const fiveHour: WindowExhaustionInput = {
		utilizationPct: 30,
		resetsAtMs: NOW + 4 * HOUR,
		windowStartMs: NOW - HOUR,
		prediction: null,
	};

	it("moves a regression to 100 back by the points the target leaves unspent", () => {
		const estimate = estimateWindowExhaustion(
			{
				...fiveHour,
				targetPct: 60,
				prediction: prediction({
					etaExhaustMs: NOW + 7 * HOUR,
					resetsAtMs: NOW + 4 * HOUR,
				}),
			},
			NOW,
		);
		expect(estimate.source).toBe("regression");
		expect(estimate.exhaustsAtMs).toBe(NOW + 3 * HOUR);
	});

	it("uses a regression already projected to the target verbatim", () => {
		const estimate = estimateWindowExhaustion(
			{
				...fiveHour,
				targetPct: 60,
				prediction: prediction({
					etaExhaustMs: NOW + 3 * HOUR,
					resetsAtMs: NOW + 4 * HOUR,
					targetPct: 60,
				}),
			},
			NOW,
		);
		expect(estimate.exhaustsAtMs).toBe(NOW + 3 * HOUR);
	});

	it("moves a regression projected to the target out to 100 without one", () => {
		const estimate = estimateWindowExhaustion(
			{
				...fiveHour,
				prediction: prediction({
					etaExhaustMs: NOW + 3 * HOUR,
					resetsAtMs: NOW + 4 * HOUR,
					targetPct: 60,
				}),
			},
			NOW,
		);
		expect(estimate.exhaustsAtMs).toBe(NOW + 7 * HOUR);
	});
});

describe("computeCapacityRunway with a target below 100", () => {
	// 45% of a 5h window that resets in 30 minutes, with a usable regression of
	// 20 %/h: to 100 it fills 2h45m from now, past the reset, and a fresh cycle
	// takes exactly the window's 5h, so it is never dead.
	function account(targetPct?: number): RunwayAccountInput {
		return {
			accountId: "a",
			unmetered: false,
			windows: [
				{
					windowKind: "five_hour",
					utilizationPct: 45,
					resetsAtMs: NOW + 30 * MIN,
					windowStartMs: NOW - 4.5 * HOUR,
					prediction: prediction({
						slopePerHour: 20,
						etaExhaustMs: NOW + 2.75 * HOUR,
						resetsAtMs: NOW + 30 * MIN,
					}),
					...(targetPct !== undefined ? { targetPct } : {}),
				},
			],
		};
	}

	it("never runs out at 100", () => {
		const outcome = computeCapacityRunway([account()], NOW, 2 * DAY, {
			probePaceMargin: false,
		});
		expect(outcome.kind).toBe("beyond-horizon");
	});

	it("runs out in a later cycle at 60 even when the current one survives", () => {
		// Current cycle: 60% at NOW+45m, after the reset. Next cycle starts at
		// NOW+30m and reaches 60% three hours in.
		const outcome = computeCapacityRunway([account(60)], NOW, 2 * DAY, {
			probePaceMargin: false,
		});
		expect(outcome.kind).toBe("runway");
		if (outcome.kind !== "runway") return;
		expect(outcome.exhaustsAtMs).toBe(NOW + 3.5 * HOUR);
	});

	it("is out now when the reading already sits at the target", () => {
		const input = account(45);
		const outcome = computeCapacityRunway([input], NOW, 2 * DAY, {
			probePaceMargin: false,
		});
		expect(outcome.kind).toBe("out-now");
	});
});

describe("weeklyTimeToFull with a target below 100", () => {
	it("refills to the target, not to 100", () => {
		const window = {
			windowKind: "seven_day",
			utilizationPct: 20,
			resetsAtMs: NOW + 5 * DAY,
			windowStartMs: NOW - 2 * DAY,
			prediction: null,
			targetPct: 50,
		};
		const estimate = estimateWindowExhaustion(window, NOW);
		expect(estimate.slopePctPerHour).toBeCloseTo(20 / 48, 9);
		expect(weeklyTimeToFull(window, estimate, NOW)).toBeCloseTo(
			(50 / (20 / 48)) * HOUR,
			-1,
		);
	});
});

describe("computeUsagePrediction with a target below 100", () => {
	const points = [0, 1, 2].map((h) => ({
		t: NOW - (2 - h) * HOUR,
		utilization: 20 + 10 * h,
		resetsAt: NOW + 3 * HOUR,
	}));

	it("projects the regression to the target and states it", () => {
		const p = computeUsagePrediction(points, 50);
		expect(p.state).toBe("rising");
		expect(p.etaExhaustMs).toBe(NOW + HOUR);
		expect(p.targetPct).toBe(50);
		expect(p.willExhaustBeforeReset).toBe(true);
		// Still a utilization, not a share of the target.
		expect(p.predictedAtReset).toBe(70);
	});

	it("leaves the target unstated at 100", () => {
		const p = computeUsagePrediction(points);
		expect(p.etaExhaustMs).toBe(NOW + 6 * HOUR);
		expect(p.targetPct).toBeUndefined();
		expect(p.willExhaustBeforeReset).toBe(false);
	});

	it("reads a reading at the target as exhausted", () => {
		const p = computeUsagePrediction(points, 40);
		expect(p.state).toBe("exhausted");
		expect(p.etaExhaustMs).toBe(NOW);
		expect(p.targetPct).toBe(40);
	});
});

describe("weekly pacing to a target below 100", () => {
	// A seven-day window two days in: an even burn to 100 sits at 28.57%.
	const reset = NOW + 5 * DAY;

	it("scales the pace line to the target", () => {
		expect(computeExpectedPct(reset, "seven_day", NOW)).toBeCloseTo(
			(2 / 7) * 100,
			9,
		);
		expect(
			computeExpectedPct(reset, "seven_day", NOW, undefined, null, 70),
		).toBeCloseTo((2 / 7) * 70, 9);
	});

	it("releases a throttle when an even burn to the target catches up", () => {
		// 25% is behind the pace to 100 and ahead of the pace to 70 (20%).
		expect(computeThrottleResumeAt(reset, "seven_day", 25, NOW)).toBeNull();
		const resumeAt = computeThrottleResumeAt(
			reset,
			"seven_day",
			25,
			NOW,
			undefined,
			null,
			70,
		);
		expect(resumeAt).toBeCloseTo(NOW - 2 * DAY + (25 / 70) * 7 * DAY, -1);
	});
});

describe("toRunwayAccountInput carries the account's ceilings", () => {
	const usageData = {
		five_hour: {
			utilization: 20,
			resets_at: new Date(NOW + 2 * HOUR).toISOString(),
		},
		seven_day: {
			utilization: 40,
			resets_at: new Date(NOW + 3 * DAY).toISOString(),
		},
		limits: [
			{
				kind: "weekly_scoped",
				group: "weekly",
				percent: 30,
				severity: "normal",
				resets_at: new Date(NOW + 3 * DAY).toISOString(),
				scope: { model: { id: null, display_name: "Fable" }, surface: null },
				is_active: false,
			},
		],
	};
	const source = {
		id: "a",
		name: "a",
		provider: "anthropic",
		usageData: usageData as never,
		usageObservedAtMs: NOW,
	};

	it("targets each window at its ceiling", () => {
		const input = toRunwayAccountInput({
			...source,
			usageCeilings: { fiveHourPct: 40, weeklyPct: 70 },
		});
		const targets = Object.fromEntries(
			input.windows.map((w) => [w.windowKind, w.targetPct]),
		);
		expect(targets).toEqual({ five_hour: 40, seven_day: 70 });
	});

	it("states no target without a ceiling", () => {
		const input = toRunwayAccountInput({
			...source,
			usageCeilings: { fiveHourPct: null, weeklyPct: null },
		});
		expect(input.windows.every((w) => w.targetPct === undefined)).toBe(true);
	});

	it("targets a scoped weekly window at the weekly ceiling", () => {
		const input = toScopedFamilyRunwayInput(
			{ ...source, usageCeilings: { fiveHourPct: null, weeklyPct: 70 } },
			"fable",
			NOW,
		);
		const scoped = input?.windows.find(
			(w) => w.windowKind !== "five_hour" && w.windowKind !== "seven_day",
		);
		expect(scoped?.targetPct).toBe(70);
	});
});

describe("computeWorkloadHeadroom with a ceilinged account", () => {
	function account(weeklyCeilingPct: number | null) {
		return {
			id: "c1",
			name: "c1",
			provider: "anthropic",
			usageData: {
				five_hour: {
					utilization: 10,
					resets_at: new Date(NOW + HOUR).toISOString(),
				},
				seven_day: {
					utilization: 60,
					resets_at: new Date(NOW + 2 * DAY).toISOString(),
				},
				limits: [],
			} as never,
			usageObservedAtMs: NOW,
			usageCeilings: { fiveHourPct: null, weeklyPct: weeklyCeilingPct },
		};
	}

	it("counts an account at its weekly ceiling as spent", () => {
		const row = computeWorkloadHeadroom([account(60)], NOW).find(
			(candidate) => candidate.dimensionId === "anthropic",
		);
		expect(row?.outcome.kind).toBe("out-now");
		expect(row?.spentAccountIds).toEqual(["c1"]);
	});

	it("does not count the same reading as spent without a ceiling", () => {
		const row = computeWorkloadHeadroom([account(null)], NOW).find(
			(candidate) => candidate.dimensionId === "anthropic",
		);
		expect(row?.spentAccountIds).toEqual([]);
	});
});
