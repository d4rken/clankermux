/**
 * Tests for createStorageHandler (packages/http-api/src/handlers/storage.ts).
 *
 * Verifies the response shape returned by the /api/storage endpoint:
 *   db_bytes, wal_bytes, integrity_status, last_integrity_check_at,
 *   orphan_pages, last_retention_sweep_at, null_account_rows_24h
 */
import { describe, expect, it, mock } from "bun:test";
import type {
	DatabaseOperations,
	RetentionStorageUsage,
} from "@clankermux/database";
import { DatabaseOperations as RealDatabaseOperations } from "@clankermux/database";
import {
	createIntegrityCheckHandler,
	createStorageHandler,
	createStorageUsageHandler,
} from "../storage";

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

type IntegrityStatus = {
	status: "ok" | "corrupt" | "unchecked" | "running" | "skipped";
	runningKind: "quick" | "full" | null;
	lastCheckAt: number | null;
	lastError: string | null;
	lastQuickCheckAt: number | null;
	lastQuickResult: "ok" | "corrupt" | null;
	lastQuickAttemptAt: number | null;
	lastQuickSkipReason: string | null;
	lastFullCheckAt: number | null;
	lastFullResult: "ok" | "corrupt" | null;
	lastFullAttemptAt: number | null;
	lastFullSkipReason: string | null;
};

type StorageMetrics = {
	dbBytes: number;
	walBytes: number;
	orphanPages: number;
	lastRetentionSweepAt: number | null;
	nullAccountRows: number;
};

