import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@clankermux/config";
import { DatabaseOperations } from "@clankermux/database";
import { type UsageData, usageCache } from "@clankermux/providers";
import { tempDbTracker } from "@clankermux/test-support";
import type { AccountResponse } from "@clankermux/types";
import {
	createAccountsListHandler,
	createAccountUsageCeilingUpdateHandler,
} from "../accounts";

/**
 * `POST /api/accounts/:id/usage-ceiling` against a real database: validation,
 * the per-account capability check, and the round trip through the account
 * loader and `/api/accounts`.
 */

const temp = tempDbTracker("account-usage-ceiling");
const HOUR = 3_600_000;

const ACCOUNTS: Array<{
	id: string;
	provider: string;
	refresh_token: string | null;
	api_key: string | null;
	custom_endpoint: string | null;
}> = [
	{
		id: "claude",
		provider: "anthropic",
		refresh_token: "r",
		api_key: null,
		custom_endpoint: null,
	},
	{
		id: "ultra",
		provider: "anthropic",
		refresh_token: "r",
		api_key: null,
		custom_endpoint: null,
	},
	{
		id: "codex",
		provider: "codex",
		refresh_token: "r",
		api_key: null,
		custom_endpoint: null,
	},
	{
		id: "codex-custom",
		provider: "codex",
		refresh_token: "r",
		api_key: null,
		custom_endpoint: "https://example.test/v1/responses",
	},
	{
		id: "zai",
		provider: "zai",
		refresh_token: null,
		api_key: "zk",
		custom_endpoint: null,
	},
	{
		id: "grok",
		provider: "grok-subscription",
		refresh_token: "r",
		api_key: null,
		custom_endpoint: null,
	},
	{
		id: "openrouter",
		provider: "openrouter",
		refresh_token: null,
		api_key: "ok",
		custom_endpoint: null,
	},
];

