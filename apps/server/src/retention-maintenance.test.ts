import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { DatabaseOperations } from "@clankermux/database";
import type { Logger } from "@clankermux/logger";
import { tempDbTracker } from "@clankermux/test-support";
import {
	type RetentionConfig,
	runHourlyRetentionMaintenance,
	runStartupRetentionCleanup,
} from "./retention-maintenance";

const tmpDb = tempDbTracker("test-retention-maintenance");
const opened: DatabaseOperations[] = [];

afterEach(async () => {
	for (const db of opened.splice(0)) await db.dispose();
	tmpDb.cleanup();
});

function openDb(): DatabaseOperations {
	const db = new DatabaseOperations(tmpDb.next());
	opened.push(db);
	return db;
}

const config = {
	getPayloadRetentionMs: () => 24 * 3_600_000,
	getPayloadRetentionHours: () => 24,
	getPayloadMaxBytes: () => 0,
	getPayloadMaxMb: () => 0,
	getRequestRetentionDays: () => 3650,
	getUsageSnapshotRetentionDays: () => 3650,
	getMemorySnapshotRetentionDays: () => 14,
	getHeaderRetentionDays: () => 90,
	getCacheKeepaliveSnapshotRetentionDays: () => 30,
} as RetentionConfig;

function fakeLog() {
	return { info: mock(() => {}), error: mock(() => {}) };
}

// Only the counters the hourly job reads; the rest stay undefined.
const removedOnePayload = {
	removedRequests: 0,
	removedPayloads: 1,
	removedPayloadsBySize: 0,
	removedSnapshots: 0,
	removedMemorySnapshots: 0,
	removedUnifiedClaimObservations: 0,
	removedHeaders: 0,
} as Awaited<ReturnType<DatabaseOperations["cleanupOldRequests"]>>;

async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition never held");
		await Bun.sleep(5);
	}
}

describe("hourly retention maintenance and the gate", () => {
	it("keeps the gate through the vacuum, so a check waits for all of it", async () => {
		const db = openDb();
		spyOn(db, "cleanupOldRequests").mockResolvedValue(removedOnePayload);
		let finishVacuum: () => void = () => {};
		const vacuum = spyOn(db, "incrementalVacuum").mockImplementation(
			() => new Promise<void>((resolve) => (finishVacuum = resolve)),
		);
		const log = fakeLog();

		const hourly = runHourlyRetentionMaintenance(
			db,
			config,
			log as unknown as Logger,
		);
		await until(() => vacuum.mock.calls.length === 1);
		expect(db.maintenanceGate.holder()).toBe("retention");

		let granted = false;
		const check = db.maintenanceGate
			.acquire("integrity", { timeoutMs: 5_000 })
			.then((release) => {
				granted = release !== null;
				return release;
			});
		await Bun.sleep(30);
		expect(granted).toBe(false);

		finishVacuum();
		await hourly;
		(await check)?.();
		expect(granted).toBe(true);
	});

	it("defers while an integrity check holds the gate", async () => {
		const db = openDb();
		const cleanup = spyOn(db, "cleanupOldRequests");
		const log = fakeLog();
		db.maintenanceGate.tryAcquire("integrity");

		await runHourlyRetentionMaintenance(db, config, log as unknown as Logger);

		expect(cleanup).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledWith(
			"Periodic cleanup deferred: integrity check running",
		);
		expect(db.maintenanceGate.holder()).toBe("integrity");
	});

	it("names another cleanup when retention already holds the gate", async () => {
		const db = openDb();
		db.maintenanceGate.tryAcquire("retention");
		const log = fakeLog();
		await runHourlyRetentionMaintenance(db, config, log as unknown as Logger);
		expect(log.info).toHaveBeenCalledWith(
			"Periodic cleanup deferred: another cleanup running",
		);
	});

	it("releases the gate when nothing was removed, without vacuuming", async () => {
		const db = openDb();
		const vacuum = spyOn(db, "incrementalVacuum");
		await runHourlyRetentionMaintenance(
			db,
			config,
			fakeLog() as unknown as Logger,
		);
		expect(vacuum).not.toHaveBeenCalled();
		expect(db.maintenanceGate.holder()).toBeNull();
	});

	it("releases the gate when the cleanup throws", async () => {
		const db = openDb();
		spyOn(db, "cleanupOldRequests").mockRejectedValue(new Error("disk"));
		const log = fakeLog();
		await runHourlyRetentionMaintenance(db, config, log as unknown as Logger);
		expect(log.error).toHaveBeenCalled();
		expect(db.maintenanceGate.holder()).toBeNull();
	});
});

describe("startup retention cleanup and the gate", () => {
	it("skips while an integrity check holds the gate", async () => {
		const db = openDb();
		const cleanup = spyOn(db, "cleanupOldRequests");
		db.maintenanceGate.tryAcquire("integrity");

		await runStartupRetentionCleanup(
			db,
			config,
			fakeLog() as unknown as Logger,
		);

		expect(cleanup).not.toHaveBeenCalled();
	});

	it("runs and releases the gate otherwise", async () => {
		const db = openDb();
		const cleanup = spyOn(db, "cleanupOldRequests");
		await runStartupRetentionCleanup(
			db,
			config,
			fakeLog() as unknown as Logger,
		);
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(db.maintenanceGate.holder()).toBeNull();
	});
});
