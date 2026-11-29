import { describe, expect, it } from "bun:test";
import {
	type Account,
	type RequestMeta,
	setSdkBridgeInnerMetaContext,
} from "@clankermux/types";
import {
	appendExtendedCacheTtlBeta,
	bindClaudeCodeCacheTtl1h,
	type ClaudeCodeCacheTtlAttempt,
	EXTENDED_CACHE_TTL_BETA,
} from "./claude-code-cache-ttl";
import { RequestBodyContext } from "./request-body-context";

type Body = Record<string, unknown>;

/** Claude Code's own shape: default breakpoints on system and messages, none on tools. */
function mainTurnBody(): Body {
	return {
		model: "claude-sonnet-5",
		max_tokens: 16,
		tools: [{ name: "Read", input_schema: { type: "object" } }],
		system: [
			{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.332" },
			{
				type: "text",
				text: "You are Claude Code.",
				cache_control: { type: "ephemeral" },
			},
		],
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "hi", cache_control: { type: "ephemeral" } },
				],
			},
			{ role: "assistant", content: "plain" },
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "t1", content: "ok" },
					{
						type: "text",
						text: "next",
						cache_control: { type: "ephemeral" },
					},
				],
			},
		],
	};
}

function encode(body: Body): ArrayBuffer {
	return new TextEncoder().encode(JSON.stringify(body)).buffer as ArrayBuffer;
}

function decode(buffer: ArrayBuffer | null): Body {
	if (!buffer) throw new Error("no body");
	return JSON.parse(new TextDecoder().decode(buffer)) as Body;
}

/** Every `cache_control` in system and message content, in order. */
function breakpoints(body: Body): unknown[] {
	const out: unknown[] = [];
	const walk = (blocks: unknown) => {
		if (!Array.isArray(blocks)) return;
		for (const block of blocks)
			if (block && typeof block === "object" && "cache_control" in block)
				out.push((block as Body).cache_control);
	};
	walk(body.system);
	for (const message of (body.messages as Body[] | undefined) ?? [])
		walk(message.content);
	return out;
}

function account(patch: Partial<Account> = {}): Account {
	return {
		id: "acc-claude",
		name: "Claude-1",
		provider: "anthropic",
		api_key: null,
		custom_endpoint: null,
		...patch,
	} as Account;
}

function meta(patch: Partial<RequestMeta> = {}): RequestMeta {
	return {
		id: "req-1",
		method: "POST",
		path: "/v1/messages",
		timestamp: Date.now(),
		officialAnthropicVia: "direct",
		...patch,
	} as RequestMeta;
}

function request(
	headers: Record<string, string> = { "x-claude-code-request-class": "main" },
	method = "POST",
): Request {
	return new Request("https://proxy.local/v1/messages", { method, headers });
}

function attempt(
	patch: Partial<ClaudeCodeCacheTtlAttempt> = {},
): ClaudeCodeCacheTtlAttempt {
	return {
		config: { getClaudeCodeCacheTtl1h: () => true },
		req: request(),
		path: "/v1/messages",
		account: account(),
		meta: meta(),
		...patch,
	};
}

