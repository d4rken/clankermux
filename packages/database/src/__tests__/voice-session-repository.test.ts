import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { tempDbTracker } from "@clankermux/test-support";
import type { VoiceSessionInsert } from "@clankermux/types";
import { DatabaseOperations } from "../database-operations";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const temp = tempDbTracker("voice-sessions");

function insertRow(
	overrides: Partial<VoiceSessionInsert> = {},
): VoiceSessionInsert {
	return {
		id: "vs_one",
		apiKeyId: "key-1",
		apiKeyName: "cnc",
		accountId: "acc-a",
		accountName: "alpha",
		backend: "gpt-live",
		startedAt: 1_000,
		metadataClientRef: "ref-1",
		...overrides,
	};
}

describe("voice session repository", () => {
	let dbPath: string;
	let db: DatabaseOperations;

	beforeEach(() => {
		dbPath = temp.next();
		db = new DatabaseOperations(dbPath);
	});

	afterEach(async () => {
		await db.dispose();
		temp.cleanup();
	});

	it("round-trips a session through create, connect on another account, and close", async () => {
		const repo = db.voiceSessions;
		await repo.insert(insertRow());

		let [row] = await repo.list({ limit: 10 });
		expect(row).toEqual({
			id: "vs_one",
			apiKeyId: "key-1",
			apiKeyName: "cnc",
			accountId: "acc-a",
			accountName: "alpha",
			backend: "gpt-live",
			callId: null,
			startedAt: 1_000,
			connectedAt: null,
			endedAt: null,
			closeReason: null,
			connectedSeconds: null,
			delegationCount: 0,
			metadataClientRef: "ref-1",
		});

		await repo.markConnected("vs_one", {
			connectedAt: 2_000,
			callId: "rtc_123",
			accountId: "acc-b",
			accountName: "beta",
		});
		await repo.markClosed("vs_one", {
			endedAt: 65_000,
			closeReason: "controller_closed",
			connectedSeconds: 62.5,
			delegationCount: 3,
		});
		// A second close is ignored: the first terminal facts stand.
		await repo.markClosed("vs_one", {
			endedAt: 99_000,
			closeReason: "gateway_shutdown",
			connectedSeconds: 1,
			delegationCount: 9,
		});

		[row] = await repo.list({ limit: 10 });
		expect(row).toMatchObject({
			accountId: "acc-b",
			accountName: "beta",
			callId: "rtc_123",
			connectedAt: 2_000,
			endedAt: 65_000,
			closeReason: "controller_closed",
			connectedSeconds: 62.5,
			delegationCount: 3,
		});
	});

	it("lists newest first and pages with a (startedAt, id) cursor, ties included", async () => {
		const repo = db.voiceSessions;
		for (const [id, startedAt] of [
			["vs_a", 100],
			["vs_b", 200],
			["vs_c", 200],
			["vs_d", 300],
		] as const)
			await repo.insert(insertRow({ id, startedAt }));

		const first = await repo.list({ limit: 2 });
		expect(first.map((r) => r.id)).toEqual(["vs_d", "vs_c"]);
		const last = first[first.length - 1];
		const second = await repo.list({
			limit: 2,
			before: { startedAt: last?.startedAt ?? 0, id: last?.id ?? "" },
		});
		expect(second.map((r) => r.id)).toEqual(["vs_b", "vs_a"]);
		expect(
			(
				await repo.list({ limit: 10, before: { startedAt: 200, id: null } })
			).map((r) => r.id),
		).toEqual(["vs_a"]);
	});

	it("closes sessions a dead process left open, and only those", async () => {
		const repo = db.voiceSessions;
		await repo.insert(insertRow({ id: "vs_open" }));
		await repo.insert(insertRow({ id: "vs_done" }));
		await repo.markClosed("vs_done", {
			endedAt: 5_000,
			closeReason: "idle_timeout",
			connectedSeconds: 4,
			delegationCount: 0,
		});

		expect(await repo.closeAbandoned(9_000, "gateway_shutdown")).toBe(1);
		const rows = Object.fromEntries(
			(await repo.list({ limit: 10 })).map((r) => [r.id, r]),
		);
		expect(rows.vs_open).toMatchObject({
			endedAt: 9_000,
			closeReason: "gateway_shutdown",
		});
		expect(rows.vs_done).toMatchObject({
			endedAt: 5_000,
			closeReason: "idle_timeout",
		});
	});

	it("summarises connected seconds and session counts per account over a window", async () => {
		const repo = db.voiceSessions;
		const close = (id: string, seconds: number) =>
			repo.markClosed(id, {
				endedAt: 10_000,
				closeReason: "controller_closed",
				connectedSeconds: seconds,
				delegationCount: 0,
			});
		const connect = (id: string, accountId: string, accountName: string) =>
			repo.markConnected(id, {
				connectedAt: 2_000,
				callId: `call-${id}`,
				accountId,
				accountName,
			});
		await repo.insert(insertRow({ id: "vs_old", startedAt: 100 }));
		await connect("vs_old", "acc-a", "alpha");
		await close("vs_old", 500);
		await repo.insert(insertRow({ id: "vs_1", startedAt: 1_000 }));
		await connect("vs_1", "acc-a", "alpha");
		await close("vs_1", 60);
		await repo.insert(insertRow({ id: "vs_2", startedAt: 2_000 }));
		await connect("vs_2", "acc-a", "alpha-renamed");
		await close("vs_2", 30);
		// Setup failed: never connected. The newest acc-a row names the account.
		await repo.insert(
			insertRow({ id: "vs_3", startedAt: 3_000, accountName: "alpha-renamed" }),
		);
		await close("vs_3", 0);
		await repo.insert(
			insertRow({
				id: "vs_4",
				startedAt: 4_000,
				accountId: "acc-b",
				accountName: "beta",
			}),
		);
		await connect("vs_4", "acc-b", "beta");
		await close("vs_4", 200);
		// Still live: counted, no seconds yet.
		await repo.insert(
			insertRow({
				id: "vs_5",
				startedAt: 5_000,
				accountId: "acc-b",
				accountName: "beta",
			}),
		);
		await connect("vs_5", "acc-b", "beta");

		expect(await repo.summary(1_000)).toEqual([
			{
				accountId: "acc-b",
				accountName: "beta",
				sessionCount: 2,
				connectedSessionCount: 2,
				connectedSeconds: 200,
			},
			{
				accountId: "acc-a",
				accountName: "alpha-renamed",
				sessionCount: 3,
				connectedSessionCount: 2,
				connectedSeconds: 90,
			},
		]);
	});

	it("is pruned on the request-retention cutoff by the cleanup worker", async () => {
		const now = Date.now();
		await db.voiceSessions.insert(
			insertRow({ id: "vs_old", startedAt: now - 10 * DAY }),
		);
		await db.voiceSessions.insert(
			insertRow({ id: "vs_new", startedAt: now - HOUR }),
		);

		await db.cleanupOldRequests(DAY, 7 * DAY);

		const raw = new Database(dbPath);
		try {
			const ids = (
				raw.query("SELECT id FROM voice_sessions ORDER BY id").all() as Array<{
					id: string;
				}>
			).map((r) => r.id);
			expect(ids).toEqual(["vs_new"]);
		} finally {
			raw.close();
		}
	});

	it("is measured for the per-type storage breakdown", async () => {
		const usage = await db.getRetentionStorageUsage();
		expect(usage.types.some((t) => t.key === "voice_sessions")).toBe(true);
	});
});
