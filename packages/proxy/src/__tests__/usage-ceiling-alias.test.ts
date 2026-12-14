/**
 * Usage ceilings across alias stages: a scoped (per-family) ceiling holds one
 * target on an account and leaves its other targets to serve, whether the gate
 * or the send finds it.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, mock } from "bun:test";
import {
	BunSqlAdapter,
	ensureSchema,
	ModelAliasRepository,
	RoutingRepository,
} from "@clankermux/database";
import { usageCache } from "@clankermux/providers";
import { mockFetch } from "@clankermux/test-support";
import type { Account, ModelAlias } from "@clankermux/types";
import {
	AccountModelPermissionService,
	modelPermissionScope,
} from "../account-model-permissions";
import {
	clearAnthropicBurstThrottle,
	markAnthropicBurstThrottle,
} from "../handlers/burst-cooldown";
import { resetRateLimitProbeGatesForTests } from "../handlers/rate-limit-cooldown";
import { clearAliasAffinity } from "../model-alias-routing";
import { handleProxy } from "../proxy";
import { makeAccount, makeContext } from "./fixtures/proxy-terminal-harness";
import { asClaudeCodeClient } from "./fixtures/routing-harness";

const FABLE = "claude-fable-5";
const SONNET = "claude-sonnet-4-5";
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const originalFetch = globalThis.fetch;
const dbs: Database[] = [];
const seeded: string[] = [];
afterEach(() => {
	globalThis.fetch = originalFetch;
	clearAliasAffinity();
	clearAnthropicBurstThrottle();
	resetRateLimitProbeGatesForTests();
	for (const db of dbs.splice(0)) db.close();
	for (const id of seeded.splice(0)) usageCache.delete(id);
});

/** One account serving both targets: Fable first, Sonnet as fallback. */
async function setup(account: Account) {
	return setupPool(
		[account],
		[
			{ model: FABLE, accountIds: [account.id] },
			{ model: SONNET, accountIds: [account.id] },
		],
	);
}

/** `accounts` serving the alias's targets, in order. */
async function setupPool(accounts: Account[], targets: ModelAlias["targets"]) {
	const db = new Database(":memory:");
	dbs.push(db);
	ensureSchema(db);
	const adapter = new BunSqlAdapter(db);
	const routing = new RoutingRepository(adapter);
	const modelAliases = new ModelAliasRepository(adapter);
	for (const account of accounts)
		db.run(
			"INSERT INTO accounts(id,name,provider,created_at) VALUES(?,?,?,0)",
			[account.id, account.name, account.provider],
		);
	await modelAliases.save({
		id: "alias:best",
		displayName: "Best model",
		revision: 0,
		targets,
	});
	const ctx = makeContext(accounts);
	Object.assign(ctx.dbOps, { routing, modelAliases });
	ctx.modelPermissions = new AccountModelPermissionService({
		repository: routing,
		listAccounts: async () => accounts,
		getAccessToken: async () => "token",
		fetchImpl: mockFetch(async () => Response.json({ data: [] })),
	});
	for (const account of accounts)
		await routing.setManualModels(account.id, modelPermissionScope(account), [
			FABLE,
			SONNET,
		]);
	return ctx;
}

/** Account-wide windows well under the ceiling, Fable's weekly window over it. */
function seedFableOverCeiling(accountId: string) {
	seeded.push(accountId);
	usageCache.set(accountId, {
		five_hour: { utilization: 10, resets_at: iso(Date.now() + 2 * HOUR) },
		seven_day: { utilization: 40, resets_at: iso(Date.now() + 90 * HOUR) },
		limits: [
			{
				kind: "weekly_scoped",
				group: "weekly",
				percent: 85,
				resets_at: iso(Date.now() + 90 * HOUR),
				scope: { model: { id: null, display_name: "Fable" } },
				is_active: true,
			},
		],
	} as never);
}