describe("bindClaudeCodeCacheTtl1h", () => {
	it("writes every system and message breakpoint for an hour and leaves tools alone", () => {
		const ctx = new RequestBodyContext(encode(mainTurnBody()));

		expect(bindClaudeCodeCacheTtl1h(ctx, attempt())).toBe(true);

		const sent = decode(ctx.getBuffer());
		expect(breakpoints(sent)).toEqual([
			{ type: "ephemeral", ttl: "1h" },
			{ type: "ephemeral", ttl: "1h" },
			{ type: "ephemeral", ttl: "1h" },
		]);
		expect(sent.tools).toEqual(mainTurnBody().tools);
		// Everything but the three breakpoints goes out as sent.
		const expected = mainTurnBody();
		for (const cc of breakpoints(expected)) (cc as Body).ttl = "1h";
		expect(sent).toEqual(expected);
	});

	it("does nothing unless every eligibility condition holds", () => {
		const cases: [string, Partial<ClaudeCodeCacheTtlAttempt>][] = [
			["setting off", { config: { getClaudeCodeCacheTtl1h: () => false } }],
			["getter missing on a stub config", { config: {} }],
			[
				"subagent",
				{ req: request({ "x-claude-code-request-class": "subagent" }) },
			],
			[
				"auxiliary",
				{ req: request({ "x-claude-code-request-class": "auxiliary" }) },
			],
			[
				"compaction",
				{ req: request({ "x-claude-code-request-class": "compaction" }) },
			],
			["request class absent", { req: request({}) }],
			["Main", { req: request({ "x-claude-code-request-class": "Main" }) }],
			["count_tokens", { path: "/v1/messages/count_tokens" }],
			["not a POST", { req: request(undefined, "PUT") }],
			["api_key account", { account: account({ api_key: "sk-ant-api" }) }],
			[
				"custom_endpoint account",
				{ account: account({ custom_endpoint: "https://gateway.local" }) },
			],
			["zai", { account: account({ provider: "zai" }) }],
			["minimax", { account: account({ provider: "minimax" }) }],
			[
				"anthropic-compatible",
				{ account: account({ provider: "anthropic-compatible" }) },
			],
			["codex", { account: account({ provider: "codex" }) }],
			[
				"via sdk-bridge",
				{ meta: meta({ officialAnthropicVia: "sdk-bridge" }) },
			],
			["via unset", { meta: meta({ officialAnthropicVia: undefined }) }],
			["internal", { meta: meta({ internal: true }) }],
		];
		for (const [label, patch] of cases) {
			const original = encode(mainTurnBody());
			const ctx = new RequestBodyContext(original);
			const input = attempt(patch);
			const betaBefore = input.req.headers.get("anthropic-beta");

			expect({
				label,
				rewritten: bindClaudeCodeCacheTtl1h(ctx, input),
			}).toEqual({ label, rewritten: false });
			expect({ label, same: ctx.getBuffer() === original }).toEqual({
				label,
				same: true,
			});
			expect(input.req.headers.get("anthropic-beta")).toBe(betaBefore);
		}
	});

	it("does nothing for an SDK-bridge inner call", () => {
		const inner = meta();
		setSdkBridgeInnerMetaContext(inner, {
			turnId: "turn-1",
			legId: "leg-1",
			plan: {
				turnId: "turn-1",
				routeSnapshot: null,
				candidates: [],
				preferredAccountId: "acc-claude",
				apiKeyId: "key-1",
				apiKeyName: null,
			},
			apiKeyId: "key-1",
			apiKeyName: null,
			clientHarness: "pi",
			project: null,
			deadlineAt: Date.now() + 60_000,
		});
		const original = encode(mainTurnBody());
		const ctx = new RequestBodyContext(original);

		expect(bindClaudeCodeCacheTtl1h(ctx, attempt({ meta: inner }))).toBe(false);
		expect(ctx.getBuffer()).toBe(original);
	});

	it("leaves a body whose breakpoints already name a TTL", () => {
		const allOneHour = mainTurnBody();
		for (const cc of breakpoints(allOneHour)) (cc as Body).ttl = "1h";
		const mixed = mainTurnBody();
		const [first] = breakpoints(mixed);
		(first as Body).ttl = "5m";

		for (const body of [allOneHour, mixed]) {
			const original = encode(body);
			const ctx = new RequestBodyContext(original);
			expect(bindClaudeCodeCacheTtl1h(ctx, attempt())).toBe(false);
			expect(ctx.getBuffer()).toBe(original);
		}
	});

	it("leaves a body without breakpoints", () => {
		const original = encode({
			model: "claude-sonnet-5",
			max_tokens: 16,
			system: [{ type: "text", text: "plain" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: "string form" },
			],
		});
		const ctx = new RequestBodyContext(original);

		expect(bindClaudeCodeCacheTtl1h(ctx, attempt())).toBe(false);
		expect(ctx.getBuffer()).toBe(original);
	});

	it("leaves a body with a cache_control on a tool or at the top level", () => {
		const bodies: Body[] = [
			{ type: "ephemeral" },
			{ type: "ephemeral", ttl: "5m" },
			{ type: "ephemeral", ttl: "1h" },
		].map((cacheControl) => ({
			...mainTurnBody(),
			tools: [
				{ name: "Read", input_schema: { type: "object" } },
				{
					name: "Write",
					input_schema: { type: "object" },
					cache_control: cacheControl,
				},
			],
		}));
		bodies.push({ ...mainTurnBody(), cache_control: { type: "ephemeral" } });

		for (const body of bodies) {
			const original = encode(body);
			const ctx = new RequestBodyContext(original);
			expect(bindClaudeCodeCacheTtl1h(ctx, attempt())).toBe(false);
			expect(ctx.getBuffer()).toBe(original);
		}
	});

	it("leaves the base context and a sibling attempt untouched", () => {
		const base = new RequestBodyContext(encode(mainTurnBody()));
		const earlier = base.withPatchedModel("claude-sonnet-5");
		const target = base.withPatchedModel("claude-sonnet-5");
		if (!earlier || !target) throw new Error("no attempt context");

		expect(bindClaudeCodeCacheTtl1h(target, attempt())).toBe(true);
		const later = base.withPatchedModel("claude-sonnet-5");
		if (!later) throw new Error("no attempt context");

		const oneHour = { type: "ephemeral", ttl: "1h" };
		const unset = { type: "ephemeral" };
		expect(breakpoints(decode(target.getBuffer()))).toEqual([
			oneHour,
			oneHour,
			oneHour,
		]);
		expect(breakpoints(base.getParsedJson() as Body)).toEqual([
			unset,
			unset,
			unset,
		]);
		expect(breakpoints(decode(base.getBuffer()))).toEqual([
			unset,
			unset,
			unset,
		]);
		expect(breakpoints(decode(earlier.getBuffer()))).toEqual([
			unset,
			unset,
			unset,
		]);
		expect(breakpoints(decode(later.getBuffer()))).toEqual([
			unset,
			unset,
			unset,
		]);
	});
});

