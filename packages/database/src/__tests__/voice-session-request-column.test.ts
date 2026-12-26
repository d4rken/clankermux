import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BunSqlAdapter } from "../adapters/bun-sql-adapter";
import { ADDITIVE_COLUMNS, ensureSchema } from "../migrations";
import {
	type RequestData,
	RequestRepository,
} from "../repositories/request.repository";

function requestData(overrides: Partial<RequestData> = {}): RequestData {
	return {
		id: "req-1",
		method: "POST",
		path: "/v1/responses",
		accountUsed: "acct-a",
		statusCode: 200,
		success: true,
		errorMessage: null,
		responseTime: 1_200,
		failoverAttempts: 0,
		projectAttributionSource: null,
		...overrides,
	};
}

describe("requests.voice_session_id", () => {
	let db: Database;
	let repo: RequestRepository;
	const stored = () =>
		(
			db
				.query("SELECT voice_session_id FROM requests WHERE id = 'req-1'")
				.get() as { voice_session_id: string | null } | null
		)?.voice_session_id;

	beforeEach(() => {
		db = new Database(":memory:");
		ensureSchema(db);
		repo = new RequestRepository(new BunSqlAdapter(db));
	});

	afterEach(() => {
		db.close();
	});

	it("carries an ADDITIVE_COLUMNS entry so upgraded databases gain it", () => {
		expect(
			ADDITIVE_COLUMNS.some(
				(e) => e.table === "requests" && e.column === "voice_session_id",
			),
		).toBe(true);
	});

	it("has a partial index over the attributed rows", () => {
		const index = db
			.query(
				"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_requests_voice_session'",
			)
			.get() as { sql: string } | null;
		expect(index?.sql).toContain("WHERE voice_session_id IS NOT NULL");
	});

	it("round-trips on insert and stores NULL when omitted", async () => {
		await repo.save(requestData({ voiceSessionId: "vs_abc" }));
		expect(stored()).toBe("vs_abc");
		db.run("DELETE FROM requests");
		await repo.save(requestData());
		expect(stored()).toBeNull();
	});

	it("survives a later upsert that does not carry it", async () => {
		await repo.save(requestData({ voiceSessionId: "vs_abc" }));
		await repo.save(requestData());
		expect(stored()).toBe("vs_abc");
	});
});
