import { describe, expect, it } from "bun:test";
import type { CapacitySignal, UsageCeilings } from "@clankermux/types";
import {
	capacityToUsageCeilings,
	effectiveUsageEvidenceState,
	evaluateUsageCeilings,
	isNearUsageCeiling,
	poolUsageCeilingRecoveryAtMs,
	type UsageAxisEvidence,
	usageCeilingHeadroom,
	usageCeilingRecoveryAtMs,
} from "../usage-ceilings";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const FRESH_FOR = 18 * MIN;

function axis(overrides: Partial<UsageAxisEvidence>): UsageAxisEvidence {
	return {
		axis: "weekly",
		state: "observed",
		utilization: 50,
		resetAtMs: NOW + 48 * HOUR,
		observedAtMs: NOW - MIN,
		channel: "poll",
		freshForMs: FRESH_FOR,
		...overrides,
	};
}

const BOTH: UsageCeilings = { fiveHourPct: 80, weeklyPct: 70 };
const NONE: UsageCeilings = { fiveHourPct: null, weeklyPct: null };

describe("effectiveUsageEvidenceState", () => {
	const cases: Array<[string, Partial<UsageAxisEvidence>, string]> = [
		["fresh observed reading", {}, "observed"],
		["idle window", { state: "idle", utilization: 0, resetAtMs: null }, "idle"],
		[
			"structurally absent window",
			{
				state: "absent_verified",
				utilization: null,
				observedAtMs: null,
				structural: true,
			},
			"absent_verified",
		],
		[
			"structural absence never ages",
			{
				state: "absent_verified",
				utilization: null,
				resetAtMs: null,
				observedAtMs: NOW - 10 * HOUR,
				structural: true,
			},
			"absent_verified",
		],
		[
			"absence a fresh reading reported",
			{ state: "absent_verified", utilization: null, resetAtMs: null },
			"absent_verified",
		],
		[
			"absence a stale reading reported",
			{
				state: "absent_verified",
				utilization: null,
				resetAtMs: null,
				observedAtMs: NOW - 19 * MIN,
			},
			"unknown",
		],
		[
			"absence from an untimed reading",
			{
				state: "absent_verified",
				utilization: null,
				resetAtMs: null,
				observedAtMs: null,
			},
			"unknown",
		],
		[
			"unknown stays unknown",
			{ state: "unknown", utilization: null },
			"unknown",
		],
		[
			"untimed reading (observation time unknown)",
			{ observedAtMs: null },
			"unknown",
		],
		[
			"untimed idle window",
			{ state: "idle", utilization: 0, resetAtMs: null, observedAtMs: null },
			"unknown",
		],
		["observed without a utilization", { utilization: null }, "unknown"],
		["reset already passed", { resetAtMs: NOW - 1 }, "unknown"],
		["reset exactly now", { resetAtMs: NOW }, "unknown"],
		["undated observed reading", { resetAtMs: null }, "observed"],
		[
			"10 min old, inside an 18 min bound",
			{ observedAtMs: NOW - 10 * MIN },
			"observed",
		],
		["exactly at the bound", { observedAtMs: NOW - FRESH_FOR }, "observed"],
		["one ms past the bound", { observedAtMs: NOW - FRESH_FOR - 1 }, "unknown"],
		[
			"20 min old, past an 18 min bound",
			{ observedAtMs: NOW - 20 * MIN },
			"unknown",
		],
		[
			"12 min old against an active-cadence bound of 5 min",
			{ observedAtMs: NOW - 12 * MIN, freshForMs: 5 * MIN },
			"unknown",
		],
		[
			"stale idle window",
			{
				state: "idle",
				utilization: 0,
				resetAtMs: null,
				observedAtMs: NOW - 19 * MIN,
			},
			"unknown",
		],
	];
	for (const [label, overrides, expected] of cases) {
		it(label, () => {
			expect(effectiveUsageEvidenceState(axis(overrides), NOW)).toBe(
				expected as UsageAxisEvidence["state"],
			);
		});
	}
});

