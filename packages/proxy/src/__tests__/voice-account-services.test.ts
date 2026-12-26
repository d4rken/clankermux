import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PAUSE_REASON_NEEDS_REAUTH } from "@clankermux/core";
import { DatabaseOperations } from "@clankermux/database";
import { tempDbTracker } from "@clankermux/test-support";
import type { ProxyContext } from "../handlers/proxy-types";
import {
	createVoiceQuotaSink,
	createVoiceTokenSource,
	listVoiceAccountFacts,
} from "../voice-account-services";

const temp = tempDbTracker("voice-account-services");

let db: DatabaseOperations;
let ctx: ProxyContext;

async function insertAccount(
	id: string,
	provider: string,
	extra: {
		voice?: boolean;
		paused?: string | null;
		customEndpoint?: string | null;
	} = {},
): Promise<void> {
	await db.getAdapter().run(
		`INSERT INTO accounts (id, name, provider, access_token, refresh_token, expires_at, created_at, voice_enabled, paused, pause_reason, custom_endpoint)
			 VALUES (?, ?, ?, ?, 'refresh', ?, ?, ?, ?, ?, ?)`,
		[
			id,
			`name-${id}`,
			provider,
			`token-${id}`,
			Date.now() + 24 * 3600_000,
			Date.now(),
			extra.voice ? 1 : 0,
			extra.paused ? 1 : 0,
			extra.paused ?? null,
			extra.customEndpoint ?? null,
		],
	);
}

beforeEach(async () => {
	db = new DatabaseOperations(temp.next());
	// Jobs run at once, so a test can read their writes right after a tick.
	const asyncWriter = {
		enqueue: (job: () => unknown) => {
			void job();
			return true;
		},
	};
	ctx = {
		dbOps: db,
		asyncWriter,
		refreshInFlight: new Map(),
	} as unknown as ProxyContext;
	await insertAccount("voice-1", "codex", { voice: true });
	await insertAccount("voice-2", "codex", { voice: true });
	await insertAccount("quiet", "codex");
	await insertAccount("claude", "anthropic");
	await insertAccount("reauth", "codex", {
		voice: true,
		paused: PAUSE_REASON_NEEDS_REAUTH,
	});
});

afterEach(async () => {
	await db.dispose();
	temp.cleanup();
});

const unpinned = { accountId: null, providers: null, excludedProviders: null };

async function insertApiKey(
	dbOps: DatabaseOperations,
	name: string,
	pin: {
		accountId: string | null;
		providers: string[] | null;
		excludedProviders: string[] | null;
	},
): Promise<{ id: string }> {
	const id = `key-${name}`;
	await dbOps.createApiKey({
		id,
		name,
		hashedKey: `hash-${name}`,
		prefixLast8: name.padEnd(8, "x").slice(0, 8),
		createdAt: Date.now(),
		isActive: true,
		pinnedAccountId: pin.accountId,
		pinnedProviders: pin.providers,
		excludedProviders: pin.excludedProviders,
	});
	return { id };
}

describe("listVoiceAccountFacts", () => {
	it("describes every account an unpinned key may use", async () => {
		const key = await insertApiKey(db, "cnc", unpinned);
		const facts = await listVoiceAccountFacts(ctx, key.id);
		const byId = new Map(facts.map((f) => [f.accountId, f]));
		expect([...byId.keys()].sort()).toEqual([
			"claude",
			"quiet",
			"reauth",
			"voice-1",
			"voice-2",
		]);
		expect(byId.get("voice-1")).toEqual({
			accountId: "voice-1",
			accountName: "name-voice-1",
			provider: "codex",
			voiceEnabled: true,
			available: true,
			ceilingHeld: false,
			weeklyUsedPct: null,
		});
		expect(byId.get("quiet")?.voiceEnabled).toBe(false);
		expect(byId.get("reauth")?.available).toBe(false);
	});

	it("keeps to the key's account pin and provider exclusions", async () => {
		const pinned = await insertApiKey(db, "pinned", {
			...unpinned,
			accountId: "voice-2",
		});
		expect(
			(await listVoiceAccountFacts(ctx, pinned.id)).map((f) => f.accountId),
		).toEqual(["voice-2"]);

		const noCodex = await insertApiKey(db, "no-codex", {
			...unpinned,
			excludedProviders: ["codex"],
		});
		expect(
			(await listVoiceAccountFacts(ctx, noCodex.id)).map((f) => f.accountId),
		).toEqual(["claude"]);
	});

	it("offers nothing to a key it cannot find", async () => {
		expect(await listVoiceAccountFacts(ctx, "no-such-key")).toEqual([]);
	});

	it("treats a voice flag on a non-ChatGPT endpoint as off", async () => {
		await insertAccount("moved", "codex", {
			voice: true,
			customEndpoint: "https://api.example.test/v1",
		});
		const key = await insertApiKey(db, "cnc", unpinned);
		const moved = (await listVoiceAccountFacts(ctx, key.id)).find(
			(f) => f.accountId === "moved",
		);
		expect(moved?.voiceEnabled).toBe(false);
	});
});

describe("createVoiceTokenSource", () => {
	it("reads the stored token of a valid account", async () => {
		const tokens = createVoiceTokenSource(ctx);
		expect(await tokens.getAccessToken("voice-1")).toBe("token-voice-1");
		await expect(tokens.getAccessToken("missing")).rejects.toThrow(
			"no longer exists",
		);
	});

	it("does not refresh an account that needs re-authentication", async () => {
		const tokens = createVoiceTokenSource(ctx);
		expect(await tokens.refreshAfter401("reauth", "token-reauth")).toBeNull();
	});
});

describe("createVoiceQuotaSink", () => {
	it("cools an account down on a call-create 429", async () => {
		const observe = createVoiceQuotaSink(ctx).beginCallCreate("voice-1");
		observe(429, new Headers({ "x-codex-primary-used-percent": "100" }));
		let until: number | null | undefined;
		for (let i = 0; i < 50 && !until; i++) {
			await new Promise((r) => setTimeout(r, 5));
			until = (await db.getAccount("voice-1"))?.rate_limited_until;
		}
		expect(until).toBeGreaterThan(Date.now());
	});

	it("leaves the cooldown alone on success", async () => {
		const observe = createVoiceQuotaSink(ctx).beginCallCreate("voice-2");
		observe(201, new Headers());
		await new Promise((r) => setTimeout(r, 30));
		expect((await db.getAccount("voice-2"))?.rate_limited_until).toBeFalsy();
	});
});