function upstream(answer?: (request: Request) => Response | null): string[] {
	const models: string[] = [];
	globalThis.fetch = mockFetch(async (input) => {
		if (!(input instanceof Request) || !input.url.includes(".test"))
			return new Response("unavailable", { status: 503 });
		const model = (await input.clone().json()).model;
		models.push(model);
		const answered = answer?.(input);
		if (answered) return answered;
		return Response.json({
			id: "msg-test",
			type: "message",
			role: "assistant",
			model,
			content: [{ type: "text", text: "hello" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 2, output_tokens: 1 },
		});
	});
	return models;
}

async function run(ctx: ReturnType<typeof makeContext>) {
	const req = new Request("https://proxy.test/v1/messages", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: "alias:best",
			max_tokens: 32,
			messages: [{ role: "user", content: "hello" }],
		}),
	});
	const response = await handleProxy(
		req,
		new URL(req.url),
		ctx,
		asClaudeCodeClient(ctx, req),
	);
	await response.clone().text();
	return response;
}

it("falls back to another family on the same account when the gate holds the first", async () => {
	const account = makeAccount({
		id: "ceiling-alias-gate",
		custom_endpoint: "https://upstream-0.test",
		usage_ceiling_weekly_pct: 80,
	});
	seedFableOverCeiling(account.id);
	const ctx = await setup(account);
	const models = upstream();

	expect((await run(ctx)).status).toBe(200);
	expect(models).toEqual([SONNET]);
});

it("falls back to another family on the same account when the send refuses the first", async () => {
	const account = makeAccount({
		id: "ceiling-alias-send",
		custom_endpoint: "https://upstream-0.test",
	});
	seedFableOverCeiling(account.id);
	const ctx = await setup(account);
	// Selection reads no ceiling; the send re-reads one.
	(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
		async (id: string) =>
			id === account.id ? { ...account, usage_ceiling_weekly_pct: 80 } : null,
	);
	const models = upstream();

	const response = await run(ctx);
	expect(response.status).toBe(200);
	expect(models).toEqual([SONNET]);
	// The refused Fable attempt sent nothing, so the Sonnet send is the
	// alias's first dispatched attempt.
	const calls = ctx.recorder.recordSynthetic.mock.calls as unknown[][];
	expect(calls).toHaveLength(0);
});

it("answers the ceiling 429 when an account-wide ceiling holds every target", async () => {
	const account = makeAccount({
		id: "ceiling-alias-all",
		name: "Owner",
		custom_endpoint: "https://upstream-0.test",
		usage_ceiling_weekly_pct: 30,
	});
	seedFableOverCeiling(account.id);
	const ctx = await setup(account);
	const models = upstream();

	const response = await run(ctx);
	expect(response.status).toBe(429);
	expect(response.headers.get("x-clankermux-pool-status")).toBe(
		"usage-ceiling",
	);
	expect(models).toEqual([]);
	const calls = ctx.recorder.recordSynthetic.mock.calls as unknown[][];
	expect(calls.map((c) => c[2])).toEqual(["usage_ceiling"]);
});

function labels(ctx: ReturnType<typeof makeContext>): string[] {
	return (ctx.recorder.recordSynthetic.mock.calls as unknown[][]).map(
		(call) => call[2] as string,
	);
}

function failoverAttempts(ctx: ReturnType<typeof makeContext>): number[] {
	return (ctx.recorder.recordSynthetic.mock.calls as unknown[][]).map(
		(call) => (call[0] as { failoverAttempts: number }).failoverAttempts,
	);
}

/** An account whose account-wide weekly window is over its ceiling. */
function heldAccount(id: string, host: string): Account {
	const account = makeAccount({
		id,
		name: "Owner",
		custom_endpoint: `https://${host}.test`,
		usage_ceiling_weekly_pct: 30,
	});
	seedFableOverCeiling(account.id);
	return account;
}

type AliasCeilingBody = {
	error: {
		earliest_known_reset_at: string | null;
		excluded_accounts: Array<{ name: string; recovers_at: string | null }>;
	};
};