describe("account usage ceilings", () => {
	let db: DatabaseOperations;
	const post = (accountId: string, body: unknown) =>
		createAccountUsageCeilingUpdateHandler(db)(
			new Request(`http://test/api/accounts/${accountId}/usage-ceiling`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
			accountId,
		);
	const stored = async (id: string) =>
		db
			.getAdapter()
			.get<{ five: number | null; weekly: number | null }>(
				"SELECT usage_ceiling_5h_pct AS five, usage_ceiling_weekly_pct AS weekly FROM accounts WHERE id = ?",
				[id],
			);
	const loaded = async (id: string) =>
		(await db.getAllAccounts()).find((account) => account.id === id);

	beforeEach(async () => {
		db = new DatabaseOperations(temp.next());
		for (const a of ACCOUNTS)
			await db
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, refresh_token, api_key, custom_endpoint) VALUES (?, ?, ?, ?, ?, ?, ?)",
					[
						a.id,
						a.id,
						a.provider,
						Date.now(),
						a.refresh_token,
						a.api_key,
						a.custom_endpoint,
					],
				);
		// A verified Ultra account: the poll reports no 5h window.
		usageCache.setWithAgeForTests(
			"ultra",
			{
				five_hour: null,
				seven_day: {
					utilization: 10,
					resets_at: new Date(Date.now() + 50 * HOUR).toISOString(),
				},
			} as UsageData,
			0,
		);
	});

	afterEach(async () => {
		usageCache.delete("ultra");
		await db.dispose();
		temp.cleanup();
	});

	it("has no ceilings by default", async () => {
		expect(await stored("claude")).toEqual({ five: null, weekly: null });
		const account = await loaded("claude");
		expect(account?.usage_ceiling_5h_pct).toBeNull();
		expect(account?.usage_ceiling_weekly_pct).toBeNull();
	});

	it("sets, reloads and clears both ceilings", async () => {
		const response = await post("claude", { fiveHourPct: 80, weeklyPct: 60 });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			success: true,
			usageCeilings: { fiveHourPct: 80, weeklyPct: 60 },
			usageCeilingCapabilities: {
				fiveHour: true,
				weekly: true,
				usageTracked: true,
			},
		});
		expect(await stored("claude")).toEqual({ five: 80, weekly: 60 });
		const account = await loaded("claude");
		expect(account?.usage_ceiling_5h_pct).toBe(80);
		expect(account?.usage_ceiling_weekly_pct).toBe(60);

		expect(
			(await post("claude", { fiveHourPct: null, weeklyPct: 60 })).status,
		).toBe(200);
		expect(await stored("claude")).toEqual({ five: null, weekly: 60 });
		expect(
			(await post("claude", { fiveHourPct: null, weeklyPct: null })).status,
		).toBe(200);
		expect(await stored("claude")).toEqual({ five: null, weekly: null });
	});

	it("accepts the range bounds", async () => {
		expect(
			(await post("claude", { fiveHourPct: 1, weeklyPct: 99 })).status,
		).toBe(200);
		expect(await stored("claude")).toEqual({ five: 1, weekly: 99 });
	});

	it("rejects anything but an integer from 1 to 99 or null, with 400 and no write", async () => {
		for (const body of [
			{ fiveHourPct: 0, weeklyPct: null },
			{ fiveHourPct: 100, weeklyPct: null },
			{ fiveHourPct: 50.5, weeklyPct: null },
			{ fiveHourPct: "50", weeklyPct: null },
			{ fiveHourPct: true, weeklyPct: null },
			{ fiveHourPct: null, weeklyPct: -1 },
			{ fiveHourPct: 50 },
			{ weeklyPct: 50 },
			{},
			[],
			7,
		]) {
			const response = await post("claude", body);
			expect(response.status).toBe(400);
		}
		expect((await post("claude", "{not json")).status).toBe(400);
		expect(await stored("claude")).toEqual({ five: null, weekly: null });
	});

	it("answers 404 for an unknown account", async () => {
		expect(
			(await post("nope", { fiveHourPct: 50, weeklyPct: null })).status,
		).toBe(404);
	});

	describe("per-account capability", () => {
		it("refuses a 5h ceiling where the account has no 5h window", async () => {
			for (const id of ["ultra", "codex", "grok"]) {
				const response = await post(id, { fiveHourPct: 50, weeklyPct: null });
				expect(response.status).toBe(400);
				expect(((await response.json()) as { error: string }).error).toContain(
					"no 5-hour window",
				);
				expect(
					(await post(id, { fiveHourPct: null, weeklyPct: 50 })).status,
				).toBe(200);
			}
		});

		it("refuses any ceiling where nothing reads the account's usage", async () => {
			for (const id of ["codex-custom", "openrouter"]) {
				for (const body of [
					{ fiveHourPct: null, weeklyPct: 50 },
					{ fiveHourPct: 50, weeklyPct: null },
				]) {
					const response = await post(id, body);
					expect(response.status).toBe(400);
					expect(
						((await response.json()) as { error: string }).error,
					).toContain("usage is not tracked");
				}
				expect(await stored(id)).toEqual({ five: null, weekly: null });
			}
		});

		it("allows both on a Z.ai account with a key", async () => {
			expect(
				(await post("zai", { fiveHourPct: 70, weeklyPct: 70 })).status,
			).toBe(200);
		});

		it("always allows clearing, even a ceiling the account can no longer enforce", async () => {
			await db.setAccountUsageCeilings("codex-custom", {
				fiveHourPct: 40,
				weeklyPct: 40,
			});
			expect(
				(await post("codex-custom", { fiveHourPct: null, weeklyPct: null }))
					.status,
			).toBe(200);
			expect(await stored("codex-custom")).toEqual({
				five: null,
				weekly: null,
			});
		});
	});

	it("keeps a stored 0 as 0 rather than reading it as no ceiling", async () => {
		await db
			.getAdapter()
			.run(
				"UPDATE accounts SET usage_ceiling_5h_pct = 0 WHERE id = 'claude'",
				[],
			);
		const account = await loaded("claude");
		expect(account?.usage_ceiling_5h_pct).toBe(0);
		expect(account?.usage_ceiling_weekly_pct).toBeNull();
	});

	it("reports ceilings and capabilities in the account list", async () => {
		await post("claude", { fiveHourPct: 85, weeklyPct: null });
		await post("ultra", { fiveHourPct: null, weeklyPct: 75 });
		const config = {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getPayloadRetentionMs: () => 24 * HOUR,
		} as unknown as Config;
		const list = (await (
			await createAccountsListHandler(db, config)()
		).json()) as AccountResponse[];
		const byId = Object.fromEntries(
			list.map((a) => [a.id, [a.usageCeilings, a.usageCeilingCapabilities]]),
		);
		expect(byId).toEqual({
			claude: [
				{ fiveHourPct: 85, weeklyPct: null },
				{ fiveHour: true, weekly: true, usageTracked: true },
			],
			ultra: [
				{ fiveHourPct: null, weeklyPct: 75 },
				{ fiveHour: false, weekly: true, usageTracked: true },
			],
			codex: [
				{ fiveHourPct: null, weeklyPct: null },
				{ fiveHour: false, weekly: true, usageTracked: true },
			],
			"codex-custom": [
				{ fiveHourPct: null, weeklyPct: null },
				{ fiveHour: false, weekly: false, usageTracked: false },
			],
			zai: [
				{ fiveHourPct: null, weeklyPct: null },
				{ fiveHour: true, weekly: true, usageTracked: true },
			],
			grok: [
				{ fiveHourPct: null, weeklyPct: null },
				{ fiveHour: false, weekly: true, usageTracked: true },
			],
			openrouter: [
				{ fiveHourPct: null, weeklyPct: null },
				{ fiveHour: false, weekly: false, usageTracked: false },
			],
		});
	});

	it("reports what holds each account at its ceilings, scoped holds by family", async () => {
		const resetMs = Date.now() + 40 * HOUR;
		usageCache.setWithAgeForTests(
			"claude",
			{
				five_hour: {
					utilization: 30,
					resets_at: new Date(Date.now() + 2 * HOUR).toISOString(),
				},
				seven_day: {
					utilization: 50,
					resets_at: new Date(resetMs).toISOString(),
				},
				limits: [
					{
						kind: "weekly_scoped",
						group: "weekly",
						percent: 90,
						resets_at: new Date(resetMs).toISOString(),
						scope: { model: { id: null, display_name: "Fable" } },
						is_active: true,
					},
				],
			} as unknown as UsageData,
			0,
		);
		try {
			await post("claude", { fiveHourPct: 85, weeklyPct: 80 });
			await post("zai", { fiveHourPct: null, weeklyPct: 60 });
			const config = {
				getUsageThrottlingFiveHourEnabled: () => false,
				getUsageThrottlingWeeklyEnabled: () => false,
				getPayloadRetentionMs: () => 24 * HOUR,
			} as unknown as Config;
			const list = (await (
				await createAccountsListHandler(db, config)()
			).json()) as AccountResponse[];
			const holds = Object.fromEntries(
				list.map((a) => [a.id, a.usageCeilingHolds]),
			);
			expect(holds.claude).toEqual([
				{
					axis: "weekly_scoped",
					family: "fable",
					reason: "at_ceiling",
					ceilingPct: 80,
					utilizationPct: 90,
					resetAt: resetMs,
				},
			]);
			// Nothing has read the Z.ai account's usage yet.
			expect(holds.zai).toEqual([
				{
					axis: "weekly",
					family: null,
					reason: "usage_unknown",
					ceilingPct: 60,
					utilizationPct: null,
					resetAt: null,
				},
			]);
			expect(holds.codex).toEqual([]);
		} finally {
			usageCache.delete("claude");
		}
	});
	it("holds an untracked account on a ceiling left behind, but not on a window it lacks", async () => {
		await db.setAccountUsageCeilings("codex-custom", {
			fiveHourPct: 40,
			weeklyPct: 40,
		});
		const config = {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getPayloadRetentionMs: () => 24 * HOUR,
		} as unknown as Config;
		const list = (await (
			await createAccountsListHandler(db, config)()
		).json()) as AccountResponse[];
		const account = list.find((a) => a.id === "codex-custom");
		expect(account?.usageCeilingCapabilities).toEqual({
			fiveHour: false,
			weekly: false,
			usageTracked: false,
		});
		expect(account?.usageCeilingHolds).toEqual([
			{
				axis: "weekly",
				family: null,
				reason: "usage_unknown",
				ceilingPct: 40,
				utilizationPct: null,
				resetAt: null,
			},
		]);
	});
});
