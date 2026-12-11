import { describe, expect, it, spyOn } from "bun:test";
import { IntervalManager, registerCleanup } from "./interval-manager";

/**
 * Regression coverage for the RateLimitProgress countdown-freeze bug.
 *
 * Every account card mounts its own <RateLimitProgress>, and each one registers
 * a 30s "tick" interval to advance its local clock. They used to share a single
 * hard-coded id ("rate-limit-progress-update"). Because the manager replaces any
 * interval whose id already exists, each newly-mounted card silently cancelled
 * the previous card's ticker — so only the last card's countdown stayed live and
 * every other card's "… until refresh" text froze until a full page reload.
 *
 * The fix gives each instance a unique id (React useId()). These tests lock in
 * the manager invariant the fix relies on: identical ids collapse to one live
 * interval, distinct ids each keep their own.
 */
describe("IntervalManager id collision", () => {
	it("replaces a colliding id, leaving only one live interval (the old bug)", () => {
		const manager = new IntervalManager();
		try {
			const firstFired: string[] = [];
			const secondFired: string[] = [];

			// Two "cards" register under the SAME id, as the buggy component did.
			manager.register({
				id: "rate-limit-progress-update",
				callback: () => {
					firstFired.push("first");
				},
				intervalMs: 30_000,
			});
			manager.register({
				id: "rate-limit-progress-update",
				callback: () => {
					secondFired.push("second");
				},
				intervalMs: 30_000,
			});

			// Only one interval survives — the second registration evicted the first.
			expect(manager.getActiveCount()).toBe(1);
			expect(manager.has("rate-limit-progress-update")).toBe(true);
			const info = manager.getIntervalInfo();
			expect(info).toHaveLength(1);
		} finally {
			manager.shutdown();
		}
	});

	it("keeps every distinct id alive (the fix: per-instance ids)", () => {
		const manager = new IntervalManager();
		try {
			const ids = [
				"rate-limit-progress-update-:r1:",
				"rate-limit-progress-update-:r2:",
				"rate-limit-progress-update-:r3:",
			];
			for (const id of ids) {
				manager.register({ id, callback: () => {}, intervalMs: 30_000 });
			}

			expect(manager.getActiveCount()).toBe(ids.length);
			for (const id of ids) {
				expect(manager.has(id)).toBe(true);
			}
		} finally {
			manager.shutdown();
		}
	});

	it("isolates per-instance lifecycle: unmounting one card leaves siblings live", () => {
		const manager = new IntervalManager();
		try {
			// Mirror three cards each registering their own ticker and holding the
			// returned cleanup fn (what React runs on unmount).
			const ids = ["card-a", "card-b", "card-c"];
			const cleanups = new Map(
				ids.map((id) => [
					id,
					manager.register({ id, callback: () => {}, intervalMs: 30_000 }),
				]),
			);
			expect(manager.getActiveCount()).toBe(3);

			// One card unmounts. With per-instance ids, only its ticker is removed;
			// the shared singleton must not retain it, and siblings keep ticking.
			cleanups.get("card-b")?.();

			expect(manager.getActiveCount()).toBe(2);
			expect(manager.has("card-b")).toBe(false);
			expect(manager.has("card-a")).toBe(true);
			expect(manager.has("card-c")).toBe(true);
		} finally {
			manager.shutdown();
		}
	});

	it("ticks every distinct id independently over time", async () => {
		const manager = new IntervalManager();
		try {
			const fired = new Map<string, number>();
			const ids = ["card-a", "card-b", "card-c"];
			for (const id of ids) {
				fired.set(id, 0);
				manager.register({
					id,
					// immediate:false so we only count real ticks, not the initial run.
					callback: () => {
						fired.set(id, (fired.get(id) ?? 0) + 1);
					},
					intervalMs: 20,
				});
			}

			// Poll rather than sleeping a single fixed span, so a slow/stalled event
			// loop just waits longer instead of failing spuriously.
			const deadline = Bun.nanoseconds() + 2_000_000_000; // 2s budget
			const allTicked = () => ids.every((id) => (fired.get(id) ?? 0) >= 1);
			while (!allTicked() && Bun.nanoseconds() < deadline) {
				await Bun.sleep(20);
			}

			for (const id of ids) {
				expect(fired.get(id)).toBeGreaterThanOrEqual(1);
			}
		} finally {
			manager.shutdown();
		}
	});
});

describe("registerCleanup maxConcurrent", () => {
	it("skips ticks while a previous run is still in flight", async () => {
		let starts = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const unregister = registerCleanup({
			id: "test-cleanup-max-concurrent",
			callback: async () => {
				starts++;
				await gate;
			},
			minutes: 20 / 60_000, // 20 ms
			maxConcurrent: 1,
		});
		try {
			const deadline = Bun.nanoseconds() + 2_000_000_000;
			while (starts === 0 && Bun.nanoseconds() < deadline) {
				await Bun.sleep(10);
			}
			// Several more ticks elapse while the first run is blocked.
			await Bun.sleep(200);
			expect(starts).toBe(1);
		} finally {
			release();
			unregister();
		}
	});
});

