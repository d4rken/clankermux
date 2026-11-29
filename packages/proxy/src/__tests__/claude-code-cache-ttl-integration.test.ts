/**
 * The 1h prompt-cache TTL for Claude Code main turns, through handleProxy with
 * fake accounts and a stubbed upstream: what each attempt actually sends, and
 * what the keepalive store keeps when cache warming is on. The body and beta
 * rules themselves live in claude-code-cache-ttl.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@clankermux/config";
import type { Account } from "@clankermux/types";
import { DEFAULT_MIN_CACHE_TOKENS } from "../bridge-policy";
import { cacheBodyStore } from "../cache-body-store";
import { CacheKeepaliveScheduler } from "../cache-keepalive-scheduler";
import { EXTENDED_CACHE_TTL_BETA } from "../claude-code-cache-ttl";
import { resetFamilyWeeklyMemoForTests } from "../family-weekly-memo";
import type { ProxyContext } from "../handlers";
import { resetRateLimitProbeGatesForTests } from "../handlers/rate-limit-cooldown";
import { clearProviderOverloadCooldown } from "../provider-overload-cooldown";
import { drainPendingUsageFinalizers } from "../response-handler";
import {
	type SessionCacheSlot,
	sessionCacheStore,
} from "../session-cache-store";
import { sessionPromotionTracker } from "../session-promotion";
import { makeAccount, makeContext } from "./fixtures/proxy-terminal-harness";
import {
	CLAUDE_CODE_TEST_KEY,
	CLAUDE_CODE_TEST_USER_AGENT,
	handleProxy,
} from "./fixtures/routing-harness";

type Body = Record<string, unknown>;

const URL_MESSAGES = new URL("https://proxy.local/v1/messages");
const CLIENT_BETAS = "claude-code-20250219,interleaved-thinking-2025-05-14";
const ONE_HOUR = { type: "ephemeral", ttl: "1h" };

let accountSeq = 0;
/** Fresh ids per test: cooldowns are kept in module state by account id. */
function nextId(prefix: string): string {
	accountSeq++;
	return `${prefix}-${accountSeq}`;
}

function claudeAccount(): Account {
	return makeAccount({
		id: nextId("acc-claude"),
		name: "Claude-1",
		provider: "anthropic",
		api_key: null,
		refresh_token: "rt-claude",
		access_token: "at-claude",
		expires_at: Date.now() + 3_600_000,
		priority: 0,
	});
}

function zaiAccount(): Account {
	return makeAccount({
		id: nextId("acc-zai"),
		name: "Zai",
		provider: "zai",
		api_key: "zai-key",
		priority: 1,
	});
}

function codexAccount(): Account {
	return makeAccount({
		id: nextId("acc-codex"),
		name: "Codex",
		provider: "codex",
		api_key: "sk-codex",
		refresh_token: "",
		priority: 0,
	});
}

function mainTurnBody(model = "claude-sonnet-4-5"): Body {
	return {
		model,
		max_tokens: 16,
		tools: [{ name: "Read", input_schema: { type: "object" } }],
		system: [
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
		],
	};
}

function turn(
	headers: Record<string, string> = {},
	body: Body = mainTurnBody(),
): Request {
	return new Request(URL_MESSAGES, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
			"anthropic-beta": CLIENT_BETAS,
			"user-agent": CLAUDE_CODE_TEST_USER_AGENT,
			"x-claude-code-request-class": "main",
			...headers,
		},
		body: JSON.stringify(body),
	});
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

function betas(headers: Headers): string[] {
	return (headers.get("anthropic-beta") ?? "")
		.split(",")
		.map((beta) => beta.trim())
		.filter(Boolean);
}

function message200(cacheCreation = 0): Response {
	return Response.json({
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "claude-sonnet-4-5",
		content: [{ type: "text", text: "hi" }],
		stop_reason: "end_turn",
		usage: {
			input_tokens: 10,
			output_tokens: 5,
			cache_creation_input_tokens: cacheCreation,
			cache_read_input_tokens: 0,
		},
	});
}

/** An account-wide five-hour rejection: a hard 429 that fails straight over. */
function sessionExhausted429(): Response {
	const reset = String(Math.floor((Date.now() + 3_600_000) / 1000));
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "limit" } },
		{
			status: 429,
			headers: {
				"anthropic-ratelimit-unified-status": "rejected",
				"anthropic-ratelimit-unified-reset": reset,
				"anthropic-ratelimit-unified-5h-status": "rejected",
				"anthropic-ratelimit-unified-5h-reset": reset,
			},
		},
	);
}

