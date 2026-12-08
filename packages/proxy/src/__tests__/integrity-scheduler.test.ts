/**
 * Tests for the integrity scheduler (packages/proxy/src/integrity-scheduler.ts).
 *
 * A real DatabaseOperations on a temp file supplies the mutex, the stored
 * history and the maintenance gate. The child process is replaced through the
 * `deps` argument, so nothing here is module-mocked.
 */
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import {
	DatabaseOperations,
	type IntegrityRunResult,
	type runIntegrityCheckInChild,
} from "@clankermux/database";
import { tempDbTracker } from "@clankermux/test-support";
import {
	type IntegrityCheckDeps,
	nextBerlinRunAt,
	runScheduledIntegrityCheck,
	startIntegrityCheckBackground,
	startIntegrityScheduler,
} from "../integrity-scheduler";

const tmpDb = tempDbTracker("test-integrity-scheduler");
const opened: DatabaseOperations[] = [];

afterEach(async () => {
	for (const db of opened.splice(0)) await db.dispose();
	tmpDb.cleanup();
});

const MIN = 60_000;
const HOUR = 60 * MIN;

function openDb(path = tmpDb.next()): DatabaseOperations {
	const db = new DatabaseOperations(path);
	opened.push(db);
	return db;
}

type RunChild = typeof runIntegrityCheckInChild;

function deps(
	runChild: RunChild,
	overrides: Partial<IntegrityCheckDeps> = {},
): IntegrityCheckDeps {
	return {
		runChild,
		dbFileBytes: () => 1024,
		gateWaitMs: 5_000,
		...overrides,
	};
}

const okRun = (durationMs = 20 * MIN): IntegrityRunResult => ({
	ok: true,
	durationMs,
	spawned: true,
	exitSignal: null,
});

const failedRun = (
	verdict: "corrupt" | "error" | "timeout" | "wal-pressure",
	extra: Partial<IntegrityRunResult> = {},
): IntegrityRunResult =>
	({
		ok: false,
		verdict,
		error: `child said ${verdict}`,
		durationMs: 12 * MIN,
		spawned: true,
		exitSignal: verdict === "timeout" ? "SIGKILL" : null,
		...extra,
	}) as IntegrityRunResult;

/** Start an on-demand check and wait for its outcome. */
async function runOnDemand(
	db: DatabaseOperations,
	kind: "quick" | "full",
	d: IntegrityCheckDeps,
) {
	const started = startIntegrityCheckBackground(db, kind, d);
	if (!started.ok) throw new Error("mutex held");
	return started.done;
}

describe("nextBerlinRunAt", () => {
	const at = (iso: string) => Date.parse(iso);
	const zones = ["UTC", "America/New_York", "Europe/Berlin"];
	const originalTz = process.env.TZ;
	afterEach(() => {
		if (originalTz === undefined) delete process.env.TZ;
		else process.env.TZ = originalTz;
	});

	for (const tz of zones) {
		it(`picks 06:30 Berlin regardless of process TZ=${tz}`, () => {
			process.env.TZ = tz;
			// Winter (CET, UTC+1).
			expect(nextBerlinRunAt(at("2026-12-08T03:00:00Z"))).toBe(
				at("2026-12-08T05:30:00Z"),
			);
			// Exactly at 06:30 → tomorrow; after it → tomorrow.
			expect(nextBerlinRunAt(at("2026-12-08T05:30:00Z"))).toBe(
				at("2026-12-09T05:30:00Z"),
			);
			expect(nextBerlinRunAt(at("2026-12-08T20:00:00Z"))).toBe(
				at("2026-12-09T05:30:00Z"),
			);
			// Late evening UTC that is already the next day in Berlin.
			expect(nextBerlinRunAt(at("2026-12-08T23:30:00Z"))).toBe(
				at("2026-12-09T05:30:00Z"),
			);
			// Spring forward on 2027-03-28 (02:00 CET → 03:00 CEST).
			expect(nextBerlinRunAt(at("2027-03-27T12:00:00Z"))).toBe(
				at("2027-03-28T04:30:00Z"),
			);
			expect(nextBerlinRunAt(at("2027-03-28T04:30:00Z"))).toBe(
				at("2027-03-29T04:30:00Z"),
			);
			// Fall back on 2026-10-25 (03:00 CEST → 02:00 CET).
			expect(nextBerlinRunAt(at("2026-10-24T12:00:00Z"))).toBe(
				at("2026-10-25T05:30:00Z"),
			);
			expect(nextBerlinRunAt(at("2026-10-23T12:00:00Z"))).toBe(
				at("2026-10-24T04:30:00Z"),
			);
		});
	}
});