describe("evaluateUsageCeilings", () => {
	it("no ceilings: nothing blocks, even unknown evidence", () => {
		const result = evaluateUsageCeilings(
			[axis({ state: "unknown", utilization: null })],
			NONE,
			NOW,
		);
		expect(result).toEqual({
			blockers: [],
			requestBlockers: [],
			eligible: true,
			recoveryAtMs: null,
		});
	});

	it("below the ceiling is eligible", () => {
		const result = evaluateUsageCeilings(
			[axis({ utilization: 69.9 })],
			BOTH,
			NOW,
		);
		expect(result.eligible).toBe(true);
		expect(result.blockers).toEqual([]);
	});

	it("at the ceiling blocks with the window's reset", () => {
		const reset = NOW + 30 * HOUR;
		const result = evaluateUsageCeilings(
			[axis({ utilization: 70, resetAtMs: reset })],
			BOTH,
			NOW,
		);
		expect(result.blockers).toEqual([
			{
				axis: "weekly",
				reason: "at_ceiling",
				utilization: 70,
				resetAtMs: reset,
			},
		]);
		expect(result.eligible).toBe(false);
		expect(result.recoveryAtMs).toBe(reset);
	});

	it("the 5h ceiling applies to the 5h window only", () => {
		const result = evaluateUsageCeilings(
			[
				axis({ axis: "five_hour", utilization: 75 }),
				axis({ axis: "weekly", utilization: 75 }),
			],
			BOTH,
			NOW,
		);
		expect(result.blockers.map((b) => b.axis)).toEqual(["weekly"]);
	});

	it("the weekly ceiling covers OAuth-apps and scoped weekly windows", () => {
		const result = evaluateUsageCeilings(
			[
				axis({ axis: "weekly", utilization: 10 }),
				axis({ axis: "weekly_oauth_apps", utilization: 71 }),
				axis({ axis: "weekly_scoped", family: "opus", utilization: 90 }),
			],
			BOTH,
			NOW,
		);
		expect(result.blockers.map((b) => [b.axis, b.family])).toEqual([
			["weekly_oauth_apps", undefined],
			["weekly_scoped", "opus"],
		]);
	});

	it("idle (0%) never reaches a ceiling", () => {
		const result = evaluateUsageCeilings(
			[
				axis({
					axis: "five_hour",
					state: "idle",
					utilization: 0,
					resetAtMs: null,
				}),
			],
			{ fiveHourPct: 1, weeklyPct: null },
			NOW,
		);
		expect(result.eligible).toBe(true);
	});

	it("a verified absent window never blocks", () => {
		const result = evaluateUsageCeilings(
			[
				axis({
					axis: "five_hour",
					state: "absent_verified",
					utilization: null,
					observedAtMs: null,
					structural: true,
				}),
			],
			{ fiveHourPct: 1, weeklyPct: null },
			NOW,
		);
		expect(result.eligible).toBe(true);
	});

	it("an absence from a reading past its bound is unknown, so it blocks", () => {
		const result = evaluateUsageCeilings(
			[
				axis({
					axis: "five_hour",
					state: "absent_verified",
					utilization: null,
					resetAtMs: null,
					observedAtMs: NOW - 30 * MIN,
				}),
			],
			{ fiveHourPct: 50, weeklyPct: null },
			NOW,
		);
		expect(result.blockers).toEqual([
			{
				axis: "five_hour",
				reason: "usage_unknown",
				utilization: null,
				resetAtMs: null,
			},
		]);
	});

	const unknownCases: Array<[string, Partial<UsageAxisEvidence>]> = [
		["no reading", { state: "unknown", utilization: null }],
		["untimed recovered reading at 0%", { utilization: 0, observedAtMs: null }],
		[
			"placeholder zero (unknown, not 0%)",
			{ state: "unknown", utilization: null },
		],
		["elapsed reset", { utilization: 5, resetAtMs: NOW - MIN }],
		[
			"15 min old reading under a 5 min bound",
			{ observedAtMs: NOW - 15 * MIN, freshForMs: 5 * MIN },
		],
		[
			"19 min old reading under an 18 min bound",
			{ utilization: 1, observedAtMs: NOW - 19 * MIN },
		],
	];
	for (const [label, overrides] of unknownCases) {
		it(`fails closed on ${label}`, () => {
			const result = evaluateUsageCeilings([axis(overrides)], BOTH, NOW);
			expect(result.blockers).toEqual([
				{
					axis: "weekly",
					reason: "usage_unknown",
					utilization: null,
					resetAtMs: null,
				},
			]);
			expect(result.eligible).toBe(false);
			expect(result.recoveryAtMs).toBeNull();
		});
	}

	it("a 15 min old reading still counts under the idle-cadence bound", () => {
		const result = evaluateUsageCeilings(
			[axis({ utilization: 60, observedAtMs: NOW - 15 * MIN })],
			BOTH,
			NOW,
		);
		expect(result.eligible).toBe(true);
	});

	it("an unknown window without a ceiling does not block", () => {
		const result = evaluateUsageCeilings(
			[axis({ axis: "five_hour", state: "unknown", utilization: null })],
			{ fiveHourPct: null, weeklyPct: 70 },
			NOW,
		);
		expect(result.eligible).toBe(true);
	});

	describe("scoped families", () => {
		const evidence = [
			axis({ axis: "weekly", utilization: 20 }),
			axis({ axis: "weekly_scoped", family: "opus", utilization: 95 }),
			axis({
				axis: "weekly_scoped",
				family: "fable",
				state: "unknown",
				utilization: null,
			}),
			axis({ axis: "weekly_scoped", family: "sonnet", utilization: 10 }),
		];

		it("block only requests of their own family", () => {
			expect(
				evaluateUsageCeilings(evidence, BOTH, NOW, "sonnet").eligible,
			).toBe(true);
			expect(evaluateUsageCeilings(evidence, BOTH, NOW, "opus").eligible).toBe(
				false,
			);
			expect(evaluateUsageCeilings(evidence, BOTH, NOW, "fable").eligible).toBe(
				false,
			);
		});

		it("are listed on the account without blocking a familyless request", () => {
			const result = evaluateUsageCeilings(evidence, BOTH, NOW);
			expect(result.blockers.map((b) => [b.family, b.reason])).toEqual([
				["opus", "at_ceiling"],
				["fable", "usage_unknown"],
			]);
			expect(result.requestBlockers).toEqual([]);
			expect(result.eligible).toBe(true);
		});

		it("request blockers keep account-wide blockers beside the family's", () => {
			const result = evaluateUsageCeilings(
				[
					...evidence,
					axis({ axis: "five_hour", utilization: 85, resetAtMs: NOW + HOUR }),
				],
				BOTH,
				NOW,
				"opus",
			);
			expect(result.requestBlockers.map((b) => b.axis)).toEqual([
				"weekly_scoped",
				"five_hour",
			]);
		});
	});

	describe("recovery", () => {
		it("is the latest reset when several windows block", () => {
			const fiveReset = NOW + 2 * HOUR;
			const weekReset = NOW + 50 * HOUR;
			const result = evaluateUsageCeilings(
				[
					axis({ axis: "five_hour", utilization: 90, resetAtMs: fiveReset }),
					axis({ axis: "weekly", utilization: 90, resetAtMs: weekReset }),
				],
				BOTH,
				NOW,
			);
			expect(result.recoveryAtMs).toBe(weekReset);
		});

		it("is null when any blocker is undated", () => {
			const result = evaluateUsageCeilings(
				[
					axis({ axis: "five_hour", utilization: 90, resetAtMs: NOW + HOUR }),
					axis({ axis: "weekly", utilization: 90, resetAtMs: null }),
				],
				BOTH,
				NOW,
			);
			expect(result.blockers).toHaveLength(2);
			expect(result.recoveryAtMs).toBeNull();
		});

		it("is null when an unknown window blocks beside a dated one", () => {
			const result = evaluateUsageCeilings(
				[
					axis({ axis: "five_hour", utilization: 90, resetAtMs: NOW + HOUR }),
					axis({ axis: "weekly", state: "unknown", utilization: null }),
				],
				BOTH,
				NOW,
			);
			expect(result.recoveryAtMs).toBeNull();
		});

		it("ignores a scoped blocker of another family", () => {
			const fiveReset = NOW + HOUR;
			const result = evaluateUsageCeilings(
				[
					axis({ axis: "five_hour", utilization: 90, resetAtMs: fiveReset }),
					axis({
						axis: "weekly_scoped",
						family: "opus",
						utilization: 90,
						resetAtMs: null,
					}),
				],
				BOTH,
				NOW,
				"sonnet",
			);
			expect(result.recoveryAtMs).toBe(fiveReset);
		});

		describe("several windows of one family are simultaneous constraints", () => {
			const fable = (overrides: Partial<UsageAxisEvidence>) =>
				axis({ axis: "weekly_scoped", family: "fable", ...overrides });

			it("each blocks on its own, and the latest reset recovers", () => {
				const result = evaluateUsageCeilings(
					[
						fable({ utilization: 80, resetAtMs: NOW + 20 * HOUR }),
						fable({ utilization: 75, resetAtMs: NOW + 60 * HOUR }),
						fable({ utilization: 10, resetAtMs: NOW + 90 * HOUR }),
					],
					BOTH,
					NOW,
					"fable",
				);
				expect(
					result.requestBlockers.map((b) => [b.reason, b.resetAtMs]),
				).toEqual([
					["at_ceiling", NOW + 20 * HOUR],
					["at_ceiling", NOW + 60 * HOUR],
				]);
				expect(result.recoveryAtMs).toBe(NOW + 60 * HOUR);
			});

			it("an unreadable sibling keeps its own blocker beside one at the ceiling", () => {
				const result = evaluateUsageCeilings(
					[
						fable({ utilization: 80, resetAtMs: NOW + 20 * HOUR }),
						fable({ state: "unknown", utilization: null, resetAtMs: null }),
					],
					BOTH,
					NOW,
					"fable",
				);
				expect(result.requestBlockers.map((b) => b.reason)).toEqual([
					"at_ceiling",
					"usage_unknown",
				]);
				expect(result.eligible).toBe(false);
				expect(result.recoveryAtMs).toBeNull();
			});

			it("an unreadable sibling blocks even when the readable one is below", () => {
				const result = evaluateUsageCeilings(
					[
						fable({ utilization: 5, resetAtMs: NOW + 20 * HOUR }),
						fable({ state: "unknown", utilization: null, resetAtMs: null }),
					],
					BOTH,
					NOW,
					"fable",
				);
				expect(result.requestBlockers.map((b) => b.reason)).toEqual([
					"usage_unknown",
				]);
			});
		});

		it("account recovery is null without blockers", () => {
			expect(usageCeilingRecoveryAtMs([])).toBeNull();
		});

		it("pool recovery is the earliest dated account", () => {
			expect(
				poolUsageCeilingRecoveryAtMs([null, NOW + 5 * HOUR, NOW + 2 * HOUR]),
			).toBe(NOW + 2 * HOUR);
			expect(poolUsageCeilingRecoveryAtMs([null, null])).toBeNull();
			expect(poolUsageCeilingRecoveryAtMs([])).toBeNull();
		});
	});
});

