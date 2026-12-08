import type { DatabaseOperations } from "@clankermux/database";
import { jsonResponse } from "@clankermux/http-common";
import { startIntegrityCheckBackground } from "@clankermux/proxy";
import type { StorageUsageResponse } from "../types";

export function createStorageHandler(dbOps: DatabaseOperations) {
	return async (): Promise<Response> => {
		const metrics = await dbOps.getStorageMetrics();
		const integrity = dbOps.getIntegrityStatus();
		const { firstObservedAt } = dbOps.getFullCheckHistory();

		const response = {
			db_bytes: metrics.dbBytes,
			wal_bytes: metrics.walBytes,
			integrity_status: integrity.status,
			integrity_running_kind: integrity.runningKind,
			last_integrity_check_at: integrity.lastCheckAt
				? new Date(integrity.lastCheckAt).toISOString()
				: null,
			last_integrity_error: integrity.lastError,
			last_quick_check_at: integrity.lastQuickCheckAt
				? new Date(integrity.lastQuickCheckAt).toISOString()
				: null,
			last_quick_result: integrity.lastQuickResult,
			last_quick_attempt_at: integrity.lastQuickAttemptAt
				? new Date(integrity.lastQuickAttemptAt).toISOString()
				: null,
			last_quick_skip_reason: integrity.lastQuickSkipReason,
			last_full_check_at: integrity.lastFullCheckAt
				? new Date(integrity.lastFullCheckAt).toISOString()
				: null,
			last_full_result: integrity.lastFullResult,
			last_full_attempt_at: integrity.lastFullAttemptAt
				? new Date(integrity.lastFullAttemptAt).toISOString()
				: null,
			last_full_skip_reason: integrity.lastFullSkipReason,
			full_check_overdue: dbOps.isFullCheckOverdue(),
			first_observed_at:
				firstObservedAt !== null
					? new Date(firstObservedAt).toISOString()
					: null,
			orphan_pages: metrics.orphanPages,
			last_retention_sweep_at: metrics.lastRetentionSweepAt
				? new Date(metrics.lastRetentionSweepAt).toISOString()
				: null,
			null_account_rows_24h: metrics.nullAccountRows,
		};

		return jsonResponse(response);
	};
}

/**
 * `GET /api/storage/usage` — per-data-type storage breakdown for the retention
 * settings card (payloads / requests / usage snapshots), plus the whole-file
 * and WAL sizes.
 *
 * Kept off the frequently-polled `/api/storage` endpoint because the byte sums
 * require full-table scans; the DB layer caches the measurement for a few
 * minutes (`getRetentionStorageUsage`), so repeated Settings opens are cheap.
 * Sits behind the same `/api/*` API-key auth as the other storage routes.
 */
export function createStorageUsageHandler(dbOps: DatabaseOperations) {
	return async (): Promise<Response> => {
		const usage = await dbOps.getRetentionStorageUsage();
		const response: StorageUsageResponse = {
			available: usage.available,
			measuredAt: new Date(usage.measuredAt).toISOString(),
			dbBytes: usage.dbBytes,
			walBytes: usage.walBytes,
			types: usage.types,
		};
		return jsonResponse(response);
	};
}

/**
 * On-demand integrity check trigger. Body: `{ kind: "quick" | "full" }`,
 * default quick. Both kinds start in the background and return 202
 * `{kind, queued: true}`; a check on a large database runs for tens of
 * minutes, far past any HTTP timeout. Clients poll `/api/storage`
 * (`integrity_running_kind` while it runs, then the `last_*` fields).
 * Returns 409 while another check is in flight.
 */
export function createIntegrityCheckHandler(dbOps: DatabaseOperations) {
	return async (req: Request): Promise<Response> => {
		let body: { kind?: unknown } = {};
		try {
			body = (await req.json()) as { kind?: unknown };
		} catch {
			// Empty body / non-JSON is fine — default below
		}
		const kind = body.kind === "full" ? "full" : "quick";

		const started = startIntegrityCheckBackground(dbOps, kind);
		if (!started.ok) {
			return jsonResponse(
				{ error: "integrity check already running", reason: started.reason },
				409,
			);
		}
		return jsonResponse({ kind, queued: true }, 202);
	};
}
