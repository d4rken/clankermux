/**
 * `PollingPolicy.prefersActiveCadence`: a per-account hook that holds a
 * demand-aware poller on the active cadence (usage ceilings use it for a
 * poll-only window near its ceiling), and `pollCadenceMs`, the cadence the
 * poller is on. The global fetch is stubbed; nothing leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mockFetch } from "@clankermux/test-support";
import { readUsageCeilingEvidence } from "../usage-ceiling-evidence";
import {
	computeDemandAwareInterval,
	computePollDelay,
	IDLE_REFRESH_LEAD_MS,
	type PollingPolicy,
	USAGE_CACHE_TTL_MS,
	usageCache,
} from "../usage-fetcher";
import { openUsageReadGapForEachTest } from "./open-usage-read-gap";

openUsageReadGapForEachTest();

const ACTIVE = 90_000;
const NOW = 1_800_000_000_000;
const IDLE_CAP = USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS;

describe("holdActive in the pure cadence decision", () => {
	it("outranks a cold account and fresh headers", () => {
		expect(
			computeDemandAwareInterval(
				{ demandAware: true },
				null,
				ACTIVE,
				NOW,
				true,
				true,
			),
		).toEqual({ intervalMs: ACTIVE, isIdle: false });
	});

	it("leaves failure backoff and retry-after in charge", () => {
		const base = {
			demandAware: true,
			activeIntervalMs: ACTIVE,
			lastActivityMs: null,
			holdActive: true,
			now: NOW,
			jitterFraction: 0,
		};
		expect(
			computePollDelay({ ...base, failures: 2, retryAfterMs: null }),
		).toEqual({
			delayMs: ACTIVE * 4,
			isIdle: false,
		});
		expect(computePollDelay({ ...base, failures: 0, retryAfterMs: 7 })).toEqual(
			{
				delayMs: 7,
				isIdle: false,
			},
		);
		expect(
			computePollDelay({ ...base, failures: 0, retryAfterMs: null }),
		).toEqual({
			delayMs: ACTIVE,
			isIdle: false,
		});
	});

	it("without it a cold account stays idle", () => {
		expect(
			computePollDelay({
				demandAware: true,
				activeIntervalMs: ACTIVE,
				lastActivityMs: null,
				failures: 0,
				retryAfterMs: null,
				now: NOW,
				jitterFraction: 0,
			}),
		).toEqual({ delayMs: IDLE_CAP, isIdle: true });
	});
});

describe("prefersActiveCadence on a live poller", () => {
	const ids: string[] = [];
	let fetchCalls = 0;
	let fetchSpy: ReturnType<typeof spyOn>;
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

	beforeEach(() => {
		fetchCalls = 0;
		fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async (input) => {
				fetchCalls++;
				if (
					String(input instanceof Request ? input.url : input).includes("z.ai")
				)
					return Response.json({ success: true, data: { limits: [] } });
				return new Response(
					JSON.stringify({
						five_hour: { utilization: 10, resets_at: null },
						seven_day: { utilization: 20, resets_at: null },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}),
		);
	});
	afterEach(() => {
		for (const id of ids.splice(0)) usageCache.stopPolling(id);
		fetchSpy.mockRestore();
	});

	const schedule = (id: string) =>
		(
			usageCache as unknown as {
				pollSchedule: Map<string, { isIdle: boolean; wakeAt: number }>;
			}
		).pollSchedule.get(id);

	function start(
		label: string,
		policy: Partial<PollingPolicy>,
		provider = "anthropic",
		activeMs = 40,
	): string {
		const id = `active-hook-${label}-${Date.now()}-${ids.length}`;
		ids.push(id);
		usageCache.startPolling(
			id,
			async () => "fake-token",
			provider,
			activeMs,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			provider === "anthropic"
				? { demandAware: true, idleIntervalMs: 100_000, ...policy }
				: policy,
		);
		return id;
	}

	it("holds a cold account on the active cadence while the hook says so", async () => {
		const asked: string[] = [];
		const id = start("hold", {
			prefersActiveCadence: (accountId) => {
				asked.push(accountId);
				return true;
			},
		});
		await wait(200);
		expect(fetchCalls).toBeGreaterThan(2);
		expect(asked.every((a) => a === id)).toBe(true);
		expect(usageCache.pollCadenceMs(id)).toBe(40);
		expect(schedule(id)?.isIdle).toBe(false);
	});

	it("is asked again before every arm, so the account returns to idle", async () => {
		let hold = true;
		const id = start("release", { prefersActiveCadence: async () => hold });
		await wait(100);
		const whileHeld = fetchCalls;
		expect(whileHeld).toBeGreaterThan(1);
		hold = false;
		await wait(100);
		const afterRelease = fetchCalls;
		await wait(150);
		expect(fetchCalls).toBe(afterRelease);
		expect(schedule(id)?.isIdle).toBe(true);
		expect(usageCache.pollCadenceMs(id)).toBe(Math.min(100_000, IDLE_CAP));
	});

	it("a hook that throws or rejects holds nothing", async () => {
		const thrown = start("throws", {
			prefersActiveCadence: () => {
				throw new Error("db down");
			},
		});
		const rejected = start("rejects", {
			prefersActiveCadence: () => Promise.reject(new Error("db down")),
		});
		await wait(150);
		expect(fetchCalls).toBe(2);
		expect(schedule(thrown)?.isIdle).toBe(true);
		expect(schedule(rejected)?.isIdle).toBe(true);
	});

	describe("reconsiderPollCadence", () => {
		it("moves a sleeping idle account onto the active cadence when the hook now says so", async () => {
			let hold = false;
			const id = start("reconsider", { prefersActiveCadence: () => hold });
			await wait(60);
			expect(fetchCalls).toBe(1);
			expect(schedule(id)?.isIdle).toBe(true);

			hold = true;
			await usageCache.reconsiderPollCadence(id);
			expect(schedule(id)?.isIdle).toBe(false);
			await wait(150);
			expect(fetchCalls).toBeGreaterThan(1);
		});

		it("leaves the idle timer alone when the hook still says idle", async () => {
			const id = start("still-idle", { prefersActiveCadence: () => false });
			await wait(60);
			const before = schedule(id);
			await usageCache.reconsiderPollCadence(id);
			expect(schedule(id)).toBe(before);
		});

		it("does nothing without a hook or a poller", async () => {
			const id = start("no-hook", {});
			await wait(60);
			const before = schedule(id);
			await usageCache.reconsiderPollCadence(id);
			expect(schedule(id)).toBe(before);
			await usageCache.reconsiderPollCadence("never-polled");
		});
	});

	describe("pollCadenceMs", () => {
		it("a fixed-cadence poller reports its configured cadence", async () => {
			const id = start("fixed", {}, "zai", 50);
			await wait(30);
			expect(usageCache.pollCadenceMs(id)).toBe(50);
		});

		it("a cold demand-aware account reports the clamped idle cadence", async () => {
			const id = start("idle", { idleIntervalMs: 30 * 60_000 });
			await wait(30);
			expect(usageCache.pollCadenceMs(id)).toBe(IDLE_CAP);
		});

		it("is null once polling stops", async () => {
			const id = start("stopped", {});
			await wait(30);
			expect(usageCache.pollCadenceMs(id)).not.toBeNull();
			usageCache.stopPolling(id);
			expect(usageCache.pollCadenceMs(id)).toBeNull();
		});
	});

	describe("observationCadenceMs", () => {
		const observedAt = (id: string) => usageCache.peekWithAge(id)?.observedAtMs;

		it("keeps the idle cadence a reading was armed on when traffic re-arms to active", async () => {
			const id = start("wake", {});
			await wait(30);
			expect(usageCache.observationCadenceMs(id)).toBe(100_000);
			const first = observedAt(id);
			usageCache.noteActivity(id);
			expect(usageCache.pollCadenceMs(id)).toBe(40);
			expect(observedAt(id)).toBe(first);
			expect(usageCache.observationCadenceMs(id)).toBe(100_000);
			await wait(120);
			expect(observedAt(id)).not.toBe(first);
			expect(usageCache.observationCadenceMs(id)).toBe(40);
		});

		const weeklyBound = (id: string) =>
			readUsageCeilingEvidence(
				usageCache,
				id,
				"anthropic",
				Date.now(),
				5 * 60_000,
			).find((e) => e.axis === "weekly")?.freshForMs;
		const IDLE_HOUR = 60 * 60_000;
		// Twice the per-account read gap, which floors the 40 ms test cadence.
		const ACTIVE_BOUND = 2 * 150_000;

		it("a scheduled read takes the cadence its own re-arm sets", async () => {
			let hold = true;
			const id = start("own-arm", {
				idleIntervalMs: IDLE_HOUR,
				prefersActiveCadence: () => hold,
			});
			await wait(30);
			expect(usageCache.observationCadenceMs(id)).toBe(40);
			hold = false;
			await wait(120);
			expect(schedule(id)?.isIdle).toBe(true);
			expect(usageCache.observationCadenceMs(id)).toBe(IDLE_CAP);
			expect(weeklyBound(id)).toBe(2 * IDLE_CAP);
		});

		it("an on-demand read keeps the idle cadence it was taken under when traffic re-arms to active", async () => {
			const id = start("on-demand-idle", { idleIntervalMs: IDLE_HOUR });
			await wait(30);
			expect(usageCache.pollCadenceMs(id)).toBe(IDLE_CAP);
			const scheduled = observedAt(id);
			await wait(5);
			expect(await usageCache.refreshNow(id)).toBe(true);
			const onDemand = observedAt(id);
			expect(onDemand).not.toBe(scheduled);
			usageCache.noteActivity(id);
			expect(usageCache.pollCadenceMs(id)).toBe(40);
			expect(observedAt(id)).toBe(onDemand);
			expect(usageCache.observationCadenceMs(id)).toBe(IDLE_CAP);
			expect(weeklyBound(id)).toBe(2 * IDLE_CAP);
		});

		it("an on-demand read keeps the active cadence it was taken under when its poll re-arms idle", async () => {
			let hold = true;
			const id = start("on-demand-active", {
				idleIntervalMs: IDLE_HOUR,
				prefersActiveCadence: () => hold,
			});
			await wait(30);
			expect(usageCache.pollCadenceMs(id)).toBe(40);
			// The next scheduled read hangs until released.
			let release: () => void = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			let gated = false;
			fetchSpy.mockImplementation(
				mockFetch(async () => {
					fetchCalls++;
					if (!gated) {
						gated = true;
						await gate;
					}
					return Response.json({
						five_hour: { utilization: 10, resets_at: null },
						seven_day: { utilization: 20, resets_at: null },
					});
				}),
			);
			await wait(60);
			expect(gated).toBe(true);
			hold = false;
			// Fenced past the hanging read, so it fetches on its own.
			expect(await usageCache.fenceAndRefetch(id)).toBe(true);
			const onDemand = observedAt(id);
			expect(usageCache.observationCadenceMs(id)).toBe(40);
			release();
			await wait(30);
			expect(schedule(id)?.isIdle).toBe(true);
			expect(usageCache.pollCadenceMs(id)).toBe(IDLE_CAP);
			expect(observedAt(id)).toBe(onDemand);
			expect(usageCache.observationCadenceMs(id)).toBe(40);
			expect(weeklyBound(id)).toBe(ACTIVE_BOUND);
		});

		it("an on-demand fetch a scheduled read joins is that read's", async () => {
			let hold = true;
			const id = start("joined", {
				idleIntervalMs: IDLE_HOUR,
				prefersActiveCadence: () => hold,
			});
			await wait(30);
			let release: () => void = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			fetchSpy.mockImplementation(
				mockFetch(async () => {
					fetchCalls++;
					await gate;
					return Response.json({
						five_hour: { utilization: 10, resets_at: null },
						seven_day: { utilization: 20, resets_at: null },
					});
				}),
			);
			const before = fetchCalls;
			const refreshed = usageCache.refreshNow(id);
			// The next 40 ms tick joins the hanging on-demand fetch.
			await wait(80);
			expect(schedule(id)).toBeUndefined();
			hold = false;
			release();
			expect(await refreshed).toBe(true);
			await wait(20);
			expect(fetchCalls).toBe(before + 1);
			expect(schedule(id)?.isIdle).toBe(true);
			expect(usageCache.observationCadenceMs(id)).toBe(IDLE_CAP);
		});

		it("a failed poll leaves the earlier reading's cadence as it was", async () => {
			const id = start("fails", { prefersActiveCadence: () => true });
			await wait(30);
			expect(usageCache.observationCadenceMs(id)).toBe(40);
			const first = observedAt(id);
			fetchSpy.mockImplementation(
				mockFetch(async () => {
					fetchCalls++;
					return new Response("down", { status: 500 });
				}),
			);
			const before = fetchCalls;
			await wait(150);
			expect(fetchCalls).toBeGreaterThan(before);
			expect(observedAt(id)).toBe(first);
			expect(usageCache.observationCadenceMs(id)).toBe(40);
		});
	});
});
