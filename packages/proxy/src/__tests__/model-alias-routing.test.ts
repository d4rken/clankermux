import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { ValidationError } from "@clankermux/core";
import {
	BunSqlAdapter,
	ensureSchema,
	ModelAliasRepository,
	RoutingRepository,
} from "@clankermux/database";
import { SessionStrategy } from "@clankermux/load-balancer";
import { getProvider, usageCache } from "@clankermux/providers";
import { mockFetch } from "@clankermux/test-support";
import type { ModelAlias } from "@clankermux/types";
import {
	AccountModelPermissionService,
	modelPermissionScope,
} from "../account-model-permissions";
import { cacheBodyStore } from "../cache-body-store";
import {
	clearAnthropicBurstThrottle,
	markAnthropicBurstThrottle,
} from "../handlers/burst-cooldown";
import { clearAliasAffinity } from "../model-alias-routing";
import {
	applyProviderOverloadCooldown,
	clearProviderOverloadCooldown,
	inspectProviderOverload,
	tryAcquireProviderOverloadProbe,
} from "../provider-overload-cooldown";
import { handleProxy } from "../proxy";
import {
	hashCreditToken,
	refusalFallbackRegistry,
} from "../refusal-fallback-registry";
import { makeAccount, makeContext } from "./fixtures/proxy-terminal-harness";
import { asClaudeCodeClient } from "./fixtures/routing-harness";