describe("startIntegrityScheduler", () => {
	function fakeTimers() {
		const armed: Array<{ run: () => void; delayMs: number }> = [];
		return {
			armed,
			setTimer: (run: () => void, delayMs: number) => {
				const entry = { run, delayMs };
				armed.push(entry);
				return entry;
			},
			clearTimer: mock(() => {}),
		};
	}

	it("arms the next 06:30 Berlin and runs nothing at startup", () => {
		const db = openDb();
		const runChild = mock<RunChild>(async () => okRun());
		const timers = fakeTimers();
		const now = Date.parse("2026-12-08T03:00:00Z");

		const stop = startIntegrityScheduler(db, {
			now: () => now,
			...timers,
			deps: deps(runChild),
		});

		expect(timers.armed).toHaveLength(1);
		expect(timers.armed[0]?.delayMs).toBe(2.5 * HOUR);
		expect(runChild).not.toHaveBeenCalled();
		expect(db.getIntegrityStatus().runningKind).toBeNull();
		stop();
		expect(timers.clearTimer).toHaveBeenCalledTimes(1);
	});

	it("restores the stored outcome even when the timer never fires", async () => {
		const path = tmpDb.next();
		const first = openDb(path);
		await first.recordIntegrityResult("full", "ok", null, {
			durationMs: 21 * MIN,
		});

		const second = openDb(path);
		const stop = startIntegrityScheduler(second, {
			...fakeTimers(),
			deps: deps(mock<RunChild>(async () => okRun())),
		});
		while (second.getIntegrityStatus().lastFullResult === null) {
			await Bun.sleep(5);
		}
		expect(second.getFullCheckHistory().recentDurationsMs).toEqual([21 * MIN]);
		expect(second.getFullCheckHistory().firstObservedAt).not.toBeNull();
		stop();
	});

	it("runs the full check when the timer fires and arms tomorrow", async () => {
		const db = openDb();
		const runChild = mock<RunChild>(async () => okRun());
		const timers = fakeTimers();
		let now = Date.parse("2026-12-08T03:00:00Z");

		const stop = startIntegrityScheduler(db, {
			now: () => now,
			...timers,
			deps: deps(runChild),
		});
		now = Date.parse("2026-12-08T05:30:00Z");
		timers.armed[0]?.run();
		expect(timers.armed).toHaveLength(2);
		expect(timers.armed[1]?.delayMs).toBe(24 * HOUR);

		while (db.getIntegrityStatus().lastFullResult === null) {
			await Bun.sleep(5);
		}
		expect(runChild).toHaveBeenCalledTimes(1);
		expect(runChild.mock.calls[0]?.[1]).toMatchObject({ kind: "full" });
		stop();
	});

	it("retries a daily run that found another check running", async () => {
		const db = openDb();
		const runChild = mock<RunChild>(async () => okRun());
		const timers = fakeTimers();
		let now = Date.parse("2026-12-08T05:30:00Z") - 1000;

		const stop = startIntegrityScheduler(db, {
			now: () => now,
			...timers,
			deps: deps(runChild),
		});
		db.markIntegrityCheckRunning("quick");
		now += 1000;
		timers.armed[0]?.run();
		// armed[1] is tomorrow's slot; the retry follows once the run reports.
		while (timers.armed.length < 3) await Bun.sleep(5);
		expect(timers.armed[2]?.delayMs).toBe(15 * MIN);
		expect(runChild).not.toHaveBeenCalled();

		await db.recordIntegrityResult("quick", "ok");
		now += 15 * MIN;
		timers.armed[2]?.run();
		while (db.getIntegrityStatus().lastFullResult === null) {
			await Bun.sleep(5);
		}
		expect(runChild).toHaveBeenCalledTimes(1);
		expect(timers.armed).toHaveLength(3);
		stop();
	});

	it("stops retrying before the next day's slot", async () => {
		const db = openDb();
		const timers = fakeTimers();
		let now = Date.parse("2026-12-08T05:30:00Z") - 1000;
		const stop = startIntegrityScheduler(db, {
			now: () => now,
			...timers,
			deps: deps(mock<RunChild>(async () => okRun())),
		});
		db.markIntegrityCheckRunning("quick");
		now += 1000;
		timers.armed[0]?.run();
		while (timers.armed.length < 3) await Bun.sleep(5);

		// Still blocked 10 min before tomorrow's slot: no further retry.
		now = Date.parse("2026-12-09T05:20:00Z");
		timers.armed[2]?.run();
		await Bun.sleep(30);
		expect(timers.armed).toHaveLength(3);
		stop();
	});

	it("drops a retry that fires after the next day's slot", async () => {
		const db = openDb();
		const runChild = mock<RunChild>(async () => okRun());
		const timers = fakeTimers();
		let now = Date.parse("2026-12-08T05:30:00Z") - 1000;
		const stop = startIntegrityScheduler(db, {
			now: () => now,
			...timers,
			deps: deps(runChild),
		});
		db.markIntegrityCheckRunning("quick");
		now += 1000;
		timers.armed[0]?.run();
		while (timers.armed.length < 3) await Bun.sleep(5);

		// The host slept through the night; the mutex is free again.
		await db.recordIntegrityResult("quick", "ok");
		now = Date.parse("2026-12-09T05:31:00Z");
		timers.armed[2]?.run();
		await Bun.sleep(30);
		expect(runChild).not.toHaveBeenCalled();
		stop();
	});
});