describe("usageCeilingHeadroom", () => {
	it("measures to the ceiling, 100 without one, and null when unknown", () => {
		const reset = NOW + HOUR;
		const result = usageCeilingHeadroom(
			[
				axis({ axis: "five_hour", utilization: 30, resetAtMs: reset }),
				axis({ axis: "weekly", utilization: 75 }),
				axis({
					axis: "weekly_scoped",
					family: "opus",
					state: "unknown",
					utilization: null,
				}),
				axis({
					axis: "weekly_oauth_apps",
					state: "absent_verified",
					utilization: null,
					observedAtMs: null,
					structural: true,
				}),
			],
			{ fiveHourPct: null, weeklyPct: 70 },
			NOW,
		);
		expect(result).toEqual([
			{ axis: "five_hour", limitPct: 100, headroomPct: 70, resetAtMs: reset },
			{
				axis: "weekly",
				limitPct: 70,
				headroomPct: 0,
				resetAtMs: NOW + 48 * HOUR,
			},
			{
				axis: "weekly_scoped",
				family: "opus",
				limitPct: 70,
				headroomPct: null,
				resetAtMs: null,
			},
		]);
	});

	it("an idle window has its whole ceiling left", () => {
		const [only] = usageCeilingHeadroom(
			[axis({ state: "idle", utilization: 0, resetAtMs: null })],
			BOTH,
			NOW,
		);
		expect(only?.headroomPct).toBe(70);
	});
});