const CODEX_SSE = [
	"event: response.created",
	`data: ${JSON.stringify({ response: { id: "resp_1", model: "gpt-5.5-codex" } })}`,
	"",
	"event: response.output_text.delta",
	`data: ${JSON.stringify({ delta: "Hello" })}`,
	"",
	"event: response.completed",
	`data: ${JSON.stringify({
		response: {
			model: "gpt-5.5-codex",
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	})}`,
	"",
	"",
].join("\n");

interface Send {
	host: string;
	headers: Headers;
	text: string;
}

async function waitFor(predicate: () => boolean, label: string) {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

describe("Claude Code 1h prompt-cache TTL", () => {
	let originalFetch: typeof globalThis.fetch;
	let sends: Send[];
	let configDir: string;

	const reset = () => {
		clearProviderOverloadCooldown();
		resetRateLimitProbeGatesForTests();
		resetFamilyWeeklyMemoForTests();
		cacheBodyStore.setEnabled(false);
		sessionCacheStore.clear();
		sessionCacheStore.setEnabled(false);
		sessionCacheStore.setMinTokens(DEFAULT_MIN_CACHE_TOKENS);
		sessionPromotionTracker.clear();
		sessionPromotionTracker.setMode("off");
	};

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		sends = [];
		configDir = mkdtempSync(join(tmpdir(), "clankermux-cache-ttl-"));
		reset();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		rmSync(configDir, { recursive: true, force: true });
		reset();
	});

	/**
	 * Records every inference send and answers it; anything else (token
	 * endpoints, the pricing catalogue) is refused locally.
	 */
	function installUpstream(answer: (host: string) => Response) {
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const request =
				input instanceof Request ? input : new Request(String(input), init);
			const url = new URL(request.url);
			if (
				!url.pathname.endsWith("/v1/messages") &&
				!url.pathname.endsWith("/responses")
			)
				return new Response("unavailable", { status: 500 });
			sends.push({
				host: url.host,
				headers: new Headers(request.headers),
				text: await request.clone().text(),
			});
			return answer(url.host);
		}) as typeof globalThis.fetch;
	}

	/** A real config file, so the cache-warming mode is the one Config reports. */
	function realConfig(): Config {
		const config = new Config(join(configDir, "config.json"));
		config.setClaudeCodeCacheTtl1h(true);
		return config;
	}

	function useConfig(ctx: ProxyContext, config: Config) {
		Object.assign(ctx.config as object, {
			getClaudeCodeCacheTtl1h: () => config.getClaudeCodeCacheTtl1h(),
			getCacheWarmingMode: () => config.getCacheWarmingMode(),
			getCacheWarmingEnabled: () => config.getCacheWarmingEnabled(),
			getCacheWarmingMinTokens: () => config.getCacheWarmingMinTokens(),
		});
	}

	function enable(ctx: ProxyContext) {
		Object.assign(ctx.config as object, {
			getClaudeCodeCacheTtl1h: () => true,
		});
	}

	it("writes 1h on the official attempt and nothing on its failover to zai", async () => {
		installUpstream((host) =>
			host === "api.anthropic.com" ? sessionExhausted429() : message200(),
		);
		const ctx = makeContext([claudeAccount(), zaiAccount()]);
		enable(ctx);

		const res = await handleProxy(turn(), URL_MESSAGES, ctx);

		expect(res.status).toBe(200);
		expect(sends.map((s) => s.host)).toEqual(["api.anthropic.com", "api.z.ai"]);
		const [official, compatible] = sends;
		expect(breakpoints(JSON.parse(official.text))).toEqual([
			ONE_HOUR,
			ONE_HOUR,
		]);
		expect(betas(official.headers)).toEqual([
			...CLIENT_BETAS.split(","),
			"oauth-2025-04-20",
			EXTENDED_CACHE_TTL_BETA,
		]);
		expect(compatible.text).not.toContain('"ttl"');
		expect(betas(compatible.headers)).not.toContain(EXTENDED_CACHE_TTL_BETA);
	});

	it("writes nothing for a pi client, which reaches official accounts only through the bridge", async () => {
		installUpstream(() => message200());
		const ctx = makeContext([claudeAccount(), zaiAccount()]);
		enable(ctx);
		(ctx.dbOps as unknown as Record<string, unknown>).getApiKeyPin = mock(
			async (id: string) =>
				id === "pi-key"
					? {
							pinnedAccountId: null,
							pinnedProviders: null,
							malformed: false,
							application: "pi",
						}
					: null,
		);

		const res = await handleProxy(
			turn({ "user-agent": "pi-coding-agent/1.5.0" }),
			URL_MESSAGES,
			ctx,
			"pi-key",
			"pi",
		);

		expect(res.status).toBe(200);
		expect(sends.map((s) => s.host)).toEqual(["api.z.ai"]);
		for (const send of sends) {
			expect(send.text).not.toContain('"ttl"');
			expect(betas(send.headers)).not.toContain(EXTENDED_CACHE_TTL_BETA);
		}
	});

	it("writes nothing for a Claude Code main turn served by Codex", async () => {
		installUpstream(() => new Response(CODEX_SSE, { status: 200 }));
		const ctx = makeContext([codexAccount()]);
		enable(ctx);
		(ctx.dbOps as unknown as Record<string, unknown>).getApiKeyPin = mock(
			async (id: string) =>
				id === CLAUDE_CODE_TEST_KEY
					? {
							pinnedAccountId: null,
							pinnedProviders: null,
							malformed: false,
							application: "claude-code",
						}
					: null,
		);

		const res = await handleProxy(
			turn({}, { ...mainTurnBody("gpt-5.5-codex"), stream: true }),
			URL_MESSAGES,
			ctx,
			CLAUDE_CODE_TEST_KEY,
			"claude-code",
		);
		await res.text();

		expect(sends.map((s) => s.host)).toEqual(["chatgpt.com"]);
		for (const send of sends) {
			expect(send.text).not.toContain('"ttl"');
			expect(betas(send.headers)).not.toContain(EXTENDED_CACHE_TTL_BETA);
		}
	});

	it("stages nothing for keepalive while cache warming is off", async () => {
		installUpstream(() => message200(150_000));
		const config = realConfig();
		const ctx = makeContext([claudeAccount()]);
		useConfig(ctx, config);

		const res = await handleProxy(turn(), URL_MESSAGES, ctx);
		expect(res.status).toBe(200);
		await res.text();
		await drainPendingUsageFinalizers();

		expect(breakpoints(JSON.parse(sends[0].text))).toEqual([
			ONE_HOUR,
			ONE_HOUR,
		]);
		expect(cacheBodyStore.getStagingSize()).toBe(0);
		expect(sessionCacheStore.getAllSlots()).toEqual([]);
		expect(config.getCacheWarmingMode()).toBe("off");
	});

	it("keeps the 1h body and its beta for a keepalive replay while cache warming is on", async () => {
		installUpstream(() => message200(150_000));
		const config = realConfig();
		config.setCacheWarmingMode("dynamic");
		cacheBodyStore.setEnabled(true);
		sessionCacheStore.setEnabled(true);
		sessionPromotionTracker.setMode("dynamic");
		const account = claudeAccount();
		const ctx = makeContext([account]);
		useConfig(ctx, config);

		const res = await handleProxy(turn(), URL_MESSAGES, ctx);
		expect(res.status).toBe(200);
		await res.text();
		await waitFor(
			() =>
				sessionCacheStore.getAllSlots().some((s) => s.accountId === account.id),
			"the turn's warm slot",
		);
		await drainPendingUsageFinalizers();

		const slot = sessionCacheStore
			.getAllSlots()
			.find((s) => s.accountId === account.id) as SessionCacheSlot;
		expect(breakpoints(JSON.parse(slot.body.toString("utf8")))).toEqual([
			ONE_HOUR,
			ONE_HOUR,
		]);
		expect(betas(new Headers(slot.headers))).toEqual([
			...CLIENT_BETAS.split(","),
			EXTENDED_CACHE_TTL_BETA,
		]);

		sends = [];
		installUpstream(() => message200());
		// The replay's own spend row; not what this test is about.
		Object.assign(ctx.dbOps, { saveInternalDispatchSpend: async () => {} });
		const scheduler = new CacheKeepaliveScheduler(ctx, config, handleProxy);
		await (
			scheduler as unknown as {
				dispatchSessionKeepalive(
					slot: SessionCacheSlot,
					dispatchedActivityTs: number,
				): Promise<void>;
			}
		).dispatchSessionKeepalive(slot, slot.lastActivityTs);

		expect(sends.map((s) => s.host)).toEqual(["api.anthropic.com"]);
		const [replay] = sends;
		expect(breakpoints(JSON.parse(replay.text))).toEqual([ONE_HOUR, ONE_HOUR]);
		expect(
			betas(replay.headers).filter((beta) => beta === EXTENDED_CACHE_TTL_BETA),
		).toHaveLength(1);
	});
});