const originalFetch = globalThis.fetch;
const dbs: Database[] = [];
afterEach(() => {
	globalThis.fetch = originalFetch;
	clearAliasAffinity();
	cacheBodyStore.setEnabled(false);
	clearAnthropicBurstThrottle();
	clearProviderOverloadCooldown();
	refusalFallbackRegistry.reset();
	for (const db of dbs.splice(0)) db.close();
});
async function setup(
	providers = ["anthropic", "anthropic", "anthropic"],
	[primary, backup] = ["primary-model", "backup-model"],
) {
	const accounts = providers.map((provider, i) =>
		makeAccount({
			id: `alias-account-${i}`,
			name: `Account ${i}`,
			custom_endpoint: `https://upstream-${i}.test`,
			provider,
		}),
	);
	const db = new Database(":memory:");
	dbs.push(db);
	ensureSchema(db);
	const adapter = new BunSqlAdapter(db);
	const routing = new RoutingRepository(adapter);
	const modelAliases = new ModelAliasRepository(adapter);
	for (const a of accounts)
		db.run(
			"INSERT INTO accounts(id,name,provider,created_at) VALUES(?,?,?,0)",
			[a.id, a.name, a.provider],
		);
	const alias: ModelAlias = {
		id: "alias:good",
		displayName: "Good model",
		revision: 0,
		targets: [
			{
				model: primary,
				accountIds: accounts.slice(0, 2).map((a) => a.id),
			},
			{ model: backup, accountIds: [accounts[2].id] },
		],
	};
	await modelAliases.save(alias);
	const ctx = makeContext(accounts);
	Object.assign(ctx.dbOps, { routing, modelAliases });
	ctx.modelPermissions = new AccountModelPermissionService({
		repository: routing,
		listAccounts: async () => accounts,
		getAccessToken: async () => "token",
		fetchImpl: mockFetch(async () => Response.json({ data: [] })),
	});
	for (const a of accounts)
		await routing.setManualModels(a.id, modelPermissionScope(a), [
			primary,
			backup,
		]);
	return { ctx, accounts, routing, modelAliases };
}
function request(session?: string, extra: Record<string, unknown> = {}) {
	return new Request("https://proxy.test/v1/messages", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(session ? { "x-claude-code-session-id": session } : {}),
		},
		body: JSON.stringify({
			model: "alias:good",
			max_tokens: 32,
			messages: [{ role: "user", content: "hello" }],
			...extra,
		}),
	});
}
function success(model: string) {
	return Response.json({
		id: "msg-test",
		type: "message",
		role: "assistant",
		model,
		content: [{ type: "text", text: "hello" }],
		stop_reason: "end_turn",
		usage: { input_tokens: 2, output_tokens: 1 },
	});
}
function upstream(handler: (model: string, url: string) => Response) {
	const seen: Array<{ model: string; url: string }> = [];
	globalThis.fetch = mockFetch(async (input) => {
		if (!(input instanceof Request) || !input.url.includes(".test"))
			return new Response("unavailable", { status: 503 });
		const model = (await input.clone().json()).model;
		seen.push({ model, url: input.url });
		return handler(model, input.url);
	});
	return seen;
}
async function run(ctx: ReturnType<typeof makeContext>, req = request()) {
	const response = await handleProxy(
		req,
		new URL(req.url),
		ctx,
		asClaudeCodeClient(ctx, req),
	);
	await response.clone().text();
	return response;
}
it("exhausts all primary accounts before sending the fallback and audits the reason", async () => {
	const { ctx, routing } = await setup();
	const seen = upstream((model) =>
		model === "primary-model"
			? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
			: success(model),
	);
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual([
		"primary-model",
		"primary-model",
		"backup-model",
	]);
	const rows = await ctx.dbOps.getAllAccounts();
	expect(rows).toHaveLength(3);
	const db = dbs.at(-1);
	if (!db) throw new Error("missing database");
	const attempts = db
		.query("SELECT request_id FROM routing_attempts LIMIT 1")
		.get() as { request_id: string };
	const audit = await routing.listAttempts(attempts.request_id);
	expect(audit.map((a) => a.outgoing_model)).toEqual([
		"primary-model",
		"primary-model",
		"backup-model",
	]);
	expect(JSON.parse(audit.at(-1)?.route_snapshot ?? "{}").alias).toMatchObject({
		id: "alias:good",
		targetIndex: 1,
		reason: "quota_exhausted",
	});
});
it("stamps each alias stage's upstream model for affinity, never the reported one", async () => {
	const { ctx } = await setup(undefined, ["Primary-Model", "backup-model"]);
	const stamped: Array<string | null | undefined> = [];
	const select = ctx.strategy.select.bind(ctx.strategy);
	ctx.strategy.select = (accounts, meta) => {
		stamped.push(meta.affinityModel);
		return select(accounts, meta);
	};
	const seen = upstream((model) =>
		model === "Primary-Model"
			? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
			: success("upstream-relabelled-model"),
	);
	expect((await run(ctx, request("conversation-one"))).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual([
		"Primary-Model",
		"Primary-Model",
		"backup-model",
	]);
	expect(stamped).toEqual(["primary-model", "backup-model"]);
});
it("stamps the literal routing target for affinity", async () => {
	const { ctx, routing } = await setup();
	await routing.saveRule({
		id: "override",
		name: "override",
		enabled: true,
		position: 0,
		match_api_key_id: null,
		match_model_kind: "exact",
		match_model_value: "alias:good",
		pool_kind: "accounts",
		pool_account_ids: ["alias-account-0"],
		pool_provider: null,
		target_kind: "literal",
		target_model: "backup-model",
	});
	const stamped: Array<string | null | undefined> = [];
	const select = ctx.strategy.select.bind(ctx.strategy);
	ctx.strategy.select = (accounts, meta) => {
		stamped.push(meta.affinityModel);
		return select(accounts, meta);
	};
	upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(200);
	expect(stamped).toEqual(["backup-model"]);
});
it("skips a primary pool already cooling down", async () => {
	const { ctx, accounts } = await setup();
	for (const a of accounts.slice(0, 2))
		a.rate_limited_until = Date.now() + 60000;
	const seen = upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["backup-model"]);
});
it.each([400, 403])("does not switch models after HTTP %s", async (status) => {
	const { ctx } = await setup();
	const seen = upstream(() =>
		Response.json(
			{ error: { type: "invalid_request_error", message: "request rejected" } },
			{ status },
		),
	);
	expect((await run(ctx)).status).toBe(status);
	expect(seen.every((s) => s.model === "primary-model")).toBe(true);
});
it("does not fall back after every primary account rejects authentication", async () => {
	const { ctx } = await setup();
	const seen = upstream(() =>
		Response.json({ error: { type: "authentication_error" } }, { status: 401 }),
	);
	const response = await run(ctx);
	expect(response.status).toBe(503);
	expect(seen.every((s) => s.model === "primary-model")).toBe(true);
});
it("does not treat a successful refusal as unavailability", async () => {
	const { ctx } = await setup();
	const seen = upstream((model) =>
		Response.json({
			id: "msg",
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: "refusal",
			usage: { input_tokens: 1, output_tokens: 0 },
		}),
	);
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["primary-model"]);
});
it("preserves literal routing precedence over the alias registry", async () => {
	const { ctx, routing } = await setup();
	await routing.saveRule({
		id: "override",
		name: "override",
		enabled: true,
		position: 0,
		match_api_key_id: null,
		match_model_kind: "exact",
		match_model_value: "alias:good",
		pool_kind: "accounts",
		pool_account_ids: ["alias-account-0"],
		pool_provider: null,
		target_kind: "literal",
		target_model: "primary-model",
	});
	const seen = upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["primary-model"]);
});
it("does not escape an explicit account header during fallback", async () => {
	const { ctx, accounts } = await setup();
	accounts[0].rate_limited_until = Date.now() + 60000;
	const req = request();
	req.headers.set("x-clankermux-account-id", accounts[0].id);
	const seen = upstream((model) => success(model));
	expect((await run(ctx, req)).status).toBe(503);
	expect(seen).toEqual([]);
});

