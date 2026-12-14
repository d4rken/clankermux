/**
 * Usage ceilings across alias stages: a scoped (per-family) ceiling holds one
 * target on an account and leaves its other targets to serve, whether the gate
 * or the send finds it.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, it, mock } from "bun:test";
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
	for (const db of dbs.splice(0)) db.close();
	for (const id of seeded.splice(0)) usageCache.delete(id);
});

/** One account serving both targets: Fable first, Sonnet as fallback. */
async function setup(account: Account) {
	const db = new Database(":memory:");
	dbs.push(db);
	ensureSchema(db);
	const adapter = new BunSqlAdapter(db);
	const routing = new RoutingRepository(adapter);
	const modelAliases = new ModelAliasRepository(adapter);
	db.run("INSERT INTO accounts(id,name,provider,created_at) VALUES(?,?,?,0)", [
		account.id,
		account.name,
		account.provider,
	]);
	const alias: ModelAlias = {
		id: "alias:best",
		displayName: "Best model",
		revision: 0,
		targets: [
			{ model: FABLE, accountIds: [account.id] },
			{ model: SONNET, accountIds: [account.id] },
		],
	};
	await modelAliases.save(alias);
	const ctx = makeContext([account]);
	Object.assign(ctx.dbOps, { routing, modelAliases });
	ctx.modelPermissions = new AccountModelPermissionService({
		repository: routing,
		listAccounts: async () => [account],
		getAccessToken: async () => "token",
		fetchImpl: mockFetch(async () => Response.json({ data: [] })),
	});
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

function upstream() {
	const models: string[] = [];
	globalThis.fetch = mockFetch(async (input) => {
		if (!(input instanceof Request) || !input.url.includes(".test"))
			return new Response("unavailable", { status: 503 });
		const model = (await input.clone().json()).model;
		models.push(model);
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
