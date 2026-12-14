/**
 * The usage cache read as ceiling evidence. Pure cases build the view with
 * `buildUsageView`; the cache cases go through the real `usageCache` for the
 * provenance the view alone cannot show (untimed recovery, idle trust, header
 * readings). No fetch is ever made: pollers are registered with a far-off
 * first fetch.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	evaluateUsageCeilings,
	type UsageAxisEvidence,
} from "@clankermux/core";
import type {
	AnthropicLimitEntry,
	GrokSubscriptionUsageData,
	UsageCeilings,
	ZaiUsageData,
} from "@clankermux/types";
import { parseCodexUsageHeaders } from "../providers/codex/usage";
import {
	buildUsageCeilingEvidence,
	hasUsageCeilingEvidencePath,
	prefersActiveUsagePoll,
	readUsageCeilingEvidence,
	usageCeilingCapabilities,
	usageCeilingFreshnessBoundMs,
	usageCeilingPollPrefersActive,
} from "../usage-ceiling-evidence";
import {
	type AnyUsageData,
	type UsageData,
	usageCache,
} from "../usage-fetcher";
import { buildUsageView } from "../usage-header-view";
import { openUsageReadGapForEachTest } from "./open-usage-read-gap";

openUsageReadGapForEachTest();

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const FRESH = 18 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

function viewOf(data: AnyUsageData, observedAtMs: number | null = NOW - MIN) {
	return buildUsageView(
		{ data, writtenAtMs: observedAtMs ?? NOW - MIN, observedAtMs },
		null,
		NOW,
	);
}

function evidence(
	provider: string,
	data: AnyUsageData | null,
	observedAtMs: number | null = NOW - MIN,
): UsageAxisEvidence[] {
	return buildUsageCeilingEvidence({
		provider,
		view: data === null ? null : viewOf(data, observedAtMs),
		now: NOW,
		freshForMs: FRESH,
	});
}

const pick = (items: UsageAxisEvidence[], axis: string, family?: string) =>
	items.find((e) => e.axis === axis && e.family === family);

function scoped(
	displayName: string,
	percent: number | null,
	resetsAt: string | null,
): AnthropicLimitEntry {
	return {
		kind: "weekly_scoped",
		group: "weekly",
		percent,
		resets_at: resetsAt,
		scope: { model: { id: null, display_name: displayName } },
		is_active: true,
	};
}

describe("usageCeilingFreshnessBoundMs", () => {
	it("is twice the cadence in force", () => {
		expect(usageCeilingFreshnessBoundMs("zai", 90_000, 90_000)).toBe(180_000);
		expect(usageCeilingFreshnessBoundMs("codex", 9 * MIN, 90_000)).toBe(
			18 * MIN,
		);
	});

	it("falls back to the active cadence when none is known", () => {
		expect(usageCeilingFreshnessBoundMs("zai", null, 90_000)).toBe(180_000);
	});

	it("never undercuts the Anthropic read gap", () => {
		expect(usageCeilingFreshnessBoundMs("anthropic", 90_000, 90_000)).toBe(
			300_000,
		);
		expect(usageCeilingFreshnessBoundMs("anthropic", 9 * MIN, 90_000)).toBe(
			18 * MIN,
		);
	});
});

describe("Anthropic", () => {
	const week = { utilization: 40, resets_at: iso(NOW + 90 * HOUR) };

	it("reads 5h and weekly as observed at the poll's observation time", () => {
		const items = evidence("anthropic", {
			five_hour: { utilization: 30, resets_at: iso(NOW + 2 * HOUR) },
			seven_day: week,
		} as UsageData);
		expect(pick(items, "five_hour")).toEqual({
			axis: "five_hour",
			state: "observed",
			utilization: 30,
			resetAtMs: NOW + 2 * HOUR,
			observedAtMs: NOW - MIN,
			channel: "poll",
			freshForMs: FRESH,
		});
		expect(pick(items, "weekly")?.state).toBe("observed");
	});

	it("the genuine idle 5h window is idle, not unknown", () => {
		const items = evidence("anthropic", {
			five_hour: { utilization: 0, resets_at: null },
			seven_day: week,
		} as UsageData);
		expect(pick(items, "five_hour")?.state).toBe("idle");
	});

	it("an account without a 5h window (Ultra) is absent_verified", () => {
		const items = evidence("anthropic", {
			five_hour: null,
			seven_day: week,
		} as UsageData);
		expect(pick(items, "five_hour")?.state).toBe("absent_verified");
	});

	it("a missing weekly window is unknown", () => {
		const items = evidence("anthropic", {
			five_hour: { utilization: 1, resets_at: iso(NOW + HOUR) },
		} as unknown as UsageData);
		expect(pick(items, "weekly")?.state).toBe("unknown");
	});

	it("reads the OAuth-apps weekly from the poll, and omits it when not reported", () => {
		const withApps = evidence("anthropic", {
			five_hour: null,
			seven_day: week,
			seven_day_oauth_apps: {
				utilization: 66,
				resets_at: iso(NOW + 50 * HOUR),
			},
		} as UsageData);
		expect(pick(withApps, "weekly_oauth_apps")).toMatchObject({
			state: "observed",
			utilization: 66,
			resetAtMs: NOW + 50 * HOUR,
			channel: "poll",
		});
		const without = evidence("anthropic", {
			five_hour: null,
			seven_day: week,
		} as UsageData);
		expect(pick(without, "weekly_oauth_apps")).toBeUndefined();
	});

	describe("scoped weekly families", () => {
		const items = evidence("anthropic", {
			five_hour: null,
			seven_day: week,
			limits: [
				scoped("Opus", 72, iso(NOW + 40 * HOUR)),
				scoped("Sonnet", 0, null),
				scoped("Fable", 30, iso(NOW - HOUR)),
				scoped("Haiku", 12, null),
			],
		} as UsageData);

		it("a usable reading is observed", () => {
			expect(pick(items, "weekly_scoped", "opus")).toMatchObject({
				state: "observed",
				utilization: 72,
				resetAtMs: NOW + 40 * HOUR,
			});
		});

		it("the idle form is idle", () => {
			expect(pick(items, "weekly_scoped", "sonnet")?.state).toBe("idle");
		});

		it("an elapsed reset is present but unusable, so unknown", () => {
			expect(pick(items, "weekly_scoped", "fable")?.state).toBe("unknown");
		});

		it("spent with no reset is present but unusable, so unknown", () => {
			expect(pick(items, "weekly_scoped", "haiku")?.state).toBe("unknown");
		});

		it("a family the provider does not name has no evidence", () => {
			const plain = evidence("anthropic", {
				five_hour: null,
				seven_day: week,
			} as UsageData);
			expect(plain.filter((e) => e.axis === "weekly_scoped")).toEqual([]);
		});

		it("every window of one family is its own evidence, an unreadable one unknown", () => {
			const fable = evidence("anthropic", {
				five_hour: null,
				seven_day: week,
				limits: [
					scoped("Fable", 40, iso(NOW + 20 * HOUR)),
					scoped("Mythos 5", 92, iso(NOW + 60 * HOUR)),
					scoped("Fable", Number.NaN, iso(NOW + 30 * HOUR)),
				],
			} as UsageData).filter((e) => e.family === "fable");
			expect(fable.map((e) => [e.state, e.utilization, e.resetAtMs])).toEqual([
				["observed", 40, NOW + 20 * HOUR],
				["observed", 92, NOW + 60 * HOUR],
				["unknown", null, null],
			]);
			const verdict = evaluateUsageCeilings(
				fable,
				{ fiveHourPct: null, weeklyPct: 90 },
				NOW,
				"fable",
			);
			expect(verdict.requestBlockers.map((b) => b.reason)).toEqual([
				"at_ceiling",
				"usage_unknown",
			]);
			expect(verdict.recoveryAtMs).toBeNull();
		});
	});

	describe("the OAuth-apps weekly", () => {
		const apps = (seven_day_oauth_apps: unknown) =>
			pick(
				evidence("anthropic", {
					five_hour: null,
					seven_day: week,
					seven_day_oauth_apps,
				} as UsageData),
				"weekly_oauth_apps",
			);

		it("JSON null, as every live account reports it, is not reported", () => {
			expect(apps(null)).toBeUndefined();
		});

		it("a reported window without a finite utilization is unknown, whatever its reset", () => {
			for (const window of [
				{ utilization: null, resets_at: null },
				{ utilization: null, resets_at: iso(NOW + 50 * HOUR) },
				{ utilization: null, resets_at: iso(NOW - HOUR) },
				{ utilization: Number.NaN, resets_at: iso(NOW + 50 * HOUR) },
				{ utilization: "12", resets_at: iso(NOW + 50 * HOUR) },
				{},
			]) {
				expect(apps(window)?.state).toBe("unknown");
			}
		});

		it("a reported window blocks a weekly ceiling while it cannot be read", () => {
			const verdict = evaluateUsageCeilings(
				[apps({ utilization: null, resets_at: null }) as UsageAxisEvidence],
				{ fiveHourPct: null, weeklyPct: 90 },
				NOW,
			);
			expect(verdict.blockers).toEqual([
				{
					axis: "weekly_oauth_apps",
					reason: "usage_unknown",
					utilization: null,
					resetAtMs: null,
				},
			]);
		});
	});

	describe("an absence a reading reported", () => {
		const ultra = { five_hour: null, seven_day: week } as UsageData;

		it("carries that reading's observation and ages with it", () => {
			const fresh = pick(evidence("anthropic", ultra), "five_hour");
			expect(fresh).toMatchObject({
				state: "absent_verified",
				observedAtMs: NOW - MIN,
			});
			expect(fresh?.structural).toBeUndefined();
			const fiveHourOnly = { fiveHourPct: 50, weeklyPct: null };
			expect(
				evaluateUsageCeilings(evidence("anthropic", ultra), fiveHourOnly, NOW)
					.eligible,
			).toBe(true);
			expect(
				evaluateUsageCeilings(
					evidence("anthropic", ultra, NOW - 30 * MIN),
					fiveHourOnly,
					NOW,
				).blockers,
			).toEqual([
				{
					axis: "five_hour",
					reason: "usage_unknown",
					utilization: null,
					resetAtMs: null,
				},
			]);
		});
	});
});

describe("Codex", () => {
	it("has no 5h window and a weekly reading with a reset", () => {
		const items = evidence("codex", {
			five_hour: null,
			seven_day: { utilization: 55, resets_at: iso(NOW + 30 * HOUR) },
		} as UsageData);
		expect(pick(items, "five_hour")?.state).toBe("absent_verified");
		expect(pick(items, "weekly")).toMatchObject({
			state: "observed",
			utilization: 55,
		});
	});

	it("the placeholder weekly parseCodexUsageHeaders fills in is unknown, not 0%", () => {
		const parsed = parseCodexUsageHeaders(
			new Headers({
				"x-codex-primary-used-percent": "12",
				"x-codex-primary-window-minutes": "300",
				"x-codex-primary-reset-after-seconds": "3600",
			}),
			{ baseTimeMs: NOW },
		);
		expect(parsed?.seven_day).toEqual({ utilization: 0, resets_at: null });
		const items = evidence("codex", parsed as UsageData);
		expect(pick(items, "weekly")?.state).toBe("unknown");
		expect(pick(items, "five_hour")?.state).toBe("absent_verified");
	});

	it("its missing 5h window is structural and never ages", () => {
		const items = evidence(
			"codex",
			{
				five_hour: null,
				seven_day: { utilization: 55, resets_at: iso(NOW + 30 * HOUR) },
			} as UsageData,
			NOW - 5 * HOUR,
		);
		expect(pick(items, "five_hour")).toMatchObject({
			state: "absent_verified",
			structural: true,
		});
		const verdict = evaluateUsageCeilings(
			items,
			{ fiveHourPct: 50, weeklyPct: null },
			NOW,
		);
		expect(verdict.eligible).toBe(true);
	});
});

describe("Z.ai", () => {
	const window = (percentage: number | null, resetAt: number | null) => ({
		used: 0,
		remaining: 0,
		percentage,
		resetAt,
		type: "tokens",
	});

	it("reads both quota windows", () => {
		const items = evidence("zai", {
			time_limit: null,
			tokens_limit: window(81, NOW + 3 * HOUR),
			tokens_limit_weekly: window(20, NOW + 70 * HOUR),
		} satisfies ZaiUsageData);
		expect(pick(items, "five_hour")).toMatchObject({
			state: "observed",
			utilization: 81,
		});
		expect(pick(items, "weekly")).toMatchObject({
			state: "observed",
			utilization: 20,
		});
	});

	it("a quota the reading lists as null is absent; a missing key is unknown", () => {
		const items = evidence("zai", {
			time_limit: null,
			tokens_limit: window(0, null),
		} as ZaiUsageData);
		expect(pick(items, "five_hour")?.state).toBe("idle");
		expect(pick(items, "weekly")?.state).toBe("unknown");
		const noWeekly = evidence("zai", {
			time_limit: null,
			tokens_limit: window(10, NOW + HOUR),
			tokens_limit_weekly: null,
		} satisfies ZaiUsageData);
		expect(pick(noWeekly, "weekly")?.state).toBe("absent_verified");
	});

	it("an unknown percentage is unknown, not 0%", () => {
		const items = evidence("zai", {
			time_limit: null,
			tokens_limit: window(null, NOW + HOUR),
			tokens_limit_weekly: window(20, NOW + 70 * HOUR),
		} satisfies ZaiUsageData);
		expect(pick(items, "five_hour")?.state).toBe("unknown");
		expect(
			evaluateUsageCeilings(items, { fiveHourPct: 90, weeklyPct: null }, NOW)
				.eligible,
		).toBe(false);
	});

	it("a quota listed as null in a stale reading is unknown, not absent", () => {
		const items = evidence(
			"zai",
			{
				time_limit: null,
				tokens_limit: window(10, NOW + HOUR),
				tokens_limit_weekly: null,
			} satisfies ZaiUsageData,
			NOW - 30 * MIN,
		);
		expect(
			evaluateUsageCeilings(items, { fiveHourPct: null, weeklyPct: 90 }, NOW)
				.blockers,
		).toEqual([
			{
				axis: "weekly",
				reason: "usage_unknown",
				utilization: null,
				resetAtMs: null,
			},
		]);
	});
});

describe("Grok subscription", () => {
	const grok = (
		weeklyUtilization: number | null,
	): GrokSubscriptionUsageData => ({
		kind: "grok-subscription",
		weeklyUtilization,
		weeklyResetAt: NOW + 100 * HOUR,
		weeklyPeriodStartAt: null,
		onDemandCapCents: null,
		onDemandUsedCents: null,
		prepaidBalanceCents: null,
	});

	it("one weekly pool, no 5h window", () => {
		const items = evidence("grok-subscription", grok(44));
		expect(pick(items, "five_hour")?.state).toBe("absent_verified");
		expect(pick(items, "weekly")).toMatchObject({
			state: "observed",
			utilization: 44,
			resetAtMs: NOW + 100 * HOUR,
		});
	});

	it("an unknown percentage is unknown", () => {
		expect(
			pick(evidence("grok-subscription", grok(null)), "weekly")?.state,
		).toBe("unknown");
	});
});

describe("without a reading", () => {
	it("every provider with a usage path reports its windows unknown", () => {
		expect(evidence("anthropic", null).map((e) => [e.axis, e.state])).toEqual([
			["five_hour", "unknown"],
			["weekly", "unknown"],
		]);
		expect(evidence("codex", null).map((e) => [e.axis, e.state])).toEqual([
			["five_hour", "absent_verified"],
			["weekly", "unknown"],
		]);
		expect(evidence("zai", null).map((e) => e.state)).toEqual([
			"unknown",
			"unknown",
		]);
		expect(evidence("grok-subscription", null).map((e) => e.state)).toEqual([
			"absent_verified",
			"unknown",
		]);
	});

	it("a provider with no usage path has no evidence", () => {
		expect(evidence("openrouter", null)).toEqual([]);
		expect(
			evidence("kilo", { remainingUsd: 1 } as unknown as AnyUsageData),
		).toEqual([]);
	});
});

describe("through the usage cache", () => {
	const cleanups: string[] = [];
	let counter = 0;
	function freshId(label: string): string {
		const id = `ceiling-${label}-${Date.now()}-${counter++}`;
		cleanups.push(id);
		return id;
	}
	afterEach(() => {
		for (const id of cleanups.splice(0)) {
			usageCache.stopPolling(id);
			usageCache.delete(id);
			usageCache.notePollCadence(id, null);
		}
	});
	function register(id: string, provider = "anthropic"): void {
		usageCache.startPolling(
			id,
			async () => "token",
			provider,
			90_000,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			provider === "anthropic"
				? { demandAware: true, initialDelayMs: 10 * HOUR }
				: { initialDelayMs: 10 * HOUR },
		);
	}
	const reading = (): UsageData => ({
		five_hour: { utilization: 30, resets_at: iso(Date.now() + 2 * HOUR) },
		seven_day: { utilization: 40, resets_at: iso(Date.now() + 90 * HOUR) },
	});
	const read = (id: string, provider = "anthropic", freshForMs = 5 * MIN) =>
		readUsageCeilingEvidence(usageCache, id, provider, Date.now(), freshForMs);
	const ceilings = { fiveHourPct: 90, weeklyPct: 90 };

	it("an untimed recovered reading is unknown however recently it was cached", () => {
		const id = freshId("untimed");
		usageCache.setUntimed(id, {
			five_hour: null,
			seven_day: { utilization: 0, resets_at: iso(Date.now() + 30 * HOUR) },
		} as UsageData);
		const items = read(id, "codex");
		expect(pick(items, "weekly")?.observedAtMs).toBeNull();
		const verdict = evaluateUsageCeilings(items, ceilings, Date.now());
		expect(verdict.blockers).toEqual([
			{
				axis: "weekly",
				reason: "usage_unknown",
				utilization: null,
				resetAtMs: null,
			},
		]);
	});

	it("idle trust does not make an old poll fresh for a ceiling", () => {
		const id = freshId("trust");
		register(id);
		usageCache.noteActivity(id, Date.now() - 20 * MIN);
		usageCache.setWithAgeForTests(id, reading(), 4 * MIN);
		// Routing trusts the poll as current; the ceiling reads its observation.
		expect(usageCache.peekPollFreshAt(id, Date.now())).toBeGreaterThan(
			Date.now() - 1_000,
		);
		const items = readUsageCeilingEvidence(
			usageCache,
			id,
			"anthropic",
			Date.now(),
			10 * MIN,
		);
		expect(pick(items, "weekly")?.observedAtMs).toBeLessThan(
			Date.now() - 3 * MIN,
		);
		const strict = readUsageCeilingEvidence(
			usageCache,
			id,
			"anthropic",
			Date.now(),
			3 * MIN,
		);
		expect(evaluateUsageCeilings(strict, ceilings, Date.now()).eligible).toBe(
			false,
		);
	});

	const eligible = (id: string, ceiling: UsageCeilings = ceilings) =>
		evaluateUsageCeilings(read(id), ceiling, Date.now()).eligible;

	it("bounds a poll by the cadence recorded with it, the fallback without one", () => {
		const id = freshId("bound");
		register(id);
		usageCache.setWithAgeForTests(id, reading(), 15 * MIN, 9 * MIN);
		expect(read(id).map((e) => [e.state, e.freshForMs])).toEqual([
			["observed", 18 * MIN],
			["observed", 18 * MIN],
		]);
		expect(eligible(id)).toBe(true);
		usageCache.setWithAgeForTests(id, reading(), 19 * MIN, 9 * MIN);
		expect(eligible(id)).toBe(false);
		usageCache.setWithAgeForTests(id, reading(), 6 * MIN, null);
		expect(read(id).map((e) => e.freshForMs)).toEqual([5 * MIN, 5 * MIN]);
		expect(eligible(id)).toBe(false);
	});

	describe("the cadence a reading is bound by", () => {
		it("is the one its poll armed after it, kept when traffic moves the account to active", () => {
			const id = freshId("idle-to-active");
			register(id);
			const poll = Symbol("poll read");
			usageCache.setWithAgeForTests(id, reading(), 8 * MIN, undefined, poll);
			usageCache.notePollCadence(id, 9 * MIN, poll);
			usageCache.notePollCadence(id, 90_000);
			expect(usageCache.pollCadenceMs(id)).toBe(90_000);
			expect(usageCache.observationCadenceMs(id)).toBe(9 * MIN);
			// Under the 90 s cadence alone it would be 3 min past its bound.
			expect(eligible(id)).toBe(true);
		});

		it("does not grow when a later arm goes idle without a new reading", () => {
			const id = freshId("active-to-idle");
			register(id);
			const poll = Symbol("poll read");
			usageCache.setWithAgeForTests(id, reading(), 6 * MIN, undefined, poll);
			usageCache.notePollCadence(id, 90_000, poll);
			usageCache.notePollCadence(id, 9 * MIN);
			expect(usageCache.observationCadenceMs(id)).toBe(90_000);
			expect(eligible(id)).toBe(false);
		});

		it("is the one in force until its own poll's arm settles it", () => {
			const id = freshId("pending");
			register(id);
			usageCache.notePollCadence(id, 90_000);
			const poll = Symbol("poll read");
			usageCache.set(id, reading(), poll);
			expect(usageCache.observationCadenceMs(id)).toBe(90_000);
			usageCache.notePollCadence(id, 9 * MIN, poll);
			expect(usageCache.observationCadenceMs(id)).toBe(9 * MIN);
		});

		it("a reading taken outside a poll keeps the idle cadence it was taken under when an arm goes active", () => {
			const id = freshId("traffic-idle");
			register(id);
			usageCache.notePollCadence(id, 9 * MIN);
			usageCache.setWithAgeForTests(id, reading(), 8 * MIN);
			usageCache.notePollCadence(id, 90_000);
			expect(usageCache.observationCadenceMs(id)).toBe(9 * MIN);
			expect(read(id).map((e) => [e.state, e.freshForMs])).toEqual([
				["observed", 18 * MIN],
				["observed", 18 * MIN],
			]);
			expect(eligible(id)).toBe(true);
		});

		it("a reading taken outside a poll keeps the active cadence it was taken under when an arm goes idle", () => {
			const id = freshId("traffic-active");
			register(id);
			usageCache.notePollCadence(id, 90_000);
			usageCache.setWithAgeForTests(id, reading(), 6 * MIN);
			usageCache.notePollCadence(id, 9 * MIN);
			expect(usageCache.observationCadenceMs(id)).toBe(90_000);
			// Twice the read gap, which floors a 90 s cadence.
			expect(read(id).map((e) => e.freshForMs)).toEqual([5 * MIN, 5 * MIN]);
			expect(eligible(id)).toBe(false);
		});

		it("a later poll's arm does not settle a reading an earlier poll wrote", () => {
			const id = freshId("other-poll");
			register(id);
			usageCache.notePollCadence(id, 90_000);
			usageCache.setWithAgeForTests(
				id,
				reading(),
				6 * MIN,
				undefined,
				Symbol("earlier poll read"),
			);
			const later = Symbol("later poll read");
			usageCache.notePollCadence(id, 9 * MIN, later);
			expect(usageCache.observationCadenceMs(id)).toBe(90_000);
			expect(eligible(id)).toBe(false);
		});

		it("outlives a replaced poller generation", () => {
			const id = freshId("generation");
			register(id);
			usageCache.setWithAgeForTests(id, reading(), 8 * MIN, 9 * MIN);
			register(id);
			expect(usageCache.pollCadenceMs(id)).toBeNull();
			expect(usageCache.observationCadenceMs(id)).toBe(9 * MIN);
			expect(eligible(id)).toBe(true);
		});

		it("is unknown for a reading restored from storage, whatever is armed later", () => {
			const id = freshId("restored");
			register(id);
			usageCache.restoreAnthropicUsageRead(id, {
				lastReadAt: null,
				reading: reading(),
				readingObservedAt: Date.now() - 6 * MIN,
			});
			usageCache.notePollCadence(id, 9 * MIN);
			expect(usageCache.observationCadenceMs(id)).toBeNull();
			expect(eligible(id)).toBe(false);
		});

		it("is the Codex poller's for a Codex reading", () => {
			const id = freshId("codex");
			const poll = Symbol("poll read");
			usageCache.set(
				id,
				{
					five_hour: null,
					seven_day: {
						utilization: 20,
						resets_at: iso(Date.now() + 90 * HOUR),
					},
				} as UsageData,
				poll,
			);
			usageCache.notePollCadence(id, 9 * MIN, poll);
			expect(pick(read(id, "codex"), "weekly")?.freshForMs).toBe(18 * MIN);
		});
	});

	it("fresh headers over a poll past its bound still count; the poll's own windows do not", () => {
		const id = freshId("expired-base");
		register(id);
		const fiveReset = Math.floor((Date.now() + 2 * HOUR) / 1000) * 1000;
		const weekReset = Math.floor((Date.now() + 90 * HOUR) / 1000) * 1000;
		usageCache.setWithAgeForTests(
			id,
			{
				five_hour: { utilization: 30, resets_at: iso(fiveReset) },
				seven_day: { utilization: 40, resets_at: iso(weekReset) },
				seven_day_oauth_apps: {
					utilization: 10,
					resets_at: iso(Date.now() + 50 * HOUR),
				},
			} as UsageData,
			25 * MIN,
			9 * MIN,
		);
		const arrived = Date.now() - 10_000;
		usageCache.recordUsageHeaders(
			id,
			usageCache.usageHeaderEpoch(id),
			[
				{
					claim: "5h",
					status: "allowed",
					utilization: 0.5,
					resetMs: fiveReset,
					surpassedThreshold: null,
				},
				{
					claim: "7d",
					status: "allowed",
					utilization: 0.45,
					resetMs: weekReset,
					surpassedThreshold: null,
				},
			],
			arrived,
		);
		const items = read(id);
		for (const axis of ["five_hour", "weekly"])
			expect(pick(items, axis)).toMatchObject({
				state: "observed",
				channel: "header",
				observedAtMs: arrived,
			});
		expect(eligible(id, { fiveHourPct: 90, weeklyPct: null })).toBe(true);
		expect(
			evaluateUsageCeilings(
				items,
				{ fiveHourPct: null, weeklyPct: 90 },
				Date.now(),
			).blockers,
		).toEqual([
			{
				axis: "weekly_oauth_apps",
				reason: "usage_unknown",
				utilization: null,
				resetAtMs: null,
			},
		]);
	});

	it("a scoped window near its ceiling asks for the active cadence, whatever the reading's age", () => {
		const id = freshId("prefers");
		register(id);
		usageCache.setWithAgeForTests(
			id,
			{
				five_hour: null,
				seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
				limits: [scoped("Opus", 87, iso(Date.now() + 40 * HOUR))],
			} as UsageData,
			25 * MIN,
		);
		const prefers = (weeklyPct: number | null) =>
			usageCeilingPollPrefersActive(
				usageCache,
				id,
				"anthropic",
				{ fiveHourPct: null, weeklyPct },
				Date.now(),
			);
		expect(prefers(90)).toBe(true);
		expect(prefers(95)).toBe(false);
		expect(prefers(null)).toBe(false);
	});

	it("a header reading newer than the poll is header evidence at its arrival time", () => {
		const id = freshId("header");
		register(id);
		usageCache.setWithAgeForTests(id, reading(), 4 * MIN);
		const arrived = Date.now() - 10_000;
		const fiveReset = Math.floor((Date.now() + 2 * HOUR) / 1000) * 1000;
		usageCache.recordUsageHeaders(
			id,
			usageCache.usageHeaderEpoch(id),
			[
				{
					claim: "5h",
					status: "allowed",
					utilization: 0.92,
					resetMs: fiveReset,
					surpassedThreshold: null,
				},
			],
			arrived,
		);
		const five = pick(read(id), "five_hour");
		expect(five).toMatchObject({
			state: "observed",
			utilization: 92,
			channel: "header",
			observedAtMs: arrived,
		});
		// The poll names the same window, so the merged axis keeps the poll's
		// sub-second reset.
		const [blocker] = evaluateUsageCeilings(
			read(id),
			ceilings,
			Date.now(),
		).blockers;
		expect(blocker).toMatchObject({
			axis: "five_hour",
			reason: "at_ceiling",
			utilization: 92,
		});
		expect(Math.abs((blocker?.resetAtMs ?? 0) - fiveReset)).toBeLessThan(2_000);
	});
});

describe("capabilities", () => {
	const anthropicOAuth = { provider: "anthropic", refresh_token: "r" };

	it("a provider or account with no usage path can set nothing", () => {
		for (const account of [
			{ provider: "anthropic", api_key: "k" },
			{ provider: "openrouter", api_key: "k" },
			{ provider: "kilo", api_key: "k" },
			{ provider: "zai", api_key: null },
			{
				provider: "codex",
				refresh_token: "r",
				custom_endpoint: "https://example.test/v1",
			},
		]) {
			expect(hasUsageCeilingEvidencePath(account)).toBe(false);
			expect(usageCeilingCapabilities(account, [])).toEqual({
				fiveHour: false,
				weekly: false,
				usageTracked: false,
			});
		}
	});

	it("a Codex account on the ChatGPT backend can set the weekly ceiling only", () => {
		const codex = {
			provider: "codex",
			refresh_token: "r",
			custom_endpoint: null,
		};
		expect(usageCeilingCapabilities(codex, evidence("codex", null))).toEqual({
			fiveHour: false,
			weekly: true,
			usageTracked: true,
		});
	});

	it("an Ultra account cannot set a 5h ceiling; an ordinary one can", () => {
		const ultra = evidence("anthropic", {
			five_hour: null,
			seven_day: { utilization: 1, resets_at: iso(NOW + HOUR) },
		} as UsageData);
		expect(usageCeilingCapabilities(anthropicOAuth, ultra)).toEqual({
			fiveHour: false,
			weekly: true,
			usageTracked: true,
		});
		expect(
			usageCeilingCapabilities(anthropicOAuth, evidence("anthropic", null)),
		).toEqual({
			fiveHour: true,
			weekly: true,
			usageTracked: true,
		});
	});

	it("Grok can set the weekly ceiling only", () => {
		expect(
			usageCeilingCapabilities(
				{ provider: "grok-subscription", access_token: "a" },
				evidence("grok-subscription", null),
			),
		).toEqual({ fiveHour: false, weekly: true, usageTracked: true });
	});
});

describe("prefersActiveUsagePoll", () => {
	const near = { fiveHourPct: null, weeklyPct: 70 };

	it("an Anthropic scoped or OAuth-apps window near its ceiling", () => {
		const scopedNear = evidence("anthropic", {
			five_hour: null,
			seven_day: { utilization: 10, resets_at: iso(NOW + 90 * HOUR) },
			limits: [scoped("Opus", 66, iso(NOW + 40 * HOUR))],
		} as UsageData);
		expect(prefersActiveUsagePoll("anthropic", scopedNear, near)).toBe(true);
		expect(
			prefersActiveUsagePoll("anthropic", scopedNear, {
				fiveHourPct: null,
				weeklyPct: 80,
			}),
		).toBe(false);
	});

	it("not for Anthropic's header-fed windows", () => {
		const weeklyNear = evidence("anthropic", {
			five_hour: null,
			seven_day: { utilization: 69, resets_at: iso(NOW + 90 * HOUR) },
		} as UsageData);
		expect(prefersActiveUsagePoll("anthropic", weeklyNear, near)).toBe(false);
	});

	it("not for Codex", () => {
		const codex = evidence("codex", {
			five_hour: null,
			seven_day: { utilization: 69, resets_at: iso(NOW + 30 * HOUR) },
		} as UsageData);
		expect(prefersActiveUsagePoll("codex", codex, near)).toBe(false);
	});
});