describe("running a check", () => {
	it("records ok with its duration and sizes the cap from history", async () => {
		const db = openDb();
		for (const minutes of [21, 23, 22]) {
			await db.recordIntegrityResult("full", "ok", null, {
				durationMs: minutes * MIN,
			});
		}
		const runChild = mock<RunChild>(async () => okRun(20 * MIN));

		const outcome = await runOnDemand(db, "full", deps(runChild));

		expect(outcome).toEqual({ result: "ok", error: null });
		expect(runChild.mock.calls[0]?.[1]).toMatchObject({ capMs: 44 * MIN });
		expect(db.getFullCheckHistory().recentDurationsMs.at(-1)).toBe(20 * MIN);
		expect(db.getIntegrityStatus().status).toBe("ok");
	});

	it("records a timeout as skipped with the limit in the reason", async () => {
		const db = openDb();
		const outcome = await runOnDemand(
			db,
			"full",
			deps(async () => failedRun("timeout")),
		);

		expect(outcome).toEqual({
			result: "skipped",
			error:
				"Stopped at the 60 min time limit; no completed check on record yet.",
		});
		expect(db.getFullCheckHistory().lastSkipCause).toBe("timeout");
		expect(db.getIntegrityStatus().status).toBe("skipped");
	});

	it("names the recent durations when a sized limit is hit", async () => {
		const db = openDb();
		for (const minutes of [21, 23, 22]) {
			await db.recordIntegrityResult("full", "ok", null, {
				durationMs: minutes * MIN,
			});
		}
		const outcome = await runOnDemand(
			db,
			"full",
			deps(async () => failedRun("timeout")),
		);
		expect(outcome.error).toBe(
			"Stopped at the 44 min time limit; recent checks took 21–23 min.",
		);
	});

	it("gives quick checks their own cap and a timeout message without full durations", async () => {
		const db = openDb();
		for (const minutes of [21, 23, 22]) {
			await db.recordIntegrityResult("full", "ok", null, {
				durationMs: minutes * MIN,
			});
		}
		const runChild = mock<RunChild>(async () => failedRun("timeout"));

		const outcome = await runOnDemand(db, "quick", deps(runChild));

		expect(runChild.mock.calls[0]?.[1]).toMatchObject({ capMs: 30 * MIN });
		expect(outcome.error).toBe("Stopped at the 30 min time limit.");
		expect(db.getFullCheckHistory().recentDurationsMs).toHaveLength(3);
	});

	it("words WAL pressure differently before and after the child started", async () => {
		const db = openDb();
		const running = await runOnDemand(
			db,
			"full",
			deps(async () =>
				failedRun("wal-pressure", { walBytes: 520 * 1024 * 1024 }),
			),
		);
		expect(running.error).toBe(
			"Stopped after 12 min: the write-ahead log reached 520 MiB while the check held its snapshot.",
		);

		const refused = await runOnDemand(
			db,
			"full",
			deps(async () =>
				failedRun("wal-pressure", {
					spawned: false,
					durationMs: 0,
					walBytes: 530 * 1024 * 1024,
				}),
			),
		);
		expect(refused.error).toBe(
			"Did not start: the write-ahead log was already 530 MiB.",
		);
		expect(db.getFullCheckHistory().lastSkipCause).toBe("wal-pressure");
	});

	it("records a child error or a thrown runner as skipped, never corrupt", async () => {
		const db = openDb();
		const errored = await runOnDemand(
			db,
			"quick",
			deps(async () => failedRun("error")),
		);
		expect(errored).toEqual({
			result: "skipped",
			error: "Could not run: child said error",
		});

		const thrown = await runOnDemand(
			db,
			"quick",
			deps(async () => {
				throw new Error("spawn failed");
			}),
		);
		expect(thrown).toEqual({
			result: "skipped",
			error: "Could not run: spawn failed",
		});
		expect(db.getIntegrityStatus().runningKind).toBeNull();
	});

	it("records corrupt, and fails safe to corrupt on an unknown verdict", async () => {
		const db = openDb();
		const corrupt = await runOnDemand(
			db,
			"full",
			deps(async () => failedRun("corrupt")),
		);
		expect(corrupt).toEqual({ result: "corrupt", error: "child said corrupt" });

		const unknown = await runOnDemand(
			db,
			"quick",
			deps(
				async () =>
					({
						ok: false,
						verdict: "mystery",
						error: "old protocol",
						durationMs: 1,
						spawned: true,
						exitSignal: null,
					}) as unknown as IntegrityRunResult,
			),
		);
		expect(unknown.result).toBe("corrupt");
	});

	it("runs a :memory: database in process, without a child", async () => {
		const db = new DatabaseOperations(":memory:");
		opened.push(db);
		const runChild = mock<RunChild>(async () => okRun());

		const outcome = await runOnDemand(db, "full", deps(runChild));

		expect(outcome.result).toBe("ok");
		expect(runChild).not.toHaveBeenCalled();
	});

	it("records an in-process corruption throw as corrupt", async () => {
		const db = new DatabaseOperations(":memory:");
		opened.push(db);
		spyOn(db, "runQuickIntegrityCheck").mockRejectedValue(
			Object.assign(new Error("database disk image is malformed"), {
				code: "SQLITE_CORRUPT",
				errno: 11,
			}),
		);
		const outcome = await runOnDemand(
			db,
			"quick",
			deps(mock<RunChild>(async () => okRun())),
		);
		expect(outcome.result).toBe("corrupt");
	});

	it("refuses a second check while one is running", () => {
		const db = openDb();
		db.markIntegrityCheckRunning("quick");
		expect(
			startIntegrityCheckBackground(
				db,
				"full",
				deps(async () => okRun()),
			),
		).toEqual({ ok: false, reason: "already-running" });
	});
});

