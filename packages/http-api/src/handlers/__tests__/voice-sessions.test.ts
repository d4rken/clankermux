import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@clankermux/config";
import { DatabaseOperations } from "@clankermux/database";
import { tempDbTracker } from "@clankermux/test-support";
import type {
	VoiceSessionInsert,
	VoiceSessionsResponse,
	VoiceSummaryResponse,
} from "@clankermux/types";
import { APIRouter } from "../../router";
import type { APIContext } from "../../types";

/**
 * Through the router, so the `"METHOD:/path"` registration is covered too: a
 * typo there is a 404 no handler-level test would catch.
 */

const DAY = 24 * 60 * 60 * 1000;
const temp = tempDbTracker("voice-sessions-api");

function row(overrides: Partial<VoiceSessionInsert>): VoiceSessionInsert {
	return {
		id: "vs_x",
		apiKeyId: "key-1",
		apiKeyName: "cnc",
		accountId: "acc-a",
		accountName: "alpha",
		backend: "gpt-live",
		startedAt: 0,
		metadataClientRef: null,
		...overrides,
	};
}

describe("voice management API", () => {
	let db: DatabaseOperations;
	let router: APIRouter;

	const get = async (pathAndQuery: string) => {
		const url = new URL(`http://localhost${pathAndQuery}`);
		const response = await router.handleRequest(
			url,
			new Request(url, { method: "GET" }),
		);
		if (!response) throw new Error(`no route for ${pathAndQuery}`);
		return response;
	};

	beforeEach(() => {
		db = new DatabaseOperations(temp.next());
		const config = {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getPayloadRetentionMs: () => DAY,
		} as unknown as Config;
		router = new APIRouter({
			db: db.getAdapter(),
			config,
			dbOps: db,
		} as APIContext);
	});

	afterEach(async () => {
		await db.dispose();
		temp.cleanup();
	});

	it("lists sessions newest first and pages through them with nextBefore", async () => {
		const now = Date.now();
		for (let i = 0; i < 5; i++)
			await db.voiceSessions.insert(
				row({ id: `vs_${i}`, startedAt: now - (5 - i) * 1000 }),
			);

		const first = await get("/api/voice/sessions?limit=2");
		expect(first.status).toBe(200);
		const page1 = (await first.json()) as VoiceSessionsResponse;
		expect(page1.sessions.map((s) => s.id)).toEqual(["vs_4", "vs_3"]);
		expect(page1.nextBefore).not.toBeNull();

		const page2 = (await (
			await get(
				`/api/voice/sessions?limit=2&before=${encodeURIComponent(page1.nextBefore ?? "")}`,
			)
		).json()) as VoiceSessionsResponse;
		expect(page2.sessions.map((s) => s.id)).toEqual(["vs_2", "vs_1"]);

		const page3 = (await (
			await get(
				`/api/voice/sessions?limit=2&before=${encodeURIComponent(page2.nextBefore ?? "")}`,
			)
		).json()) as VoiceSessionsResponse;
		expect(page3.sessions.map((s) => s.id)).toEqual(["vs_0"]);
		expect(page3.nextBefore).toBeNull();

		// A bare ms timestamp is a cursor too.
		const bare = (await (
			await get(`/api/voice/sessions?before=${now - 2500}`)
		).json()) as VoiceSessionsResponse;
		expect(bare.sessions.map((s) => s.id)).toEqual(["vs_2", "vs_1", "vs_0"]);
	});

	it("defaults the limit, caps it at 200, and refuses garbage", async () => {
		const now = Date.now();
		for (let i = 0; i < 205; i++)
			await db.voiceSessions.insert(row({ id: `vs_${i}`, startedAt: now - i }));

		const def = (await (
			await get("/api/voice/sessions")
		).json()) as VoiceSessionsResponse;
		expect(def.sessions).toHaveLength(50);
		const capped = (await (
			await get("/api/voice/sessions?limit=1000")
		).json()) as VoiceSessionsResponse;
		expect(capped.sessions).toHaveLength(200);

		expect((await get("/api/voice/sessions?limit=0")).status).toBe(400);
		expect((await get("/api/voice/sessions?limit=abc")).status).toBe(400);
		expect((await get("/api/voice/sessions?before=nope")).status).toBe(400);
	});

	it("summarises per-account connected seconds over the window", async () => {
		const now = Date.now();
		const add = async (
			id: string,
			startedAt: number,
			accountId: string,
			seconds: number,
		) => {
			await db.voiceSessions.insert(
				row({ id, startedAt, accountId, accountName: accountId }),
			);
			await db.voiceSessions.markConnected(id, {
				connectedAt: startedAt + 1000,
				callId: `call-${id}`,
				accountId,
				accountName: accountId,
			});
			await db.voiceSessions.markClosed(id, {
				endedAt: startedAt + seconds * 1000,
				closeReason: "controller_closed",
				connectedSeconds: seconds,
				delegationCount: 1,
			});
		};
		await add("vs_old", now - 10 * DAY, "acc-a", 999);
		await add("vs_1", now - 2 * DAY, "acc-a", 60);
		await add("vs_2", now - DAY, "acc-b", 120);
		await add("vs_3", now - 1000, "acc-a", 30);

		const response = await get("/api/voice/summary?days=7");
		expect(response.status).toBe(200);
		const body = (await response.json()) as VoiceSummaryResponse;
		expect(body.days).toBe(7);
		expect(body.accounts).toEqual([
			{
				accountId: "acc-b",
				accountName: "acc-b",
				sessionCount: 1,
				connectedSessionCount: 1,
				connectedSeconds: 120,
			},
			{
				accountId: "acc-a",
				accountName: "acc-a",
				sessionCount: 2,
				connectedSessionCount: 2,
				connectedSeconds: 90,
			},
		]);
		expect(body.totals).toEqual({
			sessionCount: 3,
			connectedSessionCount: 3,
			connectedSeconds: 210,
		});

		const def = (await (
			await get("/api/voice/summary")
		).json()) as VoiceSummaryResponse;
		expect(def.days).toBe(7);
		expect((await get("/api/voice/summary?days=0")).status).toBe(400);
		expect((await get("/api/voice/summary?days=x")).status).toBe(400);
		expect((await get("/api/voice/summary?days=366")).status).toBe(400);
	});
});