it("keeps a successful fallback for the conversation after primary capacity returns", async () => {
	const { ctx, accounts } = await setup();
	for (const a of accounts.slice(0, 2))
		a.rate_limited_until = Date.now() + 60000;
	const seen = upstream((model) => success(model));
	expect((await run(ctx, request("conversation-one"))).status).toBe(200);
	for (const a of accounts) a.rate_limited_until = null;
	expect((await run(ctx, request("conversation-one"))).status).toBe(200);
	expect((await run(ctx, request("conversation-two"))).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual([
		"backup-model",
		"backup-model",
		"primary-model",
	]);
});
it("keeps a conversation on the account it moved to when the pinned one was held in reserve", async () => {
	const { ctx, accounts } = await setup();
	ctx.strategy = new SessionStrategy() as never;
	const seedWeekly = (accountId: string, weekly: number) =>
		usageCache.set(accountId, {
			five_hour: {
				utilization: 0,
				resets_at: new Date(Date.now() + 4 * 3_600_000).toISOString(),
			},
			seven_day: {
				utilization: weekly,
				resets_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
			},
		} as never);
	try {
		seedWeekly(accounts[0].id, 95);
		seedWeekly(accounts[1].id, 20);
		const seen = upstream((model) => success(model));
		expect((await run(ctx, request("conversation-one"))).status).toBe(200);
		// The reserve lifts; the conversation stays where its cache is.
		seedWeekly(accounts[0].id, 10);
		expect((await run(ctx, request("conversation-one"))).status).toBe(200);
		expect(seen.map((s) => s.url)).toEqual([
			"https://upstream-1.test/v1/messages",
			"https://upstream-1.test/v1/messages",
		]);
	} finally {
		for (const a of accounts) usageCache.delete(a.id);
	}
});
it("sends a fallback-credit retry to the issuing account within its stage", async () => {
	const { ctx, accounts } = await setup();
	const seen = upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(200);
	refusalFallbackRegistry.noteRefusal(hashCreditToken("fbc_alias_credit"), {
		model: "primary-model",
		category: "cyber",
		at: Date.now(),
		accountId: accounts[1].id,
		identityExternalId: null,
	});
	const retry = request(undefined, {
		fallback_credit_token: "fbc_alias_credit",
	});
	expect((await run(ctx, retry)).status).toBe(200);
	expect(seen.map((s) => s.url)).toEqual([
		"https://upstream-0.test/v1/messages",
		"https://upstream-1.test/v1/messages",
	]);
});
it("invalidates conversation target preference when the alias is edited", async () => {
	const { ctx, accounts, modelAliases } = await setup();
	for (const a of accounts.slice(0, 2))
		a.rate_limited_until = Date.now() + 60000;
	const seen = upstream((model) => success(model));
	await run(ctx, request("conversation"));
	for (const a of accounts) a.rate_limited_until = null;
	await modelAliases.save({
		...((await modelAliases.get("alias:good")) ??
			(() => {
				throw new Error("missing alias");
			})()),
		displayName: "Updated",
	});
	await run(ctx, request("conversation"));
	expect(seen.map((s) => s.model)).toEqual(["backup-model", "primary-model"]);
});
it("does not retry another model after a streaming response begins", async () => {
	const { ctx } = await setup();
	const seen = upstream(
		() =>
			new Response(
				'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","type":"message","role":"assistant","model":"primary-model","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"interrupted"}}\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	const response = await run(ctx, request(undefined, { stream: true }));
	expect(response.status).toBe(200);
	expect(await response.text()).toContain("partial");
	expect(seen.map((s) => s.model)).toEqual(["primary-model"]);
});
it("falls back on transient upstream server errors", async () => {
	const { ctx } = await setup();
	const seen = upstream((model) =>
		model === "primary-model"
			? new Response("temporarily unavailable", { status: 503 })
			: success(model),
	);
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual([
		"primary-model",
		"primary-model",
		"backup-model",
	]);
});
it("keeps a frozen alias plan when configuration changes during an attempt", async () => {
	const { ctx, modelAliases } = await setup();
	const seen: string[] = [];
	globalThis.fetch = mockFetch(async (input) => {
		if (!(input instanceof Request) || !input.url.includes(".test"))
			return new Response("unavailable", { status: 503 });
		const model = (await input.clone().json()).model;
		seen.push(model);
		if (seen.length === 1)
			await modelAliases.save({
				...((await modelAliases.get("alias:good")) ??
					(() => {
						throw new Error("missing alias");
					})()),
				targets: [{ model: "unauthorized-new-model", accountIds: null }],
			});
		return model === "primary-model"
			? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
			: success(model);
	});
	expect((await run(ctx)).status).toBe(200);
	expect(seen).toEqual(["primary-model", "primary-model", "backup-model"]);
});

it("does not let an unavailable fallback permission block a healthy preferred target", async () => {
	const { ctx, accounts, routing } = await setup();
	await routing.setManualModels(
		accounts[2].id,
		modelPermissionScope(accounts[2]),
		[],
		true,
	);
	const seen = upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["primary-model"]);
});

it("reprobes the primary target during a known provider-wide burst", async () => {
	const { ctx, accounts } = await setup();
	for (const a of accounts.slice(0, 2)) a.refresh_token = "test-oauth";
	markAnthropicBurstThrottle();
	const seen = upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["primary-model"]);
});
it("does not mistake missing account credentials for a network outage", async () => {
	const { ctx, accounts, routing } = await setup();
	for (const a of accounts.slice(0, 2)) {
		a.provider = "anthropic-compatible";
		a.api_key = null;
		await routing.setManualModels(a.id, modelPermissionScope(a), [
			"primary-model",
		]);
	}
	const seen = upstream((model) => success(model));
	expect((await run(ctx)).status).toBe(503);
	expect(seen).toEqual([]);
});

it("suppresses OAuth sibling diversion after a burst reprobe fails", async () => {
	const { ctx, accounts } = await setup();
	for (const a of accounts.slice(0, 2)) a.refresh_token = "test-oauth";
	markAnthropicBurstThrottle();
	const seen = upstream((model) =>
		model === "primary-model"
			? new Response("still unavailable", { status: 503 })
			: success(model),
	);
	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["primary-model", "backup-model"]);
});