describe("maintenance gate", () => {
	it("waits for a running cleanup before starting the child", async () => {
		const db = openDb();
		const releaseCleanup = db.maintenanceGate.tryAcquire("retention");
		const runChild = mock<RunChild>(async () => {
			expect(db.maintenanceGate.holder()).toBe("integrity");
			return okRun();
		});

		const started = startIntegrityCheckBackground(db, "full", deps(runChild));
		await Bun.sleep(30);
		expect(runChild).not.toHaveBeenCalled();
		expect(db.getIntegrityStatus().runningKind).toBe("full");

		releaseCleanup?.();
		if (!started.ok) throw new Error("not started");
		expect((await started.done).result).toBe("ok");
		expect(runChild).toHaveBeenCalledTimes(1);
		expect(db.maintenanceGate.holder()).toBeNull();
	});

	it("gives up after the wait and records why", async () => {
		const db = openDb();
		db.maintenanceGate.tryAcquire("retention");
		const runChild = mock<RunChild>(async () => okRun());

		const outcome = await runOnDemand(
			db,
			"full",
			deps(runChild, { gateWaitMs: 20 }),
		);

		expect(outcome).toEqual({
			result: "skipped",
			error: "Did not start: database cleanup was still running after 0 min.",
		});
		expect(runChild).not.toHaveBeenCalled();
		expect(db.getFullCheckHistory().lastSkipCause).toBe("cleanup-wait");
	});

	it("holds the gate while the child runs and releases it after", async () => {
		const db = openDb();
		let finish: (r: IntegrityRunResult) => void = () => {};
		const started = startIntegrityCheckBackground(
			db,
			"full",
			deps(() => new Promise((resolve) => (finish = resolve))),
		);
		await Bun.sleep(10);
		expect(db.maintenanceGate.tryAcquire("retention")).toBeNull();
		finish(okRun());
		if (!started.ok) throw new Error("not started");
		await started.done;
		expect(db.maintenanceGate.holder()).toBeNull();
	});
});