describe("IntervalManager firstTickDelayMs", () => {
	type Timer = { cb: () => void; ms: number; handle: object };

	// Records every timer instead of arming it, so each test fires callbacks by
	// hand and asserts exact delays without waiting on the clock.
	function fakeTimers() {
		const timeouts: Timer[] = [];
		const intervals: Timer[] = [];
		const cleared = new Set<object>();
		const arm = (list: Timer[]) =>
			((cb: () => void, ms?: number) => {
				const handle = {};
				list.push({ cb, ms: ms ?? 0, handle });
				return handle;
			}) as unknown as typeof setTimeout;
		const clear = ((handle: object) => {
			cleared.add(handle);
		}) as unknown as typeof clearTimeout;
		const spies = [
			spyOn(globalThis, "setTimeout").mockImplementation(arm(timeouts)),
			spyOn(globalThis, "setInterval").mockImplementation(
				arm(intervals) as unknown as typeof setInterval,
			),
			spyOn(globalThis, "clearTimeout").mockImplementation(clear),
			spyOn(globalThis, "clearInterval").mockImplementation(
				clear as unknown as typeof clearInterval,
			),
		];
		return {
			timeouts,
			intervals,
			cleared,
			restore: () => {
				for (const spy of spies) spy.mockRestore();
			},
		};
	}

	for (const { intervalMs, firstTickDelayMs } of [
		{ intervalMs: 20, firstTickDelayMs: 150 },
		{ intervalMs: 40, firstTickDelayMs: 5 },
	]) {
		it(`ticks first at ${firstTickDelayMs}ms, then every ${intervalMs}ms`, () => {
			const timers = fakeTimers();
			const manager = new IntervalManager();
			try {
				let ticks = 0;
				manager.register({
					id: "phased",
					callback: () => {
						ticks++;
					},
					intervalMs,
					firstTickDelayMs,
				});
				// Registered at once; nothing recurring is armed during the delay.
				expect(manager.has("phased")).toBe(true);
				expect(timers.intervals).toHaveLength(0);
				const first = timers.timeouts.filter((t) => t.ms === firstTickDelayMs);
				expect(first).toHaveLength(1);

				first[0].cb();
				expect(ticks).toBe(1);
				expect(timers.intervals.map((t) => t.ms)).toEqual([intervalMs]);

				timers.intervals[0].cb();
				expect(ticks).toBe(2);
			} finally {
				manager.shutdown();
				timers.restore();
			}
		});
	}

	it("arms a plain interval when the delay equals intervalMs", () => {
		const timers = fakeTimers();
		const manager = new IntervalManager();
		try {
			manager.register({
				id: "plain",
				callback: () => {},
				intervalMs: 25,
				firstTickDelayMs: 25,
			});
			expect(timers.timeouts.filter((t) => t.ms === 25)).toHaveLength(0);
			expect(timers.intervals.map((t) => t.ms)).toEqual([25]);
		} finally {
			manager.shutdown();
			timers.restore();
		}
	});

	it("clears the pending first tick on unregister", () => {
		const timers = fakeTimers();
		const manager = new IntervalManager();
		try {
			const unregister = manager.register({
				id: "cancelled",
				callback: () => {},
				intervalMs: 10,
				firstTickDelayMs: 30,
			});
			const [pending] = timers.timeouts.filter((t) => t.ms === 30);
			unregister();
			expect(manager.has("cancelled")).toBe(false);
			expect(timers.cleared.has(pending.handle)).toBe(true);
			expect(timers.intervals).toHaveLength(0);
		} finally {
			manager.shutdown();
			timers.restore();
		}
	});

	it("clears the pending first tick on shutdown", () => {
		const timers = fakeTimers();
		const manager = new IntervalManager();
		try {
			manager.register({
				id: "shutdown",
				callback: () => {},
				intervalMs: 10,
				firstTickDelayMs: 30,
			});
			const [pending] = timers.timeouts.filter((t) => t.ms === 30);
			manager.shutdown();
			expect(timers.cleared.has(pending.handle)).toBe(true);
			expect(timers.intervals).toHaveLength(0);
		} finally {
			timers.restore();
		}
	});

	it("clears the old pending first tick when the id is re-registered", () => {
		const timers = fakeTimers();
		const manager = new IntervalManager();
		try {
			let oldTicks = 0;
			let newTicks = 0;
			manager.register({
				id: "replaced",
				callback: () => {
					oldTicks++;
				},
				intervalMs: 10,
				firstTickDelayMs: 30,
			});
			const [oldPending] = timers.timeouts.filter((t) => t.ms === 30);
			manager.register({
				id: "replaced",
				callback: () => {
					newTicks++;
				},
				intervalMs: 10,
				firstTickDelayMs: 50,
			});
			expect(timers.cleared.has(oldPending.handle)).toBe(true);
			expect(manager.has("replaced")).toBe(true);

			const [newPending] = timers.timeouts.filter((t) => t.ms === 50);
			newPending.cb();
			expect(newTicks).toBe(1);
			expect(oldTicks).toBe(0);
		} finally {
			manager.shutdown();
			timers.restore();
		}
	});
});
