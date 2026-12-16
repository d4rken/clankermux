import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

// ---------------------------------------------------------------------------
// Minimal DatabaseOperations stand-in exposing only the methods under test.
// We construct with an in-memory SQLite DB so no file I/O is needed.
// ---------------------------------------------------------------------------

import { tempDbTracker } from "@clankermux/test-support";
import { DatabaseOperations, isFullCheckOverdue } from "../database-operations";
import { StrategyRepository } from "../repositories/strategy.repository";

const tmpDb = tempDbTracker("test-integrity");

// ---------------------------------------------------------------------------
// Tests: integrity status cache (no real DB needed)
// ---------------------------------------------------------------------------

describe("DatabaseOperations.getIntegrityStatus / recordIntegrityResult", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(tmpDb.next());
	});

	afterEach(async () => {
		try {
			await dbOps?.dispose();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("returns unchecked status on fresh instance", () => {
		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("unchecked");
		expect(s.runningKind).toBeNull();
		expect(s.lastCheckAt).toBeNull();
		expect(s.lastError).toBeNull();
		expect(s.lastQuickCheckAt).toBeNull();
		expect(s.lastQuickResult).toBeNull();
		expect(s.lastQuickAttemptAt).toBeNull();
		expect(s.lastQuickSkipReason).toBeNull();
		expect(s.lastFullCheckAt).toBeNull();
		expect(s.lastFullResult).toBeNull();
		expect(s.lastFullAttemptAt).toBeNull();
		expect(s.lastFullSkipReason).toBeNull();
	});

	it("reflects ok status after recording a quick ok result", async () => {
		const before = Date.now();
		await dbOps.recordIntegrityResult("quick", "ok");
		const after = Date.now();

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("ok");
		expect(s.lastError).toBeNull();
		expect(s.lastQuickResult).toBe("ok");
		expect(s.lastQuickCheckAt).toBeGreaterThanOrEqual(before);
		expect(s.lastQuickCheckAt).toBeLessThanOrEqual(after);
	});

	it("reflects corrupt status with error message after a corrupt result", async () => {
		await dbOps.recordIntegrityResult(
			"quick",
			"corrupt",
			"Page 42 has wrong btree type",
		);

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("corrupt");
		expect(s.lastError).toBe("Page 42 has wrong btree type");
		expect(s.lastQuickResult).toBe("corrupt");
	});

	it("clears corrupt after a quick ok when the corrupt was also a quick result", async () => {
		await dbOps.recordIntegrityResult("quick", "corrupt", "some quick error");
		await dbOps.recordIntegrityResult("quick", "ok");

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("ok");
		expect(s.lastError).toBeNull();
	});

	it("STICKY: a quick ok does NOT clear a full corrupt", async () => {
		// Full check finds index/table inconsistency that quick_check can't see.
		await dbOps.recordIntegrityResult(
			"full",
			"corrupt",
			"index has missing entry",
		);
		// Six hours later, the quick check passes — that does NOT mean the
		// full corruption is gone. The collapsed status must stay corrupt.
		await dbOps.recordIntegrityResult("quick", "ok");

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("corrupt");
		expect(s.lastFullResult).toBe("corrupt");
		expect(s.lastQuickResult).toBe("ok");
		expect(s.lastError).toBe("index has missing entry");
	});

	it("a subsequent full ok clears full-check corruption", async () => {
		await dbOps.recordIntegrityResult("full", "corrupt", "some error");
		await dbOps.recordIntegrityResult("full", "ok");

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("ok");
		expect(s.lastFullResult).toBe("ok");
		expect(s.lastError).toBeNull();
	});

	it("a full ok also clears a lingering quick-corrupt (superset rule)", async () => {
		// integrity_check is a strict superset of quick_check, so a passing
		// full check implies the DB is structurally sound. The collapsed
		// status must not stay "corrupt" on the stale quick result alone —
		// otherwise the dashboard banner would persist for up to 6 h after
		// the operator fixed the underlying problem.
		await dbOps.recordIntegrityResult(
			"quick",
			"corrupt",
			"page checksum wrong",
		);
		expect(dbOps.getIntegrityStatus().status).toBe("corrupt");

		await dbOps.recordIntegrityResult("full", "ok");

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("ok");
		expect(s.lastError).toBeNull();
		// The lastQuickResult/lastQuickError are intentionally rewritten to
		// "ok"/null so the surface reflects the latest authoritative state.
		expect(s.lastQuickResult).toBe("ok");
		expect(s.lastQuickError).toBeNull();
	});

	it("runningKind reflects the in-flight probe without overwriting collapsed status", async () => {
		const claimed = dbOps.markIntegrityCheckRunning("full");
		expect(claimed).toBe(true);
		const mid = dbOps.getIntegrityStatus();
		// In-flight is tracked ONLY via runningKind now — the collapsed status
		// keeps its last value (here "unchecked" on a fresh instance), it is
		// never overwritten to "running".
		expect(mid.status).toBe("unchecked");
		expect(mid.runningKind).toBe("full");

		await dbOps.recordIntegrityResult("full", "ok");
		const done = dbOps.getIntegrityStatus();
		expect(done.status).toBe("ok");
		expect(done.runningKind).toBeNull();
	});

	it("a running recheck does NOT hide an existing corrupt status/banner (Fix C)", async () => {
		await dbOps.recordIntegrityResult(
			"full",
			"corrupt",
			"disk image is malformed",
		);
		expect(dbOps.getIntegrityStatus().status).toBe("corrupt");

		// Starting a recheck must keep the corrupt status visible (the
		// cross-dashboard banner keys off status === "corrupt"), only flagging
		// the in-flight kind.
		const claimed = dbOps.markIntegrityCheckRunning("full");
		expect(claimed).toBe(true);
		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("corrupt");
		expect(s.runningKind).toBe("full");
		expect(s.lastError).toBe("disk image is malformed");
	});

	it("markIntegrityCheckRunning refuses while another probe is running", () => {
		expect(dbOps.markIntegrityCheckRunning("quick")).toBe(true);
		expect(dbOps.markIntegrityCheckRunning("full")).toBe(false);
		expect(dbOps.markIntegrityCheckRunning("quick")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Tests: recordIntegrityResult "skipped" outcomes (timeout / worker error /
// size-skip). A skip is NOT proven corruption — it must preserve the last
// verified verdict and collapse to the amber "skipped" status when nothing is
// corrupt.
// ---------------------------------------------------------------------------

describe("DatabaseOperations.recordIntegrityResult skipped outcomes", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(tmpDb.next());
	});

	afterEach(async () => {
		try {
			await dbOps?.dispose();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("a full skipped after a full ok preserves the ok verdict and collapses to skipped", async () => {
		await dbOps.recordIntegrityResult("full", "ok");
		const okAt = dbOps.getIntegrityStatus().lastFullCheckAt;
		expect(okAt).not.toBeNull();

		await dbOps.recordIntegrityResult(
			"full",
			"skipped",
			"worker timed out after 600000ms",
		);

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("skipped");
		// The verified verdict + its timestamp survive the skip untouched.
		expect(s.lastFullResult).toBe("ok");
		expect(s.lastFullCheckAt).toBe(okAt);
		expect(s.lastFullError).toBeNull();
		// The attempt + skip reason are stamped.
		expect(s.lastFullSkipReason).toBe("worker timed out after 600000ms");
		expect(s.lastFullAttemptAt).not.toBeNull();
		expect(s.lastError).toBeNull();
	});

	it("a full skipped after a full corrupt keeps status corrupt (a skip never clears corruption)", async () => {
		await dbOps.recordIntegrityResult("full", "corrupt", "index missing entry");
		await dbOps.recordIntegrityResult("full", "skipped", "worker timed out");

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("corrupt");
		expect(s.lastFullResult).toBe("corrupt");
		expect(s.lastError).toBe("index missing entry");
		// The skip attempt is still recorded even though status stays corrupt.
		expect(s.lastFullSkipReason).toBe("worker timed out");
	});

	it("a fresh full corrupt verdict still sets status corrupt", async () => {
		await dbOps.recordIntegrityResult("full", "corrupt", "boom");
		expect(dbOps.getIntegrityStatus().status).toBe("corrupt");
	});

	it("a full ok clears a prior quick skip", async () => {
		await dbOps.recordIntegrityResult("quick", "skipped", "worker error");
		expect(dbOps.getIntegrityStatus().status).toBe("skipped");

		await dbOps.recordIntegrityResult("full", "ok");

		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("ok");
		expect(s.lastQuickSkipReason).toBeNull();
		expect(s.lastFullSkipReason).toBeNull();
		expect(s.lastError).toBeNull();
	});

	it("a real verdict clears that kind's own skip reason", async () => {
		await dbOps.recordIntegrityResult("full", "skipped", "timed out");
		expect(dbOps.getIntegrityStatus().lastFullSkipReason).toBe("timed out");

		await dbOps.recordIntegrityResult("full", "ok");
		expect(dbOps.getIntegrityStatus().lastFullSkipReason).toBeNull();
	});

	it("a skip does not advance lastCheckAt (verified completions only)", async () => {
		await dbOps.recordIntegrityResult("full", "ok");
		const checkedAt = dbOps.getIntegrityStatus().lastCheckAt;
		expect(checkedAt).not.toBeNull();

		await dbOps.recordIntegrityResult("full", "skipped", "timed out");
		expect(dbOps.getIntegrityStatus().lastCheckAt).toBe(checkedAt);
	});

	it("defaults the skip reason when none is supplied", async () => {
		await dbOps.recordIntegrityResult("quick", "skipped");
		const s = dbOps.getIntegrityStatus();
		expect(s.status).toBe("skipped");
		expect(s.lastQuickSkipReason).toBe("check could not complete");
	});

	it("a quick ok does NOT clear a lingering full skip; only a full ok does", async () => {
		// Mirror of the sticky-corrupt asymmetry: a full skip means the full
		// check couldn't complete, and a cheaper quick pass says nothing about
		// the full check's domain (index/table cross-checks, FKs). So a quick
		// ok must NOT resolve a lingering full skip — the surface stays amber
		// until a full verdict actually lands.
		await dbOps.recordIntegrityResult("full", "ok");
		await dbOps.recordIntegrityResult("full", "skipped", "worker timed out");
		expect(dbOps.getIntegrityStatus().status).toBe("skipped");

		await dbOps.recordIntegrityResult("quick", "ok");
		const mid = dbOps.getIntegrityStatus();
		expect(mid.status).toBe("skipped");
		expect(mid.lastFullSkipReason).toBe("worker timed out");
		// The verified full verdict is still the last-known ok underneath.
		expect(mid.lastFullResult).toBe("ok");

		// Only a full verdict clears the full skip and returns to green.
		await dbOps.recordIntegrityResult("full", "ok");
		const done = dbOps.getIntegrityStatus();
		expect(done.status).toBe("ok");
		expect(done.lastFullSkipReason).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Tests: the full check's outcome survives a restart
// ---------------------------------------------------------------------------

describe("DatabaseOperations full integrity outcome across restarts", () => {
	let path: string;
	let first: DatabaseOperations;
	let second: DatabaseOperations | null;

	beforeEach(() => {
		path = tmpDb.next();
		first = new DatabaseOperations(path);
		second = null;
	});

	afterEach(async () => {
		try {
			await first?.dispose();
			await second?.dispose();
		} finally {
			tmpDb.cleanup();
		}
	});

	async function restart(): Promise<DatabaseOperations> {
		await first.dispose();
		second = new DatabaseOperations(path);
		await second.restoreFullIntegrityStatus();
		return second;
	}

	it("restores a full ok verdict and its timestamps", async () => {
		await first.recordIntegrityResult("full", "ok");
		const recorded = first.getIntegrityStatus();

		const s = (await restart()).getIntegrityStatus();
		expect(s.lastFullResult).toBe("ok");
		expect(s.lastFullCheckAt).toBe(recorded.lastFullCheckAt);
		expect(s.lastFullAttemptAt).toBe(recorded.lastFullAttemptAt);
		expect(s.status).toBe("ok");
		expect(s.runningKind).toBeNull();
	});

	it("restores a full corrupt verdict as corrupt", async () => {
		await first.recordIntegrityResult("full", "corrupt", "row 7 missing");

		const s = (await restart()).getIntegrityStatus();
		expect(s.status).toBe("corrupt");
		expect(s.lastFullError).toBe("row 7 missing");
		expect(s.lastError).toBe("row 7 missing");
	});

	it("restores a skipped attempt without losing the prior verdict", async () => {
		await first.recordIntegrityResult("full", "ok");
		const verified = first.getIntegrityStatus().lastFullCheckAt;
		await first.recordIntegrityResult("full", "skipped", "worker timed out");

		const s = (await restart()).getIntegrityStatus();
		expect(s.lastFullResult).toBe("ok");
		expect(s.lastFullCheckAt).toBe(verified);
		expect(s.lastFullSkipReason).toBe("worker timed out");
		expect(s.lastFullAttemptAt).toBeGreaterThanOrEqual(verified ?? 0);
		expect(s.status).toBe("skipped");
	});

	it("keeps the newest full outcome when an earlier write is still pending", async () => {
		const realSet = StrategyRepository.prototype.set;
		let calls = 0;
		const set = spyOn(StrategyRepository.prototype, "set").mockImplementation(
			async function (
				this: StrategyRepository,
				...args: Parameters<StrategyRepository["set"]>
			) {
				// The first write stalls, as behind a busy writer, until the
				// second record has been made.
				if (++calls === 1) await Bun.sleep(30);
				return realSet.apply(this, args);
			},
		);

		const older = first.recordIntegrityResult("full", "corrupt", "stale");
		const newer = first.recordIntegrityResult("full", "ok");
		await Promise.all([older, newer]);
		set.mockRestore();
		expect(calls).toBeGreaterThanOrEqual(2);

		const s = (await restart()).getIntegrityStatus();
		expect(s.lastFullResult).toBe("ok");
		expect(s.status).toBe("ok");
	});

	it("does not persist quick results", async () => {
		await first.recordIntegrityResult("quick", "corrupt", "quick only");

		const s = (await restart()).getIntegrityStatus();
		expect(s.lastQuickResult).toBeNull();
		expect(s.status).toBe("unchecked");
	});

	it("leaves a database with no stored full check unchecked", async () => {
		const s = (await restart()).getIntegrityStatus();
		expect(s.lastFullAttemptAt).toBeNull();
		expect(s.status).toBe("unchecked");
	});

	it("keeps the last five completed durations and the last skip cause", async () => {
		for (const minutes of [10, 11, 12, 13, 14, 15]) {
			await first.recordIntegrityResult("full", "ok", null, {
				durationMs: minutes * 60_000,
			});
		}
		await first.recordIntegrityResult("full", "skipped", "stopped", {
			durationMs: 99 * 60_000,
			skipCause: "timeout",
		});

		const history = (await restart()).getFullCheckHistory();
		expect(history.recentDurationsMs).toEqual(
			[11, 12, 13, 14, 15].map((m) => m * 60_000),
		);
		expect(history.lastSkipCause).toBe("timeout");
	});

	it("keeps a timeout through later skips until a check completes", async () => {
		await first.recordIntegrityResult("full", "skipped", "x", {
			skipCause: "timeout",
		});
		await first.recordIntegrityResult("full", "skipped", "y", {
			skipCause: "wal-pressure",
		});
		expect(first.getFullCheckHistory().lastSkipCause).toBe("timeout");
		await first.recordIntegrityResult("full", "ok", null, {
			durationMs: 60_000,
		});
		await first.recordIntegrityResult("full", "skipped", "z", {
			skipCause: "wal-pressure",
		});
		expect(first.getFullCheckHistory().lastSkipCause).toBe("wal-pressure");
	});

	it("a completed check clears the last skip cause", async () => {
		await first.recordIntegrityResult("full", "skipped", "x", {
			skipCause: "wal-pressure",
		});
		await first.recordIntegrityResult("full", "ok", null, {
			durationMs: 60_000,
		});
		expect((await restart()).getFullCheckHistory().lastSkipCause).toBeNull();
	});

	it("stamps firstObservedAt once and keeps it across restarts", async () => {
		const before = Date.now();
		await first.restoreFullIntegrityStatus();
		const stamped = first.getFullCheckHistory().firstObservedAt;
		expect(stamped).toBeGreaterThanOrEqual(before);

		const reopened = await restart();
		expect(reopened.getFullCheckHistory().firstObservedAt).toBe(stamped);
	});

	it("reads a row written before history fields existed", async () => {
		await first.setStrategy("integrity:full", {
			checkAt: 1_000,
			result: "ok",
			error: null,
			attemptAt: 1_000,
			skipReason: null,
		});

		const reopened = await restart();
		expect(reopened.getIntegrityStatus().lastFullResult).toBe("ok");
		const history = reopened.getFullCheckHistory();
		expect(history.recentDurationsMs).toEqual([]);
		expect(history.lastSkipCause).toBeNull();
		// The old row's last attempt proves the database was seen by then.
		expect(history.firstObservedAt).toBe(1_000);
	});

	it("starts the overdue clock now for a row with no attempt either", async () => {
		await first.setStrategy("integrity:full", {
			checkAt: null,
			result: null,
			error: null,
			attemptAt: null,
			skipReason: null,
		});
		const before = Date.now();
		const history = (await restart()).getFullCheckHistory();
		expect(history.firstObservedAt).toBeGreaterThanOrEqual(before);
	});

	it("drops a firstObservedAt no Date can hold", async () => {
		await first.setStrategy("integrity:full", {
			checkAt: 3_000,
			result: "ok",
			error: null,
			attemptAt: 3_000,
			skipReason: null,
			firstObservedAt: 1e100,
		});
		const history = (await restart()).getFullCheckHistory();
		expect(history.firstObservedAt).toBe(3_000);
		expect(() =>
			new Date(history.firstObservedAt ?? 0).toISOString(),
		).not.toThrow();
	});

	it("applies a full result recorded during the restore after the stored row", async () => {
		await first.recordIntegrityResult("full", "corrupt", "row 7 missing");
		await first.dispose();

		const realGet = StrategyRepository.prototype.getStrategy;
		const get = spyOn(
			StrategyRepository.prototype,
			"getStrategy",
		).mockImplementation(async function (
			this: StrategyRepository,
			...args: Parameters<StrategyRepository["getStrategy"]>
		) {
			await Bun.sleep(30);
			return realGet.apply(this, args);
		});
		second = new DatabaseOperations(path);
		const restore = second.restoreFullIntegrityStatus();
		const skip = second.recordIntegrityResult("full", "skipped", "too big", {
			skipCause: "size",
		});
		await Promise.all([restore, skip]);
		get.mockRestore();

		const s = second.getIntegrityStatus();
		expect(s.status).toBe("corrupt");
		expect(s.lastFullError).toBe("row 7 missing");
		expect(s.lastFullSkipReason).toBe("too big");

		await second.dispose();
		second = new DatabaseOperations(path);
		await second.restoreFullIntegrityStatus();
		expect(second.getIntegrityStatus().lastFullResult).toBe("corrupt");
	});

	it("ignores an unrepresentable legacy attemptAt when seeding the clock", async () => {
		await first.setStrategy("integrity:full", {
			checkAt: null,
			result: null,
			error: null,
			attemptAt: 1e100,
			skipReason: null,
		});
		const before = Date.now();
		const history = (await restart()).getFullCheckHistory();
		expect(history.firstObservedAt).toBeGreaterThanOrEqual(before);
		expect(history.firstObservedAt).toBeLessThan(before + 60_000);
	});

	it("does not write a skip over a stored row it could not read", async () => {
		await first.recordIntegrityResult("full", "corrupt", "row 7 missing");
		await first.dispose();

		const get = spyOn(
			StrategyRepository.prototype,
			"getStrategy",
		).mockRejectedValue(new Error("database is locked"));
		second = new DatabaseOperations(path);
		const restore = second.restoreFullIntegrityStatus();
		const skip = second.recordIntegrityResult("full", "skipped", "too big", {
			skipCause: "size",
		});
		await Promise.all([restore, skip]);
		get.mockRestore();

		await second.dispose();
		second = new DatabaseOperations(path);
		await second.restoreFullIntegrityStatus();
		expect(second.getIntegrityStatus().lastFullResult).toBe("corrupt");
	});

	it("writes nothing when the stored row cannot be read", async () => {
		await first.dispose();
		const get = spyOn(
			StrategyRepository.prototype,
			"getStrategy",
		).mockRejectedValue(new Error("database is locked"));
		const set = spyOn(StrategyRepository.prototype, "set");
		second = new DatabaseOperations(path);
		await second.restoreFullIntegrityStatus();
		get.mockRestore();
		expect(set).not.toHaveBeenCalled();
		set.mockRestore();
	});

	it("ignores malformed history fields without losing the verdict", async () => {
		await first.setStrategy("integrity:full", {
			checkAt: 2_000,
			result: "corrupt",
			error: "bad page",
			attemptAt: 2_000,
			skipReason: null,
			recentDurationsMs: ["soon", -1],
			lastSkipCause: "gremlins",
			firstObservedAt: "yesterday",
		});

		const reopened = await restart();
		expect(reopened.getIntegrityStatus().status).toBe("corrupt");
		const history = reopened.getFullCheckHistory();
		expect(history.recentDurationsMs).toEqual([]);
		expect(history.lastSkipCause).toBeNull();
		expect(typeof history.firstObservedAt).toBe("number");
	});
});

describe("isFullCheckOverdue", () => {
	const HOUR = 60 * 60 * 1000;
	const now = 1_000 * HOUR;

	it("is overdue 48 h after the last verified full check", () => {
		expect(
			isFullCheckOverdue({ lastFullCheckAt: now - 47 * HOUR }, null, now),
		).toBe(false);
		expect(
			isFullCheckOverdue({ lastFullCheckAt: now - 49 * HOUR }, null, now),
		).toBe(true);
	});

	it("is overdue 48 h after first observation when nothing ever completed", () => {
		expect(
			isFullCheckOverdue({ lastFullCheckAt: null }, now - 49 * HOUR, now),
		).toBe(true);
		expect(
			isFullCheckOverdue({ lastFullCheckAt: null }, now - 2 * HOUR, now),
		).toBe(false);
	});

	it("is not overdue before anything was observed", () => {
		expect(isFullCheckOverdue({ lastFullCheckAt: null }, null, now)).toBe(
			false,
		);
	});
});

// ---------------------------------------------------------------------------
// Tests: runQuickIntegrityCheck / runFullIntegrityCheck (SQLite mode)
// ---------------------------------------------------------------------------

describe("DatabaseOperations integrity PRAgMA checks", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(tmpDb.next());
	});

	afterEach(async () => {
		try {
			await dbOps?.dispose();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("runQuickIntegrityCheck returns 'ok' on a valid database", async () => {
		const result = await dbOps.runQuickIntegrityCheck();
		expect(result).toBe("ok");
	});

	it("runFullIntegrityCheck returns 'ok' on a valid database", async () => {
		const result = await dbOps.runFullIntegrityCheck();
		expect(result).toBe("ok");
	});

	it("runQuickIntegrityCheck returns a string", async () => {
		const result = await dbOps.runQuickIntegrityCheck();
		expect(typeof result).toBe("string");
	});

	it("runFullIntegrityCheck returns a string", async () => {
		const result = await dbOps.runFullIntegrityCheck();
		expect(typeof result).toBe("string");
	});
});

// ---------------------------------------------------------------------------
// Tests: getStorageMetrics
// ---------------------------------------------------------------------------

describe("DatabaseOperations.getStorageMetrics", () => {
	let dbOps: DatabaseOperations;

	beforeEach(() => {
		dbOps = new DatabaseOperations(tmpDb.next());
	});

	afterEach(async () => {
		try {
			await dbOps?.dispose();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("returns an object with all expected keys", async () => {
		const m = await dbOps.getStorageMetrics();
		expect(m).toHaveProperty("dbBytes");
		expect(m).toHaveProperty("walBytes");
		expect(m).toHaveProperty("orphanPages");
		expect(m).toHaveProperty("lastRetentionSweepAt");
		expect(m).toHaveProperty("nullAccountRows");
	});

	it("dbBytes is a positive number for an on-disk database", async () => {
		const m = await dbOps.getStorageMetrics();
		expect(typeof m.dbBytes).toBe("number");
		expect(m.dbBytes).toBeGreaterThan(0);
	});

	it("walBytes is a non-negative number", async () => {
		const m = await dbOps.getStorageMetrics();
		expect(typeof m.walBytes).toBe("number");
		expect(m.walBytes).toBeGreaterThanOrEqual(0);
	});

	it("orphanPages is a non-negative integer", async () => {
		const m = await dbOps.getStorageMetrics();
		expect(typeof m.orphanPages).toBe("number");
		expect(m.orphanPages).toBeGreaterThanOrEqual(0);
		expect(Number.isInteger(m.orphanPages)).toBe(true);
	});

	it("lastRetentionSweepAt is null when no data-retention strategy exists", async () => {
		const m = await dbOps.getStorageMetrics();
		expect(m.lastRetentionSweepAt).toBeNull();
	});

	it("nullAccountRows is 0 on an empty requests table", async () => {
		const m = await dbOps.getStorageMetrics();
		expect(m.nullAccountRows).toBe(0);
	});

	it("nullAccountRows counts only rows with NULL account_used within 24h", async () => {
		// Insert a recent request with NULL account_used
		const adapter = dbOps.getAdapter();
		const now = Date.now();
		await adapter.run(
			`INSERT INTO requests (id, timestamp, method, path, account_used, status_code, success, error_message, response_time_ms, failover_attempts)
			 VALUES (?, ?, 'POST', '/v1/messages', NULL, 200, 1, NULL, 100, 0)`,
			[`null-acct-${now}`, now],
		);

		const m = await dbOps.getStorageMetrics();
		expect(m.nullAccountRows).toBeGreaterThanOrEqual(1);
	});

	it("nullAccountRows excludes rows older than 24h", async () => {
		const adapter = dbOps.getAdapter();
		const old = Date.now() - 25 * 60 * 60 * 1000; // 25 hours ago
		await adapter.run(
			`INSERT INTO requests (id, timestamp, method, path, account_used, status_code, success, error_message, response_time_ms, failover_attempts)
			 VALUES (?, ?, 'POST', '/v1/messages', NULL, 200, 1, NULL, 100, 0)`,
			[`old-null-acct-${old}`, old],
		);

		const m = await dbOps.getStorageMetrics();
		expect(m.nullAccountRows).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Tests: generateRecoveryInstructions
// ---------------------------------------------------------------------------

describe("DatabaseOperations.generateRecoveryInstructions", () => {
	let dbOps: DatabaseOperations;
	let dbPath: string;

	beforeEach(() => {
		dbPath = tmpDb.next();
		dbOps = new DatabaseOperations(dbPath);
	});

	afterEach(async () => {
		try {
			await dbOps?.dispose();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("returns a non-empty string", () => {
		const instructions = dbOps.generateRecoveryInstructions();
		expect(typeof instructions).toBe("string");
		expect(instructions.length).toBeGreaterThan(0);
	});

	it("contains the database file path", () => {
		const instructions = dbOps.generateRecoveryInstructions();
		expect(instructions).toContain(dbPath);
	});

	it("contains key recovery step headings", () => {
		const instructions = dbOps.generateRecoveryInstructions();
		expect(instructions).toContain("STOP THE SERVER");
		expect(instructions).toContain("BACKUP CORRUPTED DATABASE");
	});

	it("contains bun start instruction", () => {
		const instructions = dbOps.generateRecoveryInstructions();
		expect(instructions).toContain("bun start");
	});
});