describe("automatic-check size ceiling", () => {
	it("a scheduled check over the ceiling scans nothing", async () => {
		const db = openDb();
		const runChild = mock<RunChild>(async () => okRun());

		await runScheduledIntegrityCheck(
			db,
			undefined,
			deps(runChild, { dbFileBytes: () => 70 * 1024 ** 3 }),
		);

		expect(runChild).not.toHaveBeenCalled();
		const status = db.getIntegrityStatus();
		expect(status.status).toBe("skipped");
		expect(status.lastFullSkipReason).toContain("automatic-check ceiling");
		expect(db.getFullCheckHistory().lastSkipCause).toBe("size");
	});

	it("an on-demand check over the ceiling still runs", async () => {
		const db = openDb();
		const runChild = mock<RunChild>(async () => okRun());
		await runOnDemand(
			db,
			"full",
			deps(runChild, { dbFileBytes: () => 70 * 1024 ** 3 }),
		);
		expect(runChild).toHaveBeenCalledTimes(1);
	});

	it("a scheduled check skips quietly when another check holds the mutex", async () => {
		const db = openDb();
		db.markIntegrityCheckRunning("quick");
		const runChild = mock<RunChild>(async () => okRun());
		expect(
			await runScheduledIntegrityCheck(db, undefined, deps(runChild)),
		).toBe(false);
		expect(runChild).not.toHaveBeenCalled();
		expect(db.getIntegrityStatus().runningKind).toBe("quick");
	});
});
