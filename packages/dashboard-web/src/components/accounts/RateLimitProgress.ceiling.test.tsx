import { describe, expect, it } from "bun:test";
import type { UsagePrediction } from "@clankermux/types";
import { renderToStaticMarkup } from "react-dom/server";
import {
	RateLimitProgress,
	usageCeilingCaption,
	usageCeilingForWindow,
} from "./RateLimitProgress";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function anthropicUsage(
	fiveHour: number,
	weekly: number,
	now: number,
	extra: Record<string, unknown> = {},
) {
	return {
		five_hour: {
			utilization: fiveHour,
			resets_at: new Date(now + 2 * HOUR).toISOString(),
		},
		seven_day: {
			utilization: weekly,
			resets_at: new Date(now + 4 * DAY).toISOString(),
		},
		...extra,
	};
}

function render(
	props: Partial<Parameters<typeof RateLimitProgress>[0]> & {
		now: number;
		fiveHour: number;
		weekly: number;
	},
) {
	const { now, fiveHour, weekly, ...rest } = props;
	return renderToStaticMarkup(
		<RateLimitProgress
			resetIso={null}
			provider="anthropic"
			showWeekly
			usageAsOfIso={new Date(now).toISOString()}
			usageData={anthropicUsage(fiveHour, weekly, now) as never}
			inlineProjection
			{...rest}
		/>,
	);
}

/** Every `data-usage-ceiling` band in the markup, with its left offset. */
function bands(html: string): Array<{ ceiling: string; left: string }> {
	return [
		...html.matchAll(/data-usage-ceiling="(\d+)"[^>]*style="left:(\d+%)"/g),
	].map((m) => ({ ceiling: m[1], left: m[2] }));
}