describe("isNearUsageCeiling", () => {
	const POLL_ONLY = new Set(["weekly_oauth_apps", "weekly_scoped"] as const);

	it("within the margin of a poll-only window's ceiling", () => {
		const near = [
			axis({ axis: "weekly_scoped", family: "opus", utilization: 65 }),
		];
		expect(isNearUsageCeiling(near, BOTH, POLL_ONLY)).toBe(true);
		const far = [
			axis({ axis: "weekly_scoped", family: "opus", utilization: 64.9 }),
		];
		expect(isNearUsageCeiling(far, BOTH, POLL_ONLY)).toBe(false);
	});

	it("past the ceiling counts as near", () => {
		expect(
			isNearUsageCeiling(
				[axis({ axis: "weekly_oauth_apps", utilization: 100 })],
				BOTH,
				POLL_ONLY,
			),
		).toBe(true);
	});

	it("ignores windows outside the requested axes and windows without a ceiling", () => {
		expect(
			isNearUsageCeiling(
				[axis({ axis: "weekly", utilization: 99 })],
				BOTH,
				POLL_ONLY,
			),
		).toBe(false);
		expect(
			isNearUsageCeiling(
				[axis({ axis: "weekly_scoped", family: "opus", utilization: 99 })],
				NONE,
				POLL_ONLY,
			),
		).toBe(false);
	});

	it("reads a stale reading's value rather than dropping it", () => {
		const stale = [
			axis({
				axis: "weekly_scoped",
				family: "opus",
				utilization: 68,
				observedAtMs: NOW - 40 * MIN,
			}),
		];
		expect(isNearUsageCeiling(stale, BOTH, POLL_ONLY)).toBe(true);
	});

	it("unknown evidence is not near", () => {
		expect(
			isNearUsageCeiling(
				[
					axis({
						axis: "weekly_scoped",
						family: "opus",
						state: "unknown",
						utilization: null,
					}),
				],
				BOTH,
				POLL_ONLY,
			),
		).toBe(false);
	});
});