it("does not count a target refused at overload probe admission as a failover", async () => {
	const { ctx, accounts, modelAliases } = await setup(undefined, [
		"claude-haiku-4-5",
		"claude-sonnet-4-5",
	]);
	const alias = await modelAliases.get("alias:good");
	if (!alias) throw new Error("missing alias");
	await modelAliases.save({
		...alias,
		targets: [
			{ model: "claude-haiku-4-5", accountIds: [accounts[0].id] },
			{ model: "claude-sonnet-4-5", accountIds: [accounts[2].id] },
		],
	});
	// A half-open Haiku bucket whose probe another holder keeps.
	applyProviderOverloadCooldown(
		"anthropic",
		Date.now() + 5,
		"claude-haiku-4-5",
	);
	await Bun.sleep(15);
	expect(inspectProviderOverload("anthropic", "claude-haiku-4-5").state).toBe(
		"half-open",
	);
	const probe = tryAcquireProviderOverloadProbe(
		"anthropic",
		"claude-haiku-4-5",
	);
	expect(probe.admitted).toBe(true);
	const seen = upstream((model) => success(model));

	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["claude-sonnet-4-5"]);
	const begin = ctx.recorder.begin.mock.calls as unknown[][];
	expect(begin).toHaveLength(1);
	expect(begin[0][0]).toMatchObject({
		accountId: accounts[2].id,
		failoverAttempts: 0,
	});
});

it("does not burst-suppress an OAuth sibling behind a target refused at overload probe admission", async () => {
	const { ctx, accounts, modelAliases } = await setup(undefined, [
		"claude-haiku-4-5",
		"claude-sonnet-4-5",
	]);
	accounts[0].refresh_token = "test-oauth";
	accounts[2].refresh_token = "test-oauth";
	const alias = await modelAliases.get("alias:good");
	if (!alias) throw new Error("missing alias");
	await modelAliases.save({
		...alias,
		targets: [
			{ model: "claude-haiku-4-5", accountIds: [accounts[0].id] },
			{ model: "claude-sonnet-4-5", accountIds: [accounts[2].id] },
		],
	});
	applyProviderOverloadCooldown(
		"anthropic",
		Date.now() + 5,
		"claude-haiku-4-5",
	);
	await Bun.sleep(15);
	expect(
		tryAcquireProviderOverloadProbe("anthropic", "claude-haiku-4-5").admitted,
	).toBe(true);
	markAnthropicBurstThrottle();
	const seen = upstream((model) => success(model));

	expect((await run(ctx)).status).toBe(200);
	expect(seen.map((s) => s.model)).toEqual(["claude-sonnet-4-5"]);
});

it("preserves the upstream error when remaining alias targets share the burst throttle", async () => {
	const { ctx, accounts } = await setup();
	for (const a of accounts) a.refresh_token = "test-oauth";
	markAnthropicBurstThrottle();
	const seen = upstream(
		() => new Response("upstream temporarily unavailable", { status: 503 }),
	);
	const response = await run(ctx);
	expect(response.status).toBe(503);
	expect(await response.text()).toBe("upstream temporarily unavailable");
	expect(seen.map((s) => s.model)).toEqual(["primary-model"]);
});

it("preserves the final error with a burst-suppressed trailing account", async () => {
	const { ctx, accounts, modelAliases } = await setup();
	accounts[0].refresh_token = "test-oauth";
	accounts[2].refresh_token = "test-oauth";
	const alias = await modelAliases.get("alias:good");
	if (!alias) throw new Error("missing alias");
	await modelAliases.save({
		...alias,
		targets: [
			{ model: "primary-model", accountIds: [accounts[0].id] },
			{ model: "backup-model", accountIds: [accounts[1].id, accounts[2].id] },
		],
	});
	markAnthropicBurstThrottle();
	const seen = upstream((model) => new Response(model, { status: 503 }));
	const response = await run(ctx);
	expect(response.status).toBe(503);
	expect(await response.text()).toBe("backup-model");
	expect(seen.map((s) => s.model)).toEqual(["primary-model", "backup-model"]);
});

