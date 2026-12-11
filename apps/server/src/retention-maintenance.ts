import type { Config } from "@clankermux/config";
import { TIME_CONSTANTS } from "@clankermux/core";
import {
	type DatabaseOperations,
	UNIFIED_CLAIM_OBSERVATION_RETENTION_MS,
} from "@clankermux/database";
import type { Logger } from "@clankermux/logger";

/**
 * Retention cleanup at startup and every hour. Both run inside the database
 * maintenance gate, so neither overlaps an integrity check: while a check
 * holds the gate they skip, and the next hourly run catches up.
 */

export type RetentionConfig = Pick<
	Config,
	| "getPayloadRetentionMs"
	| "getPayloadRetentionHours"
	| "getPayloadMaxBytes"
	| "getPayloadMaxMb"
	| "getRequestRetentionDays"
	| "getUsageSnapshotRetentionDays"
	| "getMemorySnapshotRetentionDays"
	| "getHeaderRetentionDays"
	| "getCacheKeepaliveSnapshotRetentionDays"
>;

/**
 * Max free pages the hourly tick reclaims to the OS. Sized to outpace normal
 * hourly deletes AND steadily drain a pre-existing freelist backlog (a large
 * DB can carry hundreds of thousands of freed pages). The worker reclaims
 * this in small batches that release the writer slot between each, so a high
 * budget drains fast without lengthening any single contended stall, and it
 * early-breaks once the freelist is empty — so on a caught-up DB the budget
 * costs nothing beyond that hour's actual deletes. 40000 pages × 4 KiB ≈
 * 160 MiB/hr. See incremental-vacuum-worker.ts for the batching rationale.
 */
export const INCREMENTAL_VACUUM_PAGES_PER_TICK = 40000;

/** Cadence of the hourly `data-retention-cleanup` job. */
export const RETENTION_MAINTENANCE_INTERVAL_MINUTES = 60;

function gateBusyReason(dbOps: DatabaseOperations): string {
	return dbOps.maintenanceGate.holder() === "integrity"
		? "integrity check running"
		: "another cleanup running";
}

function retentionWindows(config: RetentionConfig) {
	return {
		requestDays: config.getRequestRetentionDays(),
		snapshotDays: config.getUsageSnapshotRetentionDays(),
		memorySnapshotDays: config.getMemorySnapshotRetentionDays(),
		headerDays: config.getHeaderRetentionDays(),
		keepaliveSnapshotDays: config.getCacheKeepaliveSnapshotRetentionDays(),
	};
}

async function cleanup(dbOps: DatabaseOperations, config: RetentionConfig) {
	const w = retentionWindows(config);
	const removed = await dbOps.cleanupOldRequests(
		config.getPayloadRetentionMs(),
		w.requestDays * TIME_CONSTANTS.DAY,
		w.snapshotDays * TIME_CONSTANTS.DAY,
		w.memorySnapshotDays * TIME_CONSTANTS.DAY,
		config.getPayloadMaxBytes(),
		w.headerDays * TIME_CONSTANTS.DAY,
	);
	// The cache-keepalive economics time-series has its own table and window.
	const removedKeepaliveSnapshots =
		await dbOps.deleteCacheKeepaliveSnapshotsOlderThan(
			Date.now() - w.keepaliveSnapshotDays * TIME_CONSTANTS.DAY,
		);
	return { ...removed, removedKeepaliveSnapshots, windows: w };
}

/** The hourly job: cleanup, then the incremental vacuum, all inside the gate. */
export async function runHourlyRetentionMaintenance(
	dbOps: DatabaseOperations,
	config: RetentionConfig,
	log: Logger,
): Promise<void> {
	const release = dbOps.maintenanceGate.tryAcquire("retention");
	if (!release) {
		log.info(`Periodic cleanup deferred: ${gateBusyReason(dbOps)}`);
		return;
	}
	const startTime = Date.now();
	try {
		const r = await cleanup(dbOps, config);
		const removedAnything =
			r.removedRequests > 0 ||
			r.removedPayloads > 0 ||
			r.removedSnapshots > 0 ||
			r.removedMemorySnapshots > 0 ||
			r.removedKeepaliveSnapshots > 0 ||
			r.removedUnifiedClaimObservations > 0 ||
			r.removedHeaders > 0;
		if (!removedAnything) return;
		log.info(
			// Payload removals are split so the age rule and the byte budget
			// are distinguishable in the journal — they delete for different
			// reasons and only one of them is operator-tunable by size.
			`Periodic cleanup: removed ${r.removedRequests} requests, ${r.removedPayloads} payloads (${r.removedPayloadsBySize} of them over the byte budget), ${r.removedSnapshots} usage snapshots, ${r.removedMemorySnapshots} memory snapshots, ${r.removedKeepaliveSnapshots} cache keepalive snapshots, ${r.removedUnifiedClaimObservations} claim observations, ${r.removedHeaders} header sets in ${Date.now() - startTime}ms`,
		);
		// Reclaim the freed pages off-thread, in slot-releasing batches.
		try {
			await dbOps.incrementalVacuum(INCREMENTAL_VACUUM_PAGES_PER_TICK);
		} catch (err) {
			log.error(`Incremental vacuum error: ${err}`);
		}
	} catch (err) {
		log.error(`Periodic data retention cleanup error: ${err}`);
	} finally {
		release();
	}
}

/** The one-shot cleanup at startup; skipped if a check already holds the gate. */
export async function runStartupRetentionCleanup(
	dbOps: DatabaseOperations,
	config: RetentionConfig,
	log: Logger,
): Promise<void> {
	const release = dbOps.maintenanceGate.tryAcquire("retention");
	if (!release) {
		log.info(
			`Startup cleanup skipped: ${gateBusyReason(dbOps)}; the hourly cleanup will catch up`,
		);
		return;
	}
	try {
		const payloadHours = config.getPayloadRetentionHours();
		const payloadMaxMb = config.getPayloadMaxMb();
		const r = await cleanup(dbOps, config);
		const w = r.windows;
		log.info(
			`Startup cleanup removed ${r.removedRequests} requests, ${r.removedPayloads} payloads (${r.removedPayloadsBySize} of them over the byte budget), ${r.removedSnapshots} usage snapshots, ${r.removedMemorySnapshots} memory snapshots, ${r.removedHeaders} header sets, and ${r.removedUnifiedClaimObservations} claim observations (payload=${payloadHours}h/${payloadMaxMb > 0 ? `${payloadMaxMb}MB` : "no byte budget"}, requests=${w.requestDays}d, headers=${w.headerDays}d, snapshots=${w.snapshotDays}d, memory=${w.memorySnapshotDays}d, claims=${UNIFIED_CLAIM_OBSERVATION_RETENTION_MS / TIME_CONSTANTS.DAY}d fixed)`,
		);
		if (r.removedKeepaliveSnapshots > 0) {
			log.info(
				`Startup cleanup removed ${r.removedKeepaliveSnapshots} cache keepalive snapshots (keepalive=${w.keepaliveSnapshotDays}d)`,
			);
		}
	} catch (err) {
		log.error(`Startup cleanup error: ${err}`);
	} finally {
		release();
	}
}