describe("capacityToUsageCeilings", () => {
	// 5h at 20%, weekly at 50%.
	const signal: CapacitySignal = {
		minHeadroom: 50,
		sessionHeadroom: 80,
		soonestResetMs: NOW + 2 * HOUR,
		bindingUtilization: 50,
		weeklyResetMs: NOW + 48 * HOUR,
		bindingWeeklyResetMs: NOW + 48 * HOUR,
		weeklyHeadroom: 50,
		sessionResetMs: NOW + 2 * HOUR,
		extraUsageUtilization: null,
	};
	const evidence = [
		axis({ axis: "five_hour", utilization: 20, resetAtMs: NOW + 2 * HOUR }),
		axis({ axis: "weekly", utilization: 50 }),
	];
	const adapt = (
		ceilings: UsageCeilings,
		items: UsageAxisEvidence[] = evidence,
	) =>
		capacityToUsageCeilings(signal, usageCeilingHeadroom(items, ceilings, NOW));

	it("returns the signal itself without a ceiling", () => {
		expect(adapt(NONE)).toBe(signal);
	});

	const cases: Array<
		[
			string,
			UsageCeilings,
			UsageAxisEvidence[] | undefined,
			Partial<CapacitySignal>,
		]
	> = [
		[
			"weekly ceiling 60 leaves 10 points",
			{ fiveHourPct: null, weeklyPct: 60 },
			undefined,
			{
				weeklyHeadroom: 10,
				minHeadroom: 10,
				sessionHeadroom: 80,
				bindingUtilization: 90,
			},
		],
		[
			"5h ceiling 30 leaves 10 points on the session only",
			{ fiveHourPct: 30, weeklyPct: null },
			undefined,
			{
				sessionHeadroom: 10,
				minHeadroom: 10,
				weeklyHeadroom: 50,
				bindingUtilization: 90,
			},
		],
		[
			"a weekly at its ceiling has none left",
			{ fiveHourPct: null, weeklyPct: 50 },
			undefined,
			{ weeklyHeadroom: 0, minHeadroom: 0, bindingUtilization: 100 },
		],
		[
			"an unknown ceilinged weekly has none left",
			{ fiveHourPct: null, weeklyPct: 90 },
			[evidence[0], axis({ axis: "weekly", observedAtMs: null })],
			{ weeklyHeadroom: 0, minHeadroom: 0, bindingUtilization: 100 },
		],
		[
			"the OAuth-apps weekly takes the weekly ceiling",
			{ fiveHourPct: null, weeklyPct: 60 },
			[...evidence, axis({ axis: "weekly_oauth_apps", utilization: 55 })],
			{ weeklyHeadroom: 5, minHeadroom: 5, bindingUtilization: 95 },
		],
		[
			"a verifiably absent 5h window keeps its headroom",
			{ fiveHourPct: 30, weeklyPct: null },
			[
				axis({
					axis: "five_hour",
					state: "absent_verified",
					utilization: null,
				}),
				evidence[1],
			],
			{ sessionHeadroom: 80, minHeadroom: 50, bindingUtilization: 50 },
		],
	];
	for (const [name, ceilings, items, expected] of cases) {
		it(name, () => {
			const adapted = adapt(ceilings, items);
			expect(adapted).toMatchObject(expected);
			// Resets are the windows', not the ceiling's.
			expect(adapted.weeklyResetMs).toBe(signal.weeklyResetMs);
			expect(adapted.bindingWeeklyResetMs).toBe(signal.bindingWeeklyResetMs);
		});
	}

	it("leaves a scoped ceiling to the family gates", () => {
		const adapted = adapt({ fiveHourPct: null, weeklyPct: 40 }, [
			evidence[0],
			axis({ axis: "weekly", utilization: 10 }),
			axis({ axis: "weekly_scoped", family: "fable", utilization: 39 }),
		]);
		expect(adapted.weeklyHeadroom).toBe(30);
	});
});