describe("RateLimitProgress usage ceilings", () => {
	it("hatches the band above each window's ceiling", () => {
		const now = Date.now();
		const html = render({
			now,
			fiveHour: 10,
			weekly: 20,
			usageCeilings: { fiveHourPct: 50, weeklyPct: 70 },
		});
		expect(bands(html)).toEqual([
			{ ceiling: "50", left: "50%" },
			{ ceiling: "70", left: "70%" },
		]);
		expect(html).toContain("usage-ceiling-hatch");
	});

	it("draws no band on a window without a ceiling", () => {
		const now = Date.now();
		const html = render({
			now,
			fiveHour: 10,
			weekly: 20,
			usageCeilings: { fiveHourPct: null, weeklyPct: 70 },
		});
		expect(bands(html)).toEqual([{ ceiling: "70", left: "70%" }]);
		expect(render({ now, fiveHour: 10, weekly: 20 })).not.toContain(
			"data-usage-ceiling",
		);
	});

	it("captions what is left to the ceiling, and when it is reached", () => {
		const now = Date.now();
		const html = render({
			now,
			fiveHour: 32,
			weekly: 75,
			usageCeilings: { fiveHourPct: 50, weeklyPct: 70 },
		});
		expect(html).toContain("18% left to ceiling");
		expect(html).toContain("At ceiling");
	});

	it("projects to the ceiling rather than to 100%", () => {
		// Three of five hours in at 30%: 10 %/h runs out after the reset, and
		// reaches a 40% ceiling an hour from now, one hour before it.
		const now = Date.now();
		const uncapped = render({ now, fiveHour: 30, weekly: 1 });
		expect(uncapped).toContain("On track to reset before running out");
		const html = render({
			now,
			fiveHour: 30,
			weekly: 1,
			usageCeilings: { fiveHourPct: 40, weeklyPct: null },
		});
		expect(html).toMatch(/Reaches ceiling (59m|1h 0m) before reset/);
		expect(html).not.toContain("Runs out");
	});

	it("states a reached ceiling as a fact, not a run-out", () => {
		const now = Date.now();
		const html = render({
			now,
			fiveHour: 45,
			weekly: 1,
			usageCeilings: { fiveHourPct: 40, weeklyPct: null },
		});
		expect(html).toContain("At ceiling, resets in");
		expect(html).not.toContain("Quota exhausted");
	});

	it("reads the server's ceiling-targeted regression in ceiling terms", () => {
		const now = Date.now();
		const resetMs = now + 2 * HOUR;
		const prediction: UsagePrediction = {
			state: "rising",
			slopePerHour: 10,
			etaExhaustMs: now + HOUR,
			predictedAtReset: 50,
			resetsAtMs: resetMs,
			willExhaustBeforeReset: true,
			lowConfidence: false,
			targetPct: 40,
		};
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				provider="anthropic"
				showWeekly
				usageData={
					{
						five_hour: {
							utilization: 30,
							resets_at: new Date(resetMs).toISOString(),
						},
						seven_day: { utilization: 1, resets_at: null },
					} as never
				}
				prediction={{ fiveHour: prediction }}
				usageCeilings={{ fiveHourPct: 40, weeklyPct: null }}
				inlineProjection
			/>,
		);
		expect(html).toContain("Reaches ceiling 1h 0m before reset");
	});

	it("moves a regression projected to 100% onto the ceiling", () => {
		const now = Date.now();
		const resetMs = now + 2 * HOUR;
		// 30% at 10 %/h reaches 100 in seven hours and 40 in one.
		const prediction: UsagePrediction = {
			state: "rising",
			slopePerHour: 10,
			etaExhaustMs: now + 7 * HOUR,
			predictedAtReset: 50,
			resetsAtMs: resetMs,
			willExhaustBeforeReset: false,
			lowConfidence: false,
		};
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				provider="anthropic"
				showWeekly
				usageData={
					{
						five_hour: {
							utilization: 30,
							resets_at: new Date(resetMs).toISOString(),
						},
						seven_day: { utilization: 1, resets_at: null },
					} as never
				}
				prediction={{ fiveHour: prediction }}
				usageCeilings={{ fiveHourPct: 40, weeklyPct: null }}
				inlineProjection
			/>,
		);
		expect(html).toContain("Reaches ceiling 1h 0m before reset");
	});

	it("puts the pace tick on the line to the ceiling", () => {
		const now = Date.now();
		// Three of five hours in: 60% of the way to 100, 30% to a 50% ceiling.
		const tickLeft = (html: string) =>
			[...html.matchAll(/style="left:([\d.]+)%;top:-3px/g)].map((m) =>
				Math.round(Number(m[1])),
			)[0];
		expect(tickLeft(render({ now, fiveHour: 10, weekly: 1 }))).toBe(60);
		expect(
			tickLeft(
				render({
					now,
					fiveHour: 10,
					weekly: 1,
					usageCeilings: { fiveHourPct: 50, weeklyPct: null },
				}),
			),
		).toBe(30);
	});

	it("hatches the stale snapshot's bars too", () => {
		const now = Date.now();
		const html = renderToStaticMarkup(
			<RateLimitProgress
				resetIso={null}
				usageData={null}
				staleUsage={{
					fiveHour: {
						utilization: 42,
						resetIso: new Date(now + HOUR).toISOString(),
					},
					sevenDay: {
						utilization: 30,
						resetIso: new Date(now + 3 * DAY).toISOString(),
					},
					asOfIso: new Date(now - 60_000).toISOString(),
				}}
				provider="anthropic"
				showWeekly
				usageCeilings={{ fiveHourPct: 60, weeklyPct: 80 }}
			/>,
		);
		expect(bands(html)).toEqual([
			{ ceiling: "60", left: "60%" },
			{ ceiling: "80", left: "80%" },
		]);
	});
});

describe("usageCeilingForWindow", () => {
	const ceilings = { fiveHourPct: 40, weeklyPct: 70 };
	it("maps 5-hour windows to the 5h ceiling and weekly ones to the weekly", () => {
		expect(usageCeilingForWindow(ceilings, "five_hour")).toBe(40);
		expect(usageCeilingForWindow(ceilings, "tokens_limit")).toBe(40);
		expect(usageCeilingForWindow(ceilings, "seven_day")).toBe(70);
		expect(usageCeilingForWindow(ceilings, "tokens_limit_weekly")).toBe(70);
		expect(usageCeilingForWindow(ceilings, "weekly")).toBe(70);
		expect(usageCeilingForWindow(ceilings, "seven_day_scoped")).toBe(70);
	});

	it("leaves windows no ceiling covers alone", () => {
		expect(usageCeilingForWindow(ceilings, "monthly")).toBeNull();
		expect(usageCeilingForWindow(ceilings, "time_limit")).toBeNull();
		expect(usageCeilingForWindow(null, "five_hour")).toBeNull();
	});
});

describe("usageCeilingCaption", () => {
	it("rounds what is left up, so only a reached ceiling reads as reached", () => {
		expect(usageCeilingCaption(49.6, 50)).toBe("1% left to ceiling");
		expect(usageCeilingCaption(50, 50)).toBe("At ceiling");
		expect(usageCeilingCaption(12, 50)).toBe("38% left to ceiling");
	});
});