function makeDbOps(
	metrics: Partial<StorageMetrics> = {},
	integrity: Partial<IntegrityStatus> = {},
	overdue: { overdue: boolean; firstObservedAt: number | null } = {
		overdue: false,
		firstObservedAt: null,
	},
): DatabaseOperations {
	const resolvedMetrics: StorageMetrics = {
		dbBytes: 1024 * 1024, // 1 MB
		walBytes: 0,
		orphanPages: 0,
		lastRetentionSweepAt: null,
		nullAccountRows: 0,
		...metrics,
	};

	const resolvedIntegrity: IntegrityStatus = {
		status: "ok",
		runningKind: null,
		lastCheckAt: null,
		lastError: null,
		lastQuickCheckAt: null,
		lastQuickResult: null,
		lastQuickAttemptAt: null,
		lastQuickSkipReason: null,
		lastFullCheckAt: null,
		lastFullResult: null,
		lastFullAttemptAt: null,
		lastFullSkipReason: null,
		...integrity,
	};

	return {
		getStorageMetrics: mock(async () => resolvedMetrics),
		getIntegrityStatus: mock(() => resolvedIntegrity),
		isFullCheckOverdue: mock(() => overdue.overdue),
		getFullCheckHistory: mock(() => ({
			recentDurationsMs: [],
			lastSkipCause: null,
			firstObservedAt: overdue.firstObservedAt,
		})),
	} as unknown as DatabaseOperations;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createStorageHandler", () => {
	describe("response shape", () => {
		it("returns HTTP 200", async () => {
			const handler = createStorageHandler(makeDbOps());
			const response = await handler();
			expect(response.status).toBe(200);
		});

		it("includes all required top-level keys", async () => {
			const handler = createStorageHandler(makeDbOps());
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(body).toHaveProperty("db_bytes");
			expect(body).toHaveProperty("wal_bytes");
			expect(body).toHaveProperty("integrity_status");
			expect(body).toHaveProperty("last_integrity_check_at");
			expect(body).toHaveProperty("orphan_pages");
			expect(body).toHaveProperty("last_retention_sweep_at");
			expect(body).toHaveProperty("null_account_rows_24h");
		});

		it("includes the skip attempt/reason keys", async () => {
			const handler = createStorageHandler(makeDbOps());
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(body).toHaveProperty("last_quick_attempt_at");
			expect(body).toHaveProperty("last_quick_skip_reason");
			expect(body).toHaveProperty("last_full_attempt_at");
			expect(body).toHaveProperty("last_full_skip_reason");
		});

		it("reports whether the full check is overdue and since when it is tracked", async () => {
			const firstObservedAt = Date.UTC(2026, 11, 1);
			const handler = createStorageHandler(
				makeDbOps({}, {}, { overdue: true, firstObservedAt }),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(body.full_check_overdue).toBe(true);
			expect(body.first_observed_at).toBe(
				new Date(firstObservedAt).toISOString(),
			);
		});

		it("does NOT include snake_case keys that were renamed", async () => {
			const handler = createStorageHandler(makeDbOps());
			const body = (await (await handler()).json()) as Record<string, unknown>;

			// Verify no camelCase leakage from the internal metrics object
			expect(body).not.toHaveProperty("dbBytes");
			expect(body).not.toHaveProperty("walBytes");
			expect(body).not.toHaveProperty("orphanPages");
			expect(body).not.toHaveProperty("nullAccountRows");
		});
	});

	describe("db_bytes and wal_bytes", () => {
		it("maps dbBytes to db_bytes", async () => {
			const handler = createStorageHandler(makeDbOps({ dbBytes: 5_000_000 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.db_bytes).toBe(5_000_000);
		});

		it("maps walBytes to wal_bytes", async () => {
			const handler = createStorageHandler(makeDbOps({ walBytes: 65536 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.wal_bytes).toBe(65536);
		});

		it("wal_bytes is 0 when no WAL file", async () => {
			const handler = createStorageHandler(makeDbOps({ walBytes: 0 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.wal_bytes).toBe(0);
		});
	});

	describe("integrity_status", () => {
		it("returns 'ok' status", async () => {
			const handler = createStorageHandler(makeDbOps({}, { status: "ok" }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.integrity_status).toBe("ok");
		});

		it("returns 'corrupt' status", async () => {
			const handler = createStorageHandler(
				makeDbOps({}, { status: "corrupt" }),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.integrity_status).toBe("corrupt");
		});

		it("returns 'unchecked' status on fresh instance", async () => {
			const handler = createStorageHandler(
				makeDbOps({}, { status: "unchecked" }),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.integrity_status).toBe("unchecked");
		});

		it("returns 'skipped' status and surfaces the full skip reason + attempt time", async () => {
			const attemptTs = new Date("2025-01-15T10:30:00.000Z").getTime();
			const skipReason =
				"DB 70.0GiB exceeds the automatic-check ceiling 64GiB — trigger a check from the dashboard to scan anyway";
			const handler = createStorageHandler(
				makeDbOps(
					{},
					{
						status: "skipped",
						lastFullSkipReason: skipReason,
						lastFullAttemptAt: attemptTs,
						// The last verified full verdict is preserved alongside the skip.
						lastFullResult: "ok",
						lastFullCheckAt: attemptTs - 1000,
					},
				),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(body.integrity_status).toBe("skipped");
			expect(body.last_full_skip_reason).toBe(skipReason);
			expect(body.last_full_attempt_at).toBe(new Date(attemptTs).toISOString());
			// Verified verdict still exposed so the UI can reassure the operator.
			expect(body.last_full_result).toBe("ok");
		});
	});

	describe("last_integrity_check_at", () => {
		it("is null when lastCheckAt is null", async () => {
			const handler = createStorageHandler(
				makeDbOps({}, { lastCheckAt: null }),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.last_integrity_check_at).toBeNull();
		});

		it("is an ISO 8601 string when lastCheckAt is a timestamp", async () => {
			const ts = new Date("2025-01-15T10:30:00.000Z").getTime();
			const handler = createStorageHandler(makeDbOps({}, { lastCheckAt: ts }));
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(typeof body.last_integrity_check_at).toBe("string");
			expect(
				Number.isNaN(Date.parse(body.last_integrity_check_at as string)),
			).toBe(false);
			expect(body.last_integrity_check_at).toBe(new Date(ts).toISOString());
		});

		it("ISO timestamp round-trips correctly", async () => {
			const now = Date.now();
			const handler = createStorageHandler(makeDbOps({}, { lastCheckAt: now }));
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(Date.parse(body.last_integrity_check_at as string)).toBe(
				new Date(now).getTime(),
			);
		});
	});

	describe("orphan_pages", () => {
		it("maps orphanPages to orphan_pages", async () => {
			const handler = createStorageHandler(makeDbOps({ orphanPages: 17 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.orphan_pages).toBe(17);
		});

		it("orphan_pages is 0 when no free pages", async () => {
			const handler = createStorageHandler(makeDbOps({ orphanPages: 0 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.orphan_pages).toBe(0);
		});
	});

	describe("last_retention_sweep_at", () => {
		it("is null when no retention sweep has run", async () => {
			const handler = createStorageHandler(
				makeDbOps({ lastRetentionSweepAt: null }),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.last_retention_sweep_at).toBeNull();
		});

		it("is an ISO 8601 string when lastRetentionSweepAt is a timestamp", async () => {
			const ts = new Date("2025-06-01T00:00:00.000Z").getTime();
			const handler = createStorageHandler(
				makeDbOps({ lastRetentionSweepAt: ts }),
			);
			const body = (await (await handler()).json()) as Record<string, unknown>;

			expect(typeof body.last_retention_sweep_at).toBe("string");
			expect(body.last_retention_sweep_at).toBe(new Date(ts).toISOString());
		});
	});

	describe("null_account_rows_24h", () => {
		it("maps nullAccountRows to null_account_rows_24h", async () => {
			const handler = createStorageHandler(makeDbOps({ nullAccountRows: 42 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.null_account_rows_24h).toBe(42);
		});

		it("is 0 when no null-account rows exist", async () => {
			const handler = createStorageHandler(makeDbOps({ nullAccountRows: 0 }));
			const body = (await (await handler()).json()) as Record<string, unknown>;
			expect(body.null_account_rows_24h).toBe(0);
		});
	});

	describe("dependency calls", () => {
		it("calls getStorageMetrics exactly once", async () => {
			const dbOps = makeDbOps();
			const handler = createStorageHandler(dbOps);
			await handler();
			expect(dbOps.getStorageMetrics).toHaveBeenCalledTimes(1);
		});

		it("calls getIntegrityStatus exactly once", async () => {
			const dbOps = makeDbOps();
			const handler = createStorageHandler(dbOps);
			await handler();
			expect(dbOps.getIntegrityStatus).toHaveBeenCalledTimes(1);
		});
	});

	describe("content-type", () => {
		it("returns application/json content-type", async () => {
			const handler = createStorageHandler(makeDbOps());
			const response = await handler();
			expect(response.headers.get("content-type")).toMatch(/application\/json/);
		});
	});
});

// ---------------------------------------------------------------------------
// createIntegrityCheckHandler (POST /api/storage/integrity/check)
// ---------------------------------------------------------------------------

describe("createIntegrityCheckHandler", () => {
	const post = (body: unknown) =>
		new Request("http://localhost/api/storage/integrity/check", {
			method: "POST",
			body: JSON.stringify(body),
		});

	it("starts either kind in the background and answers 202", async () => {
		const dbOps = new RealDatabaseOperations(":memory:");
		try {
			for (const kind of ["quick", "full"] as const) {
				const response = await createIntegrityCheckHandler(dbOps)(
					post({ kind }),
				);
				expect(response.status).toBe(202);
				expect(await response.json()).toEqual({ kind, queued: true });
				while (dbOps.getIntegrityStatus().runningKind !== null) {
					await Bun.sleep(5);
				}
			}
			expect(dbOps.getIntegrityStatus().lastFullResult).toBe("ok");
		} finally {
			await dbOps.dispose();
		}
	});

	it("answers 409 while another check runs", async () => {
		const dbOps = new RealDatabaseOperations(":memory:");
		try {
			dbOps.markIntegrityCheckRunning("full");
			const response = await createIntegrityCheckHandler(dbOps)(
				post({ kind: "quick" }),
			);
			expect(response.status).toBe(409);
		} finally {
			await dbOps.dispose();
		}
	});
});

// ---------------------------------------------------------------------------
// createStorageUsageHandler (GET /api/storage/usage)
// ---------------------------------------------------------------------------

function makeUsageDbOps(
	usage: Partial<RetentionStorageUsage> = {},
): DatabaseOperations {
	const resolved: RetentionStorageUsage = {
		available: true,
		measuredAt: new Date("2025-06-01T00:00:00.000Z").getTime(),
		dbBytes: 5_000_000,
		walBytes: 65536,
		types: [
			{
				key: "payloads",
				table: "request_payloads",
				rowCount: 10,
				approxBytes: 4_000_000,
			},
			{ key: "requests", table: "requests", rowCount: 20, approxBytes: 80_000 },
			{
				key: "usage_snapshots",
				table: "usage_snapshots",
				rowCount: 5,
				approxBytes: 200,
			},
		],
		...usage,
	};
	return {
		getRetentionStorageUsage: mock(async () => resolved),
	} as unknown as DatabaseOperations;
}

describe("createStorageUsageHandler", () => {
	it("returns HTTP 200 with application/json", async () => {
		const response = await createStorageUsageHandler(makeUsageDbOps())();
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toMatch(/application\/json/);
	});

	it("serializes measuredAt as an ISO string and passes sizes through", async () => {
		const body = (await (
			await createStorageUsageHandler(makeUsageDbOps())()
		).json()) as Record<string, unknown>;

		expect(body.available).toBe(true);
		expect(body.measuredAt).toBe("2025-06-01T00:00:00.000Z");
		expect(body.dbBytes).toBe(5_000_000);
		expect(body.walBytes).toBe(65536);
	});

	it("returns the three retention types in order with their keys", async () => {
		const body = (await (
			await createStorageUsageHandler(makeUsageDbOps())()
		).json()) as { types: Array<{ key: string; table: string }> };

		expect(body.types.map((t) => t.key)).toEqual([
			"payloads",
			"requests",
			"usage_snapshots",
		]);
		expect(body.types.map((t) => t.table)).toEqual([
			"request_payloads",
			"requests",
			"usage_snapshots",
		]);
	});

	it("calls getRetentionStorageUsage exactly once", async () => {
		const dbOps = makeUsageDbOps();
		await createStorageUsageHandler(dbOps)();
		expect(dbOps.getRetentionStorageUsage).toHaveBeenCalledTimes(1);
	});
});
