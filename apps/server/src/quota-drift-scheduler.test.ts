/**
 * Quota-drift scheduler.
 *
 * The pass itself is covered by the http-api compute tests; what is asserted
 * here is the scheduling contract:
 *
 *  - the recurring interval is registered at t=0, NOT inside the first-run
 *    deferral. Deferring registration has already turned a refresh into a
 *    permanent no-op in this repo once;
 *  - the first pass is deferred rather than immediate, so it does not land in
 *    the middle of the startup burst;
 *  - the recurring ticks sit a quarter hour off the retention grid, measured
 *    from the retention registration rather than from start();
 *  - a failed pass leaves the previously stored row alone. The payload is
 *    derived data and a stale analysis beats a blank panel;
 *  - `stop()` cancels both the deferral and the interval.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { intervalManager } from "@clankermux/core";
import type { QuotaDriftResponse } from "@clankermux/types";
import {
	QUOTA_DRIFT_FIRST_RUN_DELAY_MS,
	QUOTA_DRIFT_INTERVAL_MS,
	QUOTA_DRIFT_PHASE_OFFSET_MS,
	QuotaDriftScheduler,
	quotaDriftFirstTickDelayMs,
} from "./quota-drift-scheduler";
import { RETENTION_MAINTENANCE_INTERVAL_MINUTES } from "./retention-maintenance";

const MINUTE = 60_000;

const INTERVAL_ID = "quota-drift-scheduler";

const EMPTY_PAYLOAD = {
	status: "ready" as const,
	computedAt: 1_700_000_000_000,
	computeMs: 12,
	cohorts: [],
} satisfies QuotaDriftResponse;

let scheduler: QuotaDriftScheduler | null = null;

afterEach(() => {
	scheduler?.stop();
	scheduler = null;
	intervalManager.unregister(INTERVAL_ID);
});

describe("QuotaDriftScheduler", () => {
	it("registers the recurring pass immediately and defers the first run", async () => {
		const stored: Array<{ computedAt: number; payload: string }> = [];
		let passes = 0;
		scheduler = new QuotaDriftScheduler({
			getDbPath: () => "/tmp/does-not-matter.db",
			storeResult: async (row) => {
				stored.push(row);
			},
			runPass: async () => {
				passes++;
				return { payload: EMPTY_PAYLOAD, workerMs: 5 };
			},
			// Long enough that the assertion below runs before it fires.
			firstRunDelayMs: 60_000,
		});
		scheduler.start();

		expect(intervalManager.has(INTERVAL_ID)).toBe(true);
		// Deferred, so nothing has run yet.
		expect(passes).toBe(0);
		expect(stored).toHaveLength(0);

		const info = intervalManager
			.getIntervalInfo()
			.find((i) => i.id === INTERVAL_ID);
		expect(info?.intervalMs).toBe(QUOTA_DRIFT_INTERVAL_MS);
	});

	it("stores the payload keyed on the pass's own computedAt", async () => {
		const stored: Array<{ computedAt: number; payload: string }> = [];
		scheduler = new QuotaDriftScheduler({
			getDbPath: () => "/tmp/does-not-matter.db",
			storeResult: async (row) => {
				stored.push(row);
			},
			runPass: async () => ({ payload: EMPTY_PAYLOAD, workerMs: 5 }),
			firstRunDelayMs: 60_000,
		});
		scheduler.start();
		await scheduler.tick();

		expect(stored).toHaveLength(1);
		expect(stored[0].computedAt).toBe(EMPTY_PAYLOAD.computedAt);
		expect(JSON.parse(stored[0].payload)).toEqual(EMPTY_PAYLOAD);
	});

	it("leaves the previous row in place when a pass fails", async () => {
		let writes = 0;
		scheduler = new QuotaDriftScheduler({
			getDbPath: () => "/tmp/does-not-matter.db",
			storeResult: async () => {
				writes++;
			},
			runPass: async () => {
				throw new Error("worker exploded");
			},
			firstRunDelayMs: 60_000,
		});
		scheduler.start();

		// Never throws: a derived analytics cache must not be able to take a
		// scheduled job (or the process) down.
		await scheduler.tick();
		expect(writes).toBe(0);
	});

	it("does not start a second pass while one is still running", async () => {
		let started = 0;
		// Replaced synchronously by the executor below, so the seed is a no-op
		// rather than null: the gate is always released through the resolver.
		let release: () => void = () => {};
		scheduler = new QuotaDriftScheduler({
			getDbPath: () => "/tmp/does-not-matter.db",
			storeResult: async () => {},
			runPass: async () => {
				started++;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { payload: EMPTY_PAYLOAD, workerMs: 5 };
			},
			firstRunDelayMs: 60_000,
		});
		scheduler.start();

		const first = scheduler.tick();
		// The deferred first run and the recurring tick are separate timers, so
		// the guard has to be the scheduler's own, not the interval manager's.
		await scheduler.tick();
		expect(started).toBe(1);

		release();
		await first;
		expect(started).toBe(1);
	});

	it("anchors the first recurring tick to the retention registration", () => {
		const register = spyOn(intervalManager, "register");
		try {
			scheduler = new QuotaDriftScheduler({
				getDbPath: () => "/tmp/does-not-matter.db",
				storeResult: async () => {},
				runPass: async () => ({ payload: EMPTY_PAYLOAD, workerMs: 5 }),
				now: () => 10_000_000,
				phaseAnchorMs: 10_000_000 - 20 * MINUTE,
			});
			scheduler.start();
			const config = register.mock.calls[0][0];
			expect(config.intervalMs).toBe(30 * MINUTE);
			expect(config.firstTickDelayMs).toBe(25 * MINUTE);
		} finally {
			register.mockRestore();
		}
	});

	it("keeps every production tick a quarter hour off the retention grid", () => {
		const register = spyOn(intervalManager, "register");
		try {
			const sinceAnchor = 20 * MINUTE;
			scheduler = new QuotaDriftScheduler({
				getDbPath: () => "/tmp/does-not-matter.db",
				storeResult: async () => {},
				runPass: async () => ({ payload: EMPTY_PAYLOAD, workerMs: 5 }),
				now: () => 10_000_000,
				phaseAnchorMs: 10_000_000 - sinceAnchor,
			});
			scheduler.start();
			const { intervalMs, firstTickDelayMs = intervalMs } =
				register.mock.calls[0][0];
			const HOUR = RETENTION_MAINTENANCE_INTERVAL_MINUTES * MINUTE;
			for (
				let t = sinceAnchor + firstTickDelayMs;
				t < 24 * HOUR;
				t += intervalMs
			) {
				const phase = t % HOUR;
				expect(Math.min(phase, HOUR - phase)).toBeGreaterThanOrEqual(
					15 * MINUTE,
				);
			}
		} finally {
			register.mockRestore();
		}
	});

	it.each([
		[0, 45 * MINUTE],
		[2 * MINUTE, 43 * MINUTE],
		[20 * MINUTE, 25 * MINUTE],
		[43.5 * MINUTE, 31.5 * MINUTE],
		[44 * MINUTE, 31 * MINUTE],
		[187 * MINUTE, 8 * MINUTE],
	])("puts the first recurring tick %dms after the anchor on the grid, after the one-shot", (sinceAnchorMs, expected) => {
		const delay = quotaDriftFirstTickDelayMs({
			sinceAnchorMs,
			intervalMs: QUOTA_DRIFT_INTERVAL_MS,
			phaseOffsetMs: QUOTA_DRIFT_PHASE_OFFSET_MS,
			firstRunDelayMs: QUOTA_DRIFT_FIRST_RUN_DELAY_MS,
		});
		expect(delay).toBe(expected);
		expect(delay).toBeGreaterThan(QUOTA_DRIFT_FIRST_RUN_DELAY_MS);
	});

	it("unregisters the interval on stop", () => {
		scheduler = new QuotaDriftScheduler({
			getDbPath: () => "/tmp/does-not-matter.db",
			storeResult: async () => {},
			runPass: async () => ({ payload: EMPTY_PAYLOAD, workerMs: 5 }),
			firstRunDelayMs: 60_000,
		});
		scheduler.start();
		expect(intervalManager.has(INTERVAL_ID)).toBe(true);

		scheduler.stop();
		expect(intervalManager.has(INTERVAL_ID)).toBe(false);
	});
});