describe("the alias terminal with usage ceilings and other stops", () => {
	it("answers 503, not the ceiling 429, when another target's account is only cooling", async () => {
		const held = heldAccount("alias-held-a", "upstream-0");
		const cooling = makeAccount({
			id: "alias-cooling-a",
			name: "Cooling",
			custom_endpoint: "https://upstream-1.test",
			rate_limited_until: Date.now() + 10 * 60_000,
		});
		const ctx = await setupPool(
			[held, cooling],
			[
				{ model: FABLE, accountIds: [held.id] },
				{ model: SONNET, accountIds: [cooling.id] },
			],
		);
		const models = upstream();

		const response = await run(ctx);
		expect(models).toEqual([]);
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("30");
		expect(labels(ctx)).toEqual(["alias_targets_unavailable"]);
	});

	it("keeps the real failure's terminal beside a ceiling-held target", async () => {
		const held = heldAccount("alias-held-b", "upstream-0");
		const failing = makeAccount({
			id: "alias-failing-b",
			name: "Failing",
			custom_endpoint: "https://upstream-1.test",
		});
		const ctx = await setupPool(
			[held, failing],
			[
				{ model: FABLE, accountIds: [held.id] },
				{ model: SONNET, accountIds: [failing.id] },
			],
		);
		const models = upstream(() =>
			Response.json(
				{
					type: "error",
					error: { type: "authentication_error", message: "bad key" },
				},
				{ status: 401 },
			),
		);

		const response = await run(ctx);
		expect(models).toEqual([SONNET]);
		expect(response.status).not.toBe(429);
		expect(response.headers.get("x-clankermux-pool-status")).not.toBe(
			"usage-ceiling",
		);
		expect(labels(ctx)).not.toContain("usage_ceiling");
	});

	for (const order of [
		[FABLE, SONNET],
		[SONNET, FABLE],
	] as const) {
		it(`recovers with the earlier family when one account is held for both (${order.join(" then ")})`, async () => {
			const account = makeAccount({
				id: `alias-two-families-${order[0]}`,
				name: "Owner",
				custom_endpoint: "https://upstream-0.test",
				usage_ceiling_weekly_pct: 80,
			});
			const fableReset = Date.now() + 90 * HOUR;
			const sonnetReset = Date.now() + 40 * HOUR;
			seeded.push(account.id);
			const scoped = (name: string, resetMs: number) => ({
				kind: "weekly_scoped",
				group: "weekly",
				percent: 85,
				resets_at: iso(resetMs),
				scope: { model: { id: null, display_name: name } },
				is_active: true,
			});
			usageCache.set(account.id, {
				five_hour: { utilization: 10, resets_at: iso(Date.now() + 2 * HOUR) },
				seven_day: { utilization: 40, resets_at: iso(Date.now() + 90 * HOUR) },
				limits: [scoped("Fable", fableReset), scoped("Sonnet", sonnetReset)],
			} as never);
			const ctx = await setupPool(
				[account],
				order.map((model) => ({ model, accountIds: [account.id] })),
			);
			const models = upstream();

			const response = await run(ctx);
			expect(models).toEqual([]);
			expect(response.status).toBe(429);
			const body = (await response.json()) as AliasCeilingBody;
			expect(body.error.earliest_known_reset_at).toBe(iso(sonnetReset));
			expect(body.error.excluded_accounts).toEqual([
				expect.objectContaining({
					name: "Owner",
					recovers_at: iso(sonnetReset),
				}),
			]);
			expect(labels(ctx)).toEqual(["usage_ceiling"]);
		});
	}

	for (const order of [
		[FABLE, SONNET],
		[SONNET, FABLE],
	] as const) {
		it(`lists every scoped window of one family when one account is held for both (${order.join(" then ")})`, async () => {
			const account = makeAccount({
				id: `alias-two-windows-${order[0]}`,
				name: "Owner",
				custom_endpoint: "https://upstream-0.test",
				usage_ceiling_weekly_pct: 80,
			});
			const fableReset = Date.now() + 90 * HOUR;
			const mythosReset = Date.now() + 120 * HOUR;
			const sonnetReset = Date.now() + 40 * HOUR;
			seeded.push(account.id);
			const scoped = (name: string, percent: number, resetMs: number) => ({
				kind: "weekly_scoped",
				group: "weekly",
				percent,
				resets_at: iso(resetMs),
				scope: { model: { id: null, display_name: name } },
				is_active: true,
			});
			usageCache.set(account.id, {
				five_hour: { utilization: 10, resets_at: iso(Date.now() + 2 * HOUR) },
				seven_day: { utilization: 40, resets_at: iso(Date.now() + 90 * HOUR) },
				limits: [
					scoped("Sonnet", 85, sonnetReset),
					scoped("Fable", 85, fableReset),
					scoped("Mythos", 92, mythosReset),
				],
			} as never);
			const ctx = await setupPool(
				[account],
				order.map((model) => ({ model, accountIds: [account.id] })),
			);
			const models = upstream();

			const response = await run(ctx);
			expect(models).toEqual([]);
			expect(response.status).toBe(429);
			const body = (await response.json()) as {
				error: {
					earliest_known_reset_at: string | null;
					excluded_accounts: Array<{
						recovers_at: string | null;
						blockers: Array<{
							axis: string;
							family: string | null;
							utilization_pct: number | null;
							resets_at: string | null;
						}>;
					}>;
				};
			};
			expect(body.error.earliest_known_reset_at).toBe(iso(sonnetReset));
			expect(body.error.excluded_accounts).toHaveLength(1);
			const [owner] = body.error.excluded_accounts;
			expect(owner?.recovers_at).toBe(iso(sonnetReset));
			const shown = (owner?.blockers ?? []).map(
				(b) => `${b.family}:${b.utilization_pct}:${b.resets_at}`,
			);
			expect(shown.sort()).toEqual(
				[
					`fable:85:${iso(fableReset)}`,
					`fable:92:${iso(mythosReset)}`,
					`sonnet:85:${iso(sonnetReset)}`,
				].sort(),
			);
		});
	}

	it("counts only the pinned account, not a cooling one outside the pin", async () => {
		const held = heldAccount("alias-held-pinned", "upstream-0");
		const cooling = makeAccount({
			id: "alias-cooling-unpinned",
			name: "Cooling",
			custom_endpoint: "https://upstream-1.test",
			rate_limited_until: Date.now() + 10 * 60_000,
		});
		const ctx = await setupPool(
			[held, cooling],
			[
				{ model: FABLE, accountIds: [held.id, cooling.id] },
				{ model: SONNET, accountIds: [held.id, cooling.id] },
			],
		);
		(ctx.dbOps as unknown as Record<string, unknown>).getApiKeyPin = mock(
			async () => ({
				pinnedAccountId: held.id,
				pinnedProviders: null,
				malformed: false,
			}),
		);
		const models = upstream();

		const response = await run(ctx);
		expect(models).toEqual([]);
		expect(response.status).toBe(429);
		expect(response.headers.get("x-clankermux-pool-status")).toBe(
			"usage-ceiling",
		);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
		expect(failoverAttempts(ctx)).toEqual([0]);
	});

	it("does not suppress an OAuth sibling behind the burst marker for an attempt the ceiling refused unsent", async () => {
		const oauth = (id: string, token: string) =>
			makeAccount({
				id,
				name: id,
				api_key: null,
				refresh_token: `rt-${id}`,
				access_token: token,
				expires_at: Date.now() + 8 * HOUR,
			});
		const first = oauth("alias-oauth-first", "at-first");
		const second = oauth("alias-oauth-second", "at-second");
		seeded.push(first.id);
		usageCache.set(first.id, {
			five_hour: { utilization: 70, resets_at: iso(Date.now() + 2 * HOUR) },
			seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
		} as never);
		const ctx = await setupPool(
			[first, second],
			[{ model: FABLE, accountIds: [first.id, second.id] }],
		);
		// Selection reads no ceiling on the first account; its send does.
		(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
			async (id: string) =>
				id === first.id
					? { ...first, usage_ceiling_5h_pct: 60 }
					: id === second.id
						? second
						: null,
		);
		markAnthropicBurstThrottle();
		const sentWith: string[] = [];
		globalThis.fetch = mockFetch(async (input) => {
			if (!(input instanceof Request) || !input.url.includes("anthropic.com"))
				return new Response("unavailable", { status: 503 });
			sentWith.push(input.headers.get("authorization") ?? "");
			return Response.json({
				id: "msg-test",
				type: "message",
				role: "assistant",
				model: FABLE,
				content: [{ type: "text", text: "hello" }],
				stop_reason: "end_turn",
				usage: { input_tokens: 2, output_tokens: 1 },
			});
		});

		const response = await run(ctx);
		expect(response.status).toBe(200);
		expect(sentWith).toEqual(["Bearer at-second"]);
	});

	it("keeps the attempt of a send that was answered when the ceiling refuses its retry", async () => {
		const account = makeAccount({
			id: "alias-oauth-stale",
			name: "Owner",
			api_key: null,
			refresh_token: "refresh-old",
			access_token: "stale-token",
			expires_at: Date.now() + 8 * HOUR,
		});
		seeded.push(account.id);
		usageCache.set(account.id, {
			five_hour: { utilization: 70, resets_at: iso(Date.now() + 2 * HOUR) },
			seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
		} as never);
		const ctx = await setupPool(
			[account],
			[
				{ model: FABLE, accountIds: [account.id] },
				{ model: SONNET, accountIds: [account.id] },
			],
		);
		Object.assign(ctx.dbOps, {
			updateAccountTokens: mock(async () => true),
			pauseAccountIfActive: mock(async () => false),
		});
		const sentWith: string[] = [];
		let refreshes = 0;
		globalThis.fetch = mockFetch(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("/v1/oauth/token")) {
				refreshes++;
				return Response.json({
					access_token: "fresh-token",
					expires_in: 3600,
					refresh_token: "refresh-new",
				});
			}
			if (!(input instanceof Request) || !url.includes("anthropic.com"))
				return new Response("unavailable", { status: 503 });
			sentWith.push(input.headers.get("authorization") ?? "");
			// The owner's use reaches the 5h ceiling with this send.
			account.usage_ceiling_5h_pct = 60;
			return Response.json(
				{
					type: "error",
					error: { type: "authentication_error", message: "stale token" },
				},
				{ status: 401 },
			);
		});

		const response = await run(ctx);
		expect(refreshes).toBe(1);
		expect(sentWith).toEqual(["Bearer stale-token"]);
		// The 401 was sent and answered, so the ceiling 429 does not answer.
		expect(response.headers.get("x-clankermux-pool-status")).not.toBe(
			"usage-ceiling",
		);
		expect(labels(ctx)).toEqual(["alias_targets_unavailable"]);
		expect(failoverAttempts(ctx)).toEqual([1]);
	});
	it("does not fall back past a sent attempt's non-retryable failure when the ceiling refuses its retry", async () => {
		const account = makeAccount({
			id: "alias-oauth-stale-fallback",
			name: "Owner",
			api_key: null,
			refresh_token: "refresh-old",
			access_token: "stale-token",
			expires_at: Date.now() + 8 * HOUR,
		});
		const healthy = makeAccount({
			id: "alias-healthy-second-stage",
			name: "Healthy",
			custom_endpoint: "https://upstream-1.test",
		});
		seeded.push(account.id);
		usageCache.set(account.id, {
			five_hour: { utilization: 70, resets_at: iso(Date.now() + 2 * HOUR) },
			seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
		} as never);
		const ctx = await setupPool(
			[account, healthy],
			[
				{ model: FABLE, accountIds: [account.id] },
				{ model: SONNET, accountIds: [healthy.id] },
			],
		);
		Object.assign(ctx.dbOps, {
			updateAccountTokens: mock(async () => true),
			pauseAccountIfActive: mock(async () => false),
		});
		const sent: string[] = [];
		globalThis.fetch = mockFetch(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("/v1/oauth/token"))
				return Response.json({
					access_token: "fresh-token",
					expires_in: 3600,
					refresh_token: "refresh-new",
				});
			if (!(input instanceof Request))
				return new Response("unavailable", { status: 503 });
			if (url.includes("upstream-1.test")) {
				sent.push("healthy");
				return Response.json({
					id: "msg-test",
					type: "message",
					role: "assistant",
					model: SONNET,
					content: [{ type: "text", text: "hello" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 2, output_tokens: 1 },
				});
			}
			if (!url.includes("anthropic.com"))
				return new Response("unavailable", { status: 503 });
			sent.push(input.headers.get("authorization") ?? "");
			// The owner's use reaches the 5h ceiling with this send.
			account.usage_ceiling_5h_pct = 60;
			return Response.json(
				{
					type: "error",
					error: { type: "authentication_error", message: "stale token" },
				},
				{ status: 401 },
			);
		});

		const response = await run(ctx);
		// The sent attempt failed authentication, which alias fallback does
		// not advance past, so the healthy second stage is never tried.
		expect(sent).toEqual(["Bearer stale-token"]);
		expect(response.status).not.toBe(200);
		expect(response.headers.get("x-clankermux-pool-status")).not.toBe(
			"usage-ceiling",
		);
		expect(labels(ctx)).toEqual(["alias_targets_unavailable"]);
		expect(failoverAttempts(ctx)).toEqual([1]);
	});
});