describe("appendExtendedCacheTtlBeta", () => {
	it("appends the beta last, after the OAuth beta", () => {
		const headers = new Headers({
			"anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
		});
		appendExtendedCacheTtlBeta(headers);
		expect(headers.get("anthropic-beta")).toBe(
			`claude-code-20250219,oauth-2025-04-20,${EXTENDED_CACHE_TTL_BETA}`,
		);
	});

	it("creates the header when it is absent", () => {
		const headers = new Headers();
		appendExtendedCacheTtlBeta(headers);
		expect(headers.get("anthropic-beta")).toBe(EXTENDED_CACHE_TTL_BETA);
	});

	it("does not duplicate a beta the client already sent", () => {
		for (const value of [
			`oauth-2025-04-20,${EXTENDED_CACHE_TTL_BETA}`,
			`${EXTENDED_CACHE_TTL_BETA}, oauth-2025-04-20`,
		]) {
			const headers = new Headers({ "anthropic-beta": value });
			appendExtendedCacheTtlBeta(headers);
			expect(headers.get("anthropic-beta")).toBe(value);
		}
	});

	it("appends once when called once per rewritten attempt", () => {
		const headers = new Headers({ "anthropic-beta": "oauth-2025-04-20" });
		appendExtendedCacheTtlBeta(headers);
		appendExtendedCacheTtlBeta(headers);
		expect(
			headers
				.get("anthropic-beta")
				?.split(",")
				.filter((beta) => beta === EXTENDED_CACHE_TTL_BETA),
		).toHaveLength(1);
	});
});