it("cleans staged bodies and audits the rejected fallback target", async () => {
	const { ctx, accounts, routing } = await setup();
	await routing.setManualModels(
		accounts[2].id,
		modelPermissionScope(accounts[2]),
		[],
		true,
	);
	cacheBodyStore.setEnabled(true);
	let stagedDuringAttempt = false;
	const seen = upstream(() => {
		stagedDuringAttempt ||= cacheBodyStore.getStagingSize() > 0;
		return new Response("temporarily unavailable", { status: 503 });
	});
	const response = await run(
		ctx,
		request(undefined, {
			system: [
				{
					type: "text",
					text: "cached instructions",
					cache_control: { type: "ephemeral" },
				},
			],
		}),
	);
	// The rejected fallback is not a target: the last primary failure is the answer.
	expect(response.status).toBe(503);
	expect(await response.text()).toBe("temporarily unavailable");
	expect(stagedDuringAttempt).toBe(true);
	expect(cacheBodyStore.getStagingSize()).toBe(0);
	expect(seen.map((s) => s.model)).toEqual(["primary-model", "primary-model"]);
	const audit = await auditOf(routing);
	expect(audit.map((a) => a.kind)).toEqual([
		"upstream_send",
		"upstream_send",
		"local_reject",
	]);
	const rejected = audit[2];
	expect(rejected).toMatchObject({ status: 403, account_id: null });
	expect(rejected.error).toContain('"backup-model"');
	expect(JSON.parse(rejected.route_snapshot ?? "{}").alias).toMatchObject({
		id: "alias:good",
		targetIndex: 1,
	});
});

async function auditOf(routing: RoutingRepository) {
	const db = dbs.at(-1);
	if (!db) throw new Error("missing database");
	const row = db
		.query("SELECT request_id FROM routing_attempts LIMIT 1")
		.get() as { request_id: string };
	return routing.listAttempts(row.request_id);
}
function aliasTargetOf(attempt: { route_snapshot?: string | null }) {
	return JSON.parse(attempt.route_snapshot ?? "{}").alias?.targetIndex;
}
describe("an alias target that cannot serve the request", () => {
	it("serves from the next target when admission rejects the first", async () => {
		const { ctx, accounts, routing } = await setup();
		for (const a of accounts.slice(0, 2))
			await routing.setManualModels(a.id, modelPermissionScope(a), [], true);
		const seen = upstream((model) => success(model));
		expect((await run(ctx)).status).toBe(200);
		expect(seen.map((s) => s.model)).toEqual(["backup-model"]);
		const audit = await auditOf(routing);
		expect(audit.map((a) => [a.kind, aliasTargetOf(a)])).toEqual([
			["local_reject", 0],
			["upstream_send", 1],
		]);
		expect(audit[0]?.status).toBe(403);
	});
	it("raises the first target's rejection when admission rejects every target", async () => {
		const { ctx, accounts, routing } = await setup();
		for (const a of accounts)
			await routing.setManualModels(a.id, modelPermissionScope(a), [], true);
		const seen = upstream((model) => success(model));
		const response = await run(ctx);
		expect(response.status).toBe(403);
		const body = (await response.json()) as { error: { message: string } };
		expect(body.error.message).toContain('"primary-model"');
		expect(seen).toEqual([]);
		const audit = await auditOf(routing);
		expect(audit.map((a) => [a.kind, aliasTargetOf(a)])).toEqual([
			["local_reject", 0],
		]);
	});
	it("passes over a rejected middle target after the first is rate limited", async () => {
		const { ctx, accounts, routing, modelAliases } = await setup();
		await modelAliases.save({
			id: "alias:good",
			displayName: "Good model",
			revision: 1,
			targets: [
				{ model: "primary-model", accountIds: [accounts[0].id] },
				{ model: "middle-model", accountIds: [accounts[1].id] },
				{ model: "backup-model", accountIds: [accounts[2].id] },
			],
		});
		await routing.setManualModels(
			accounts[1].id,
			modelPermissionScope(accounts[1]),
			[],
			true,
		);
		const seen = upstream((model) =>
			model === "primary-model"
				? Response.json(
						{ error: { type: "rate_limit_error" } },
						{ status: 429 },
					)
				: success(model),
		);
		expect((await run(ctx)).status).toBe(200);
		expect(seen.map((s) => s.model)).toEqual(["primary-model", "backup-model"]);
		const audit = await auditOf(routing);
		expect(audit.map((a) => [a.kind, aliasTargetOf(a)])).toEqual([
			["upstream_send", 0],
			["local_reject", 1],
			["upstream_send", 2],
		]);
		expect(JSON.parse(audit[2]?.route_snapshot ?? "{}").alias.reason).toBe(
			"quota_exhausted",
		);
	});
	it("does not audit a rejected target after the one that served", async () => {
		const { ctx, accounts, routing } = await setup();
		await routing.setManualModels(
			accounts[2].id,
			modelPermissionScope(accounts[2]),
			[],
			true,
		);
		upstream((model) => success(model));
		expect((await run(ctx)).status).toBe(200);
		expect((await auditOf(routing)).map((a) => a.kind)).toEqual([
			"upstream_send",
		]);
	});
	it("keeps a conversation off a held target that admission now rejects", async () => {
		const { ctx, accounts, routing } = await setup();
		for (const a of accounts.slice(0, 2))
			a.rate_limited_until = Date.now() + 60000;
		const seen = upstream((model) => success(model));
		expect((await run(ctx, request("conversation-one"))).status).toBe(200);
		for (const a of accounts) a.rate_limited_until = null;
		await routing.setManualModels(
			accounts[2].id,
			modelPermissionScope(accounts[2]),
			[],
			true,
		);
		expect((await run(ctx, request("conversation-one"))).status).toBe(200);
		expect(seen.map((s) => s.model)).toEqual(["backup-model", "primary-model"]);
	});

	// 128K window; the request below estimates at ~150K tokens.
	const tooLargeForSpark = "x".repeat(450_000);
	function large(text: string) {
		return request(undefined, { messages: [{ role: "user", content: text }] });
	}
	it("advances past a target whose window is too small for the request", async () => {
		const { ctx } = await setup(
			["codex", "codex", "anthropic"],
			["gpt-5.3-codex-spark", "backup-model"],
		);
		const seen = upstream((model) => success(model));
		expect((await run(ctx, large(tooLargeForSpark))).status).toBe(200);
		expect(seen.map((s) => s.model)).toEqual(["backup-model"]);
	});
	it("returns the context-capacity error only when every target is too small", async () => {
		const { ctx } = await setup(
			["codex", "codex", "codex"],
			["gpt-5.3-codex-spark", "gpt-5.4-mini"],
		);
		const seen = upstream((model) => success(model));
		// ~300K tokens: over both the 128K and the 272K window.
		const response = await run(ctx, large("x".repeat(900_000)));
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: {
				type: "invalid_request_error",
				message: "Request exceeds the context capacity of the alias target",
			},
		});
		expect(seen).toEqual([]);
	});
	it("reports a later target that is only cooling down as unavailable, not the request as too large", async () => {
		const { ctx, accounts } = await setup(
			["codex", "codex", "anthropic"],
			["gpt-5.3-codex-spark", "backup-model"],
		);
		accounts[2].rate_limited_until = Date.now() + 60000;
		const seen = upstream((model) => success(model));
		const response = await run(ctx, large(tooLargeForSpark));
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("30");
		expect(seen).toEqual([]);
	});
	it("advances past a target whose accounts lose permission before selection", async () => {
		const { ctx, routing } = await setup();
		const suppressed = spyOn(routing, "isModelSuppressed").mockImplementation(
			async (_account, _scope, model) => model === "primary-model",
		);
		try {
			const seen = upstream((model) => success(model));
			expect((await run(ctx)).status).toBe(200);
			expect(seen.map((s) => s.model)).toEqual(["backup-model"]);
		} finally {
			suppressed.mockRestore();
		}
	});
	it("keeps the permission error when no target retains permission at selection", async () => {
		const { ctx, routing } = await setup();
		const suppressed = spyOn(routing, "isModelSuppressed").mockResolvedValue(
			true,
		);
		try {
			const seen = upstream((model) => success(model));
			const response = await run(ctx);
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				error: {
					message:
						"No account retains permission for this request's resolved model",
				},
			});
			expect(seen).toEqual([]);
			const audit = await auditOf(routing);
			expect(audit.map((a) => [a.kind, aliasTargetOf(a)])).toEqual([
				["local_reject", 0],
			]);
		} finally {
			suppressed.mockRestore();
		}
	});
});

