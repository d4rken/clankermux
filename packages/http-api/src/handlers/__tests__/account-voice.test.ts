import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@clankermux/config";
import { DatabaseOperations } from "@clankermux/database";
import { tempDbTracker } from "@clankermux/test-support";
import type { AccountResponse } from "@clankermux/types";
import {
	createAccountsListHandler,
	createAccountVoiceHandler,
} from "../accounts";

/**
 * The voice opt-in end to end against a real database: the API writes the
 * flag, and both the account loader the voice picker reads and the dashboard
 * list read it back.
 */

const temp = tempDbTracker("account-voice");

describe("account voice toggle", () => {
	let db: DatabaseOperations;
	const toggle = (accountId: string, body: unknown) =>
		createAccountVoiceHandler(db)(
			new Request(`http://test/api/accounts/${accountId}/voice`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
			accountId,
		);
	const loaded = async (id: string) =>
		(await db.getAllAccounts()).find((account) => account.id === id);

	beforeEach(async () => {
		db = new DatabaseOperations(temp.next());
		const adapter = db.getAdapter();
		for (const [id, provider, endpoint] of [
			["codex-1", "codex", null],
			["claude-1", "anthropic", null],
			["codex-custom", "codex", "https://example.test/v1/responses"],
		])
			await adapter.run(
				"INSERT INTO accounts (id, name, provider, created_at, refresh_token, custom_endpoint) VALUES (?, ?, ?, ?, '', ?)",
				[id, id, provider, Date.now(), endpoint],
			);
	});

	afterEach(async () => {
		await db.dispose();
		temp.cleanup();
	});

	it("is off by default", async () => {
		expect((await loaded("codex-1"))?.voice_enabled).toBe(false);
		expect((await db.getAccount("codex-1"))?.voice_enabled).toBe(false);
	});

	it("persists, reloads as a boolean, and turns off again", async () => {
		const response = await toggle("codex-1", { enabled: 1 });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			success: true,
			voiceEnabled: true,
		});
		expect((await loaded("codex-1"))?.voice_enabled).toBe(true);
		expect((await db.getAccount("codex-1"))?.voice_enabled).toBe(true);

		const off = await toggle("codex-1", { enabled: 0 });
		expect(await off.json()).toMatchObject({ voiceEnabled: false });
		expect((await loaded("codex-1"))?.voice_enabled).toBe(false);
	});

	it("refuses non-Codex accounts, unknown accounts and a missing value", async () => {
		expect((await toggle("claude-1", { enabled: 1 })).status).toBe(400);
		expect((await toggle("nope", { enabled: 1 })).status).toBe(404);
		expect((await toggle("codex-1", {})).status).toBe(400);
		expect((await toggle("codex-1", { enabled: 2 })).status).toBe(400);
		expect((await loaded("claude-1"))?.voice_enabled).toBe(false);
	});

	it("refuses to enable it off the ChatGPT backend, but always lets it be turned off", async () => {
		expect((await toggle("codex-custom", { enabled: 1 })).status).toBe(400);
		expect((await loaded("codex-custom"))?.voice_enabled).toBe(false);

		await db.setVoiceEnabled("codex-custom", true);
		expect((await toggle("codex-custom", { enabled: 0 })).status).toBe(200);
		expect((await loaded("codex-custom"))?.voice_enabled).toBe(false);
	});

	it("reports the flag in the account list", async () => {
		await db.setVoiceEnabled("codex-1", true);
		const config = {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getPayloadRetentionMs: () => 24 * 60 * 60_000,
		} as unknown as Config;
		const list = (await (
			await createAccountsListHandler(db, config)()
		).json()) as AccountResponse[];
		const enabled = Object.fromEntries(
			list.map((account) => [account.id, account.voiceEnabled]),
		);
		expect(enabled).toEqual({
			"codex-1": true,
			"claude-1": false,
			"codex-custom": false,
		});
	});
});
