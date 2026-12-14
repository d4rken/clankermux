import { describe, expect, it } from "bun:test";
import type { UsageCeilings, UsagePrediction } from "@clankermux/types";
import {
	type RunwayAccountSource,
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
import type { UsageAxisEvidence } from "../usage-ceilings";
import { computeUsagePrediction } from "../usage-prediction";
import { computeWeeklyWorkloads } from "../weekly-workloads";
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

describe("computeWeeklyWorkloads with a ceilinged account", () => {
	function risk(weeklyPct: number, weeklyCeilingPct: number | null) {
		const [workload] = computeWeeklyWorkloads(
			[
				{
					id: "c1",
					name: "c1",
					provider: "anthropic",
					usageData: null,
					usageObservedAtMs: NOW,
					windowObservations: {
						fiveHour: null,
						sevenDay: { pct: weeklyPct, resetMs: NOW + 2 * DAY },
					},
					usageCeilings: { fiveHourPct: null, weeklyPct: weeklyCeilingPct },
				},
			],
			NOW,
		);
		return workload?.risk;
	}

	it("counts a reading at the ceiling as spent", () => {
		expect(risk(60, 60)).toMatchObject({ spentAccounts: 1, atRiskAccounts: 0 });
	});

	it("counts a reading past the ceiling as spent, not at risk", () => {
		expect(risk(65, 60)).toMatchObject({ spentAccounts: 1, atRiskAccounts: 0 });
	});

	it("does not count the same reading as spent without a ceiling", () => {
		expect(risk(65, null)).toMatchObject({ spentAccounts: 0 });
	});
});

describe("the runway with the ceiling evidence routing reads", () => {
	const fiveHourReset = NOW + 2 * HOUR;
	const weeklyReset = NOW + 3 * DAY;
	function axis(
		over: Partial<UsageAxisEvidence> & Pick<UsageAxisEvidence, "axis">,
	): UsageAxisEvidence {
		return {
			state: "observed",
			utilization: 10,
			resetAtMs: over.axis === "five_hour" ? fiveHourReset : weeklyReset,
			observedAtMs: NOW,
			channel: "header",
			freshForMs: 10 * MIN,
			...over,
		};
	}
	function source(
		axes: UsageAxisEvidence[],
		usageCeilings: UsageCeilings = { fiveHourPct: 60, weeklyPct: 60 },
		id = "a",
	): RunwayAccountSource {
		return {
			id,
			name: id,
			provider: "anthropic",
			usageData: {
				five_hour: {
					utilization: 40,
					resets_at: new Date(fiveHourReset).toISOString(),
				},
				seven_day: {
					utilization: 30,
					resets_at: new Date(weeklyReset).toISOString(),
				},
				limits: [
					{
						kind: "weekly_scoped",
						group: "weekly",
						percent: 20,
						resets_at: new Date(weeklyReset).toISOString(),
						scope: { model: { id: "fable", display_name: "Fable" } },
						is_active: true,
					},
				],
			} as never,
			usageObservedAtMs: NOW - 5 * MIN,
			usageCeilings,
			usageCeilingEvidence: { atMs: NOW, axes },
		};
	}
	const fresh = [axis({ axis: "five_hour" }), axis({ axis: "weekly" })];
	const run = (...sources: RunwayAccountSource[]) =>
		computeCapacityRunway(sources.map(toRunwayAccountInput), NOW, 2 * DAY, {
			probePaceMargin: false,
		});

	it("adds nothing while every ceilinged window is under its ceiling", () => {
		const input = toRunwayAccountInput(source(fresh));
		expect(input.ceilingHolds).toBeUndefined();
		expect(input.ceilingUsageUnknown).toBeUndefined();
	});

	it("holds the account dead until a fresher reading's window resets", () => {
		// The windows read 40% of the 5h; the header behind them reads 62%.
		const held = source([
			axis({ axis: "five_hour", utilization: 62 }),
			axis({ axis: "weekly" }),
		]);
		expect(toRunwayAccountInput(held).ceilingHolds).toEqual([
			{ windowKind: "five_hour", untilMs: fiveHourReset },
		]);
		const outcome = run(held);
		expect(outcome.kind).toBe("out-now");
		if (outcome.kind !== "out-now") return;
		expect(outcome.causes).toEqual([
			expect.objectContaining({ accountId: "a", windowKind: "five_hour" }),
		]);
		expect(outcome.unprojectableAccountIds).toEqual([]);
	});

	it("holds on the OAuth-apps window, which no runway window reads", () => {
		const input = toRunwayAccountInput(
			source([...fresh, axis({ axis: "weekly_oauth_apps", utilization: 61 })]),
		);
		expect(input.ceilingHolds).toEqual([
			{ windowKind: "seven_day_oauth_apps", untilMs: weeklyReset },
		]);
	});

	it("keeps a held account in the pool: the others carry it", () => {
		const held = source(
			[axis({ axis: "five_hour", utilization: 62 }), axis({ axis: "weekly" })],
			undefined,
			"held",
		);
		const outcome = run(held, source(fresh, undefined, "free"));
		expect(outcome.kind).not.toBe("out-now");
		expect(
			"unprojectableAccountIds" in outcome
				? outcome.unprojectableAccountIds
				: null,
		).toEqual([]);
	});

	it.each([
		["unknown usage", [axis({ axis: "five_hour" }), unknownAxis("weekly")]],
		[
			"a stale reading",
			[
				axis({ axis: "five_hour" }),
				axis({ axis: "weekly", observedAtMs: NOW - HOUR }),
			],
		],
		[
			"a reading at the ceiling with no reset",
			[
				axis({ axis: "five_hour" }),
				axis({ axis: "weekly", utilization: 70, resetAtMs: null }),
			],
		],
	])("makes the account unprojectable on %s", (_, axes) => {
		const input = toRunwayAccountInput(source(axes as UsageAxisEvidence[]));
		expect(input.ceilingUsageUnknown).toBe(true);
		expect(run(source(axes as UsageAxisEvidence[])).kind).toBe("unknown");
		const pooled = run(
			source(axes as UsageAxisEvidence[], undefined, "blind"),
			source(fresh, undefined, "seen"),
		);
		expect(
			"unprojectableAccountIds" in pooled
				? pooled.unprojectableAccountIds
				: null,
		).toEqual(["blind"]);
	});

	it("holds a family's scoped window only for that family", () => {
		const held = source([
			...fresh,
			axis({ axis: "weekly_scoped", family: "fable", utilization: 70 }),
		]);
		expect(toRunwayAccountInput(held).ceilingHolds).toBeUndefined();
		expect(toScopedFamilyRunwayInput(held, "fable", NOW)?.ceilingHolds).toEqual(
			[{ windowKind: "weekly_scoped:fable", untilMs: weeklyReset }],
		);
	});

	it("carries the account-wide holds into a family's view", () => {
		const held = source([
			axis({ axis: "five_hour", utilization: 62 }),
			axis({ axis: "weekly" }),
			unknownAxis("weekly_scoped", "fable"),
		]);
		expect(toScopedFamilyRunwayInput(held, "fable", NOW)).toMatchObject({
			ceilingHolds: [{ windowKind: "five_hour", untilMs: fiveHourReset }],
			ceilingUsageUnknown: true,
		});
	});

	it("reads nothing without a ceiling", () => {
		const input = toRunwayAccountInput(
			source([unknownAxis("weekly")], { fiveHourPct: null, weeklyPct: null }),
		);
		expect(input.ceilingUsageUnknown).toBeUndefined();
	});

	it("leaves a 5h hold out of the weekly budget", () => {
		const [workload] = computeWeeklyWorkloads(
			[
				source([
					axis({ axis: "five_hour", utilization: 62 }),
					axis({ axis: "weekly" }),
				]),
			],
			NOW,
		);
		expect(workload?.risk.spentAccounts).toBe(0);
	});

	it("counts a weekly hold as spent in the weekly budget", () => {
		const [workload] = computeWeeklyWorkloads(
			[
				source([
					axis({ axis: "five_hour" }),
					axis({ axis: "weekly", utilization: 61 }),
				]),
			],
			NOW,
		);
		expect(workload?.risk).toMatchObject({
			spentAccounts: 1,
			atRiskAccounts: 0,
		});
	});

	/** {@link source} whose poll reads `fiveHourPct` and `weeklyPct`. */
	function polled(
		axes: UsageAxisEvidence[],
		fiveHourPct: number,
		weeklyPct: number,
	): RunwayAccountSource {
		const base = source(axes);
		return {
			...base,
			usageData: {
				...(base.usageData as object),
				five_hour: {
					utilization: fiveHourPct,
					resets_at: new Date(fiveHourReset).toISOString(),
				},
				seven_day: {
					utilization: weeklyPct,
					resets_at: new Date(weeklyReset).toISOString(),
				},
			} as never,
		};
	}

	it("names a window once when the poll and the ceiling both find it spent", () => {
		const held = polled(
			[axis({ axis: "five_hour" }), axis({ axis: "weekly", utilization: 65 })],
			40,
			65,
		);
		const outcome = run(held);
		expect(outcome.kind).toBe("out-now");
		if (outcome.kind !== "out-now") return;
		expect(outcome.causes).toEqual([
			{ accountId: "a", windowKind: "seven_day" },
		]);
	});

	it("keeps a dated hold while another window is still learning", () => {
		const held = polled(
			[
				axis({ axis: "five_hour", utilization: 0 }),
				axis({ axis: "weekly" }),
				axis({ axis: "weekly_oauth_apps", utilization: 61 }),
			],
			0,
			30,
		);
		const outcome = run(held);
		expect(outcome.kind).toBe("out-now");
		if (outcome.kind !== "out-now") return;
		expect(outcome.causes).toEqual([
			{ accountId: "a", windowKind: "seven_day_oauth_apps" },
		]);
		expect(outcome.learningAccountIds).toEqual(["a"]);
		expect(outcome.unprojectableAccountIds).toEqual(["a"]);
	});

	it("keeps a dated hold beside a ceiling axis it cannot read", () => {
		const tomorrow = NOW + DAY;
		const base = source([
			axis({ axis: "five_hour" }),
			axis({ axis: "weekly", utilization: 70, resetAtMs: tomorrow }),
			unknownAxis("weekly_oauth_apps"),
		]);
		const held: RunwayAccountSource = {
			...base,
			usageData: {
				...(base.usageData as object),
				seven_day: {
					utilization: 70,
					resets_at: new Date(tomorrow).toISOString(),
				},
			} as never,
		};
		expect(toRunwayAccountInput(held)).toMatchObject({
			ceilingHolds: [{ windowKind: "seven_day", untilMs: tomorrow }],
			ceilingUsageUnknown: true,
		});
		const outcome = run(held);
		expect(outcome.kind).toBe("out-now");
		if (outcome.kind !== "out-now") return;
		expect(outcome.causes).toEqual([
			{ accountId: "a", windowKind: "seven_day" },
		]);
		expect(outcome.unprojectableAccountIds).toEqual(["a"]);
		// Unprojectable once the hold ends.
		expect(
			computeCapacityRunway([toRunwayAccountInput(held)], NOW + 2 * DAY, DAY, {
				probePaceMargin: false,
			}).kind,
		).toBe("unknown");
	});

	function unknownAxis(
		which: UsageAxisEvidence["axis"],
		family?: UsageAxisEvidence["family"],
	): UsageAxisEvidence {
		return {
			axis: which,
			...(family ? { family } : {}),
			state: "unknown",
			utilization: null,
			resetAtMs: null,
			observedAtMs: null,
			channel: "poll",
			freshForMs: 10 * MIN,
		};
	}
});

describe("a ceiling hold on an account with a learning window", () => {
	const learningHeld = (untilMs: number): RunwayAccountInput => ({
		accountId: "held",
		unmetered: false,
		windows: [
			{
				windowKind: "five_hour",
				utilizationPct: 0,
				resetsAtMs: NOW + 4 * HOUR,
				windowStartMs: NOW - HOUR,
				prediction: null,
			},
		],
		ceilingHolds: [{ windowKind: "seven_day_oauth_apps", untilMs }],
	});
	// 5h at 45% resetting in 30 minutes, filling at 20 %/h to a 60% target:
	// the next cycle reaches it at NOW+3.5h and is dead until NOW+5.5h.
	const projecting: RunwayAccountInput = {
		accountId: "projecting",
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
				targetPct: 60,
			},
		],
	};
	const run = (accounts: RunwayAccountInput[], now = NOW) =>
		computeCapacityRunway(accounts, now, 2 * DAY, { probePaceMargin: false });

	it("projects nothing for the account once the hold ends", () => {
		const outcome = run([learningHeld(NOW + 2 * HOUR), projecting]);
		expect(outcome.kind).toBe("runway");
		if (outcome.kind !== "runway") return;
		expect(outcome.exhaustsAtMs).toBe(NOW + 3.5 * HOUR);
		expect(outcome.causes).toEqual([
			{ accountId: "projecting", windowKind: "five_hour" },
		]);
		expect(outcome.learningAccountIds).toEqual(["held"]);
	});

	it("names the hold while it still covers the run-out", () => {
		const outcome = run([learningHeld(NOW + 4 * HOUR), projecting]);
		expect(outcome.kind).toBe("runway");
		if (outcome.kind !== "runway") return;
		expect(outcome.causes).toEqual([
			{ accountId: "held", windowKind: "seven_day_oauth_apps" },
			{ accountId: "projecting", windowKind: "five_hour" },
		]);
	});

	it("is unknown again after the hold has passed", () => {
		const outcome = run([learningHeld(NOW + 2 * HOUR)], NOW + 3 * HOUR);
		expect(outcome).toEqual({ kind: "unknown", learningAccountIds: ["held"] });
	});

	it("reads no window from a hold alone", () => {
		const unread: RunwayAccountInput = {
			accountId: "held",
			unmetered: false,
			windows: [],
			ceilingHolds: [{ windowKind: "five_hour", untilMs: NOW + 2 * HOUR }],
		};
		const now = run([unread]);
		expect(now.kind).toBe("out-now");
		if (now.kind !== "out-now") return;
		expect(now.causes).toEqual([
			{ accountId: "held", windowKind: "five_hour" },
		]);
		expect(now.unprojectableAccountIds).toEqual(["held"]);
		expect(run([unread], NOW + 3 * HOUR)).toEqual({ kind: "unknown" });
	});
});