describe("reasoning effort on alias attempts", () => {
	const effort = {
		thinking: { type: "enabled", budget_tokens: 2048 },
		output_config: { effort: "high" },
	};
	function capture(handler: (model: string) => Response) {
		const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
		globalThis.fetch = mockFetch(async (input) => {
			if (!(input instanceof Request) || !input.url.includes(".test"))
				return new Response("unavailable", { status: 503 });
			const body = await input.clone().json();
			sent.push({ url: input.url, body });
			return handler(body.model);
		});
		return sent;
	}
	it("drops it for a provider not known to handle it and keeps it for one that does", async () => {
		const { ctx } = await setup([
			"anthropic-compatible",
			"anthropic-compatible",
			"anthropic",
		]);
		const sent = capture((model) =>
			model === "primary-model"
				? Response.json(
						{ error: { type: "rate_limit_error" } },
						{ status: 429 },
					)
				: success(model),
		);
		expect((await run(ctx, request(undefined, effort))).status).toBe(200);
		expect(sent.map((s) => s.body.model)).toEqual([
			"primary-model",
			"primary-model",
			"backup-model",
		]);
		for (const { body } of sent.slice(0, 2)) {
			// A thinking budget is not an effort and still reaches the target.
			expect(body.thinking).toEqual(effort.thinking);
			expect(body.output_config).toBeUndefined();
		}
		expect(sent[2]?.body).toMatchObject(effort);
	});
	it("drops a mid-conversation effort update for a provider not known to handle it", async () => {
		const { ctx } = await setup([
			"anthropic-compatible",
			"anthropic-compatible",
			"anthropic",
		]);
		const sent = capture((model) => success(model));
		const messages = [
			{ role: "user", content: "hello" },
			{ role: "system", output_config: { effort: "max" } },
			{ role: "user", content: "again" },
		];
		expect(
			(
				await run(
					ctx,
					request(undefined, { thinking: { type: "adaptive" }, messages }),
				)
			).status,
		).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body.thinking).toBeUndefined();
		expect(sent[0]?.body.messages).toEqual([
			{ role: "user", content: "hello" },
			{ role: "system" },
			{ role: "user", content: "again" },
		]);
	});
	it("clamps it on a Claude target and sends a later target the client's own level", async () => {
		const { ctx } = await setup(
			["anthropic", "anthropic", "anthropic"],
			["claude-haiku-5-5", "backup-model"],
		);
		const sent = capture((model) =>
			model === "claude-haiku-5-5"
				? Response.json(
						{ error: { type: "rate_limit_error" } },
						{ status: 429 },
					)
				: success(model),
		);
		const adaptive = {
			thinking: { type: "adaptive" },
			output_config: { effort: "minimal" },
			messages: [
				{ role: "user", content: "hello" },
				{ role: "system", output_config: { effort: "minimal" } },
			],
		};
		expect((await run(ctx, request(undefined, adaptive))).status).toBe(200);
		expect(sent.map((s) => s.body.model)).toEqual([
			"claude-haiku-5-5",
			"claude-haiku-5-5",
			"backup-model",
		]);
		for (const { body } of sent.slice(0, 2))
			expect(body).toMatchObject({
				thinking: { type: "adaptive" },
				output_config: { effort: "low" },
				messages: [
					{ role: "user", content: "hello" },
					{ role: "system", output_config: { effort: "low" } },
				],
			});
		// The fallback gets the level the client asked for, not the clamped one.
		expect(sent[2]?.body).toMatchObject(adaptive);
	});
	it("sends max untouched to an Opus target", async () => {
		const { ctx } = await setup(
			["anthropic", "anthropic", "anthropic"],
			["claude-opus-4-8", "claude-haiku-4-5"],
		);
		const sent = capture((model) => success(model));
		const max = {
			thinking: { type: "adaptive" },
			output_config: { effort: "max" },
		};
		expect((await run(ctx, request(undefined, max))).status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body).toMatchObject({ model: "claude-opus-4-8", ...max });
	});
	it("does not clamp a request that did not name an alias", async () => {
		const { ctx } = await setup(
			["anthropic", "anthropic", "anthropic"],
			["claude-haiku-4-5", "claude-opus-4-8"],
		);
		const sent = capture((model) => success(model));
		const minimal = {
			model: "claude-haiku-4-5",
			thinking: { type: "adaptive" },
			output_config: { effort: "minimal" },
		};
		expect((await run(ctx, request(undefined, minimal))).status).toBe(200);
		expect(sent[0]?.body).toMatchObject(minimal);
	});
	it("leaves a request that did not name an alias as the client sent it", async () => {
		const { ctx } = await setup([
			"anthropic-compatible",
			"anthropic-compatible",
			"anthropic",
		]);
		const sent = capture((model) => success(model));
		const response = await run(
			ctx,
			request(undefined, { ...effort, model: "primary-model" }),
		);
		expect(response.status).toBe(200);
		expect(sent[0]?.body).toMatchObject({ model: "primary-model", ...effort });
	});
});
describe("a client that leaves before the response starts", () => {
	function aliasRequest(signal: AbortSignal) {
		return new Request("https://proxy.test/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "alias:good",
				max_tokens: 32,
				messages: [{ role: "user", content: "hello" }],
			}),
			signal,
		});
	}
	async function attemptsFor(routing: RoutingRepository) {
		const db = dbs.at(-1);
		if (!db) throw new Error("missing database");
		const row = db
			.query("SELECT request_id FROM routing_attempts LIMIT 1")
			.get() as { request_id: string };
		return routing.listAttempts(row.request_id);
	}

	it("stamps the send it abandoned over the transport failure the abort caused", async () => {
		const { ctx, accounts, routing } = await setup();
		const client = new AbortController();
		let sent = 0;
		globalThis.fetch = mockFetch(async (input) => {
			if (!(input instanceof Request) || !input.url.includes(".test"))
				return new Response("unavailable", { status: 503 });
			sent++;
			const signal = input.signal;
			return new Promise<Response>((_, reject) =>
				signal.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				),
			);
		});
		const req = aliasRequest(client.signal);
		const pending = handleProxy(
			req,
			new URL("https://proxy.test/v1/messages"),
			ctx,
			asClaudeCodeClient(ctx, req),
		);
		while (sent === 0) await Bun.sleep(5);
		client.abort();
		expect((await pending).status).toBe(499);

		expect(sent).toBe(1);
		const rows = ctx.recorder.recordClientClosedBeforeHead.mock.calls;
		expect(rows).toHaveLength(1);
		expect(rows[0][0]).toMatchObject({
			accountId: accounts[0].id,
			failoverAttempts: 0,
		});
		// The row has no usage and so no model; the send's model is on its
		// attempt.
		expect(rows[0][0]).not.toHaveProperty("model");
		const [attempt] = await attemptsFor(routing);
		expect(attempt).toMatchObject({
			status: 499,
			error: "client_closed_request",
			outgoing_model: "primary-model",
		});
		expect(attempt.finished_at).not.toBeNull();
	});

	it("records the last stage's send, not the stage being selected, when the client leaves between stages", async () => {
		const { ctx, accounts, routing } = await setup();
		const client = new AbortController();
		const select = ctx.strategy.select.bind(ctx.strategy);
		let selections = 0;
		ctx.strategy.select = (offered, meta) => {
			selections++;
			// The fallback stage's pool is the third account alone.
			if (offered.some((a) => a.id === accounts[2].id)) client.abort();
			const selected = select(offered, meta);
			meta.routing = {
				strategy: "session",
				decision: `selection-${selections}`,
				selectedAccountId: selected[0]?.id ?? null,
				candidatesCount: selected.length,
			};
			return selected;
		};
		const seen = upstream(() =>
			Response.json({ error: { type: "rate_limit_error" } }, { status: 429 }),
		);
		const req = aliasRequest(client.signal);
		const response = await handleProxy(
			req,
			new URL("https://proxy.test/v1/messages"),
			ctx,
			asClaudeCodeClient(ctx, req),
		);
		expect(response.status).toBe(499);
		expect(seen.map((s) => s.model)).toEqual([
			"primary-model",
			"primary-model",
		]);

		const rows = ctx.recorder.recordClientClosedBeforeHead.mock.calls;
		expect(rows).toHaveLength(1);
		const recorded = rows[0][0] as {
			accountId: string;
			failoverAttempts: number;
			routing: {
				decision: string;
				selectedAccountId: string;
				candidatesCount: number;
			} | null;
		};
		expect(recorded).toMatchObject({
			accountId: accounts[1].id,
			failoverAttempts: 1,
		});
		// The primary stage's routing, although the fallback stage had already
		// rewritten the request's own by the time the client left.
		expect(recorded.routing).toMatchObject({
			selectedAccountId: accounts[1].id,
			candidatesCount: 2,
		});
		expect(recorded.routing?.decision).not.toBe(`selection-${selections}`);
		// Both sends were answered before the client left: they keep their 429.
		const attempts = await attemptsFor(routing);
		expect(attempts.map((a) => a.status)).toEqual([429, 429]);
		for (const attempt of attempts)
			expect(attempt.error).not.toBe("client_closed_request");
	});
});

describe("translator refusals", () => {
	/** The anthropic translator refuses bodies for `models`, passes the rest through. */
	function refuseModels(...models: string[]) {
		const provider = getProvider("anthropic");
		if (!provider?.transformRequestBody)
			throw new Error("anthropic provider has no request transform");
		const original = provider.transformRequestBody.bind(provider);
		return spyOn(provider, "transformRequestBody").mockImplementation(
			async (req, account) => {
				const model = (await req.clone().json()).model;
				if (models.includes(model))
					throw new ValidationError(`unsupported image source: ${model}`);
				return original(req, account);
			},
		);
	}

	it("advances to a stage whose translator takes the body", async () => {
		const { ctx } = await setup();
		const refuse = refuseModels("primary-model");
		try {
			const seen = upstream((model) => success(model));
			expect((await run(ctx)).status).toBe(200);
			expect(seen.map((s) => s.model)).toEqual(["backup-model"]);
		} finally {
			refuse.mockRestore();
		}
	});

	it("answers 400 request_untranslatable when every stage refused", async () => {
		const { ctx } = await setup();
		const refuse = refuseModels("primary-model", "backup-model");
		try {
			const seen = upstream((model) => success(model));
			const response = await run(ctx);
			expect(response.status).toBe(400);
			const body = (await response.json()) as {
				error: { type: string; message: string };
			};
			expect(body.error.type).toBe("invalid_request_error");
			expect(body.error.message).toContain(
				"unsupported image source: primary-model",
			);
			expect(seen).toEqual([]);
			const calls = ctx.recorder.recordSynthetic.mock.calls as unknown[][];
			expect(calls.at(-1)?.[2]).toBe("request_untranslatable");
		} finally {
			refuse.mockRestore();
		}
	});

	it("keeps the retryable 503 when a stage's only account was cooling", async () => {
		const { ctx, accounts } = await setup();
		accounts[2].rate_limited_until = Date.now() + 60000;
		const refuse = refuseModels("primary-model", "backup-model");
		try {
			upstream((model) => success(model));
			expect((await run(ctx)).status).toBe(503);
		} finally {
			refuse.mockRestore();
		}
	});

	it("does not count an account's refusal for a target it was never asked", async () => {
		const { ctx, accounts, modelAliases } = await setup();
		await modelAliases.save({
			id: "alias:same",
			displayName: "Same account twice",
			revision: 0,
			targets: [
				{ model: "primary-model", accountIds: [accounts[0].id] },
				{ model: "backup-model", accountIds: [accounts[0].id] },
			],
		});
		const refuse = refuseModels("primary-model", "backup-model");
		const gate = await import("../handlers/rate-limit-cooldown");
		let admissions = 0;
		const admit = spyOn(gate, "getRateLimitProbeAdmission").mockImplementation(
			() =>
				++admissions === 1
					? { decision: "not_required" }
					: ({ decision: "suppressed" } as never),
		);
		try {
			upstream((model) => success(model));
			const response = await run(
				ctx,
				request(undefined, { model: "alias:same" }),
			);
			expect(response.status).toBe(503);
		} finally {
			admit.mockRestore();
			refuse.mockRestore();
		}
	});
});
