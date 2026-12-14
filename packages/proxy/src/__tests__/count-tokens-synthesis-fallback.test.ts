import { describe, expect, it, mock } from "bun:test";
import {
	makeAccount as canonicalAccount,
	mockFetch,
} from "@clankermux/test-support";
import type { Account } from "@clankermux/types";
import type { ProxyContext } from "../handlers";
import { handleProxy } from "./fixtures/routing-harness";

function makeAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		provider: "codex",
		refresh_token: "refresh-token",
		created_at: Date.now(),
		...overrides,
	});
}

function makeContext(accounts: Account[]): ProxyContext {
	return {
		strategy: {
			select: (accs: Account[]) => {
				// Mirror the pool-exhausted harness: drop paused / rate-limited accounts.
				const now = Date.now();
				return accs.filter(
					(acc) =>
						!acc.paused &&
						(!acc.rate_limited_until || acc.rate_limited_until <= now),
				);
			},
		} as never,
		dbOps: {
			getAllAccounts: mock(async () => accounts),
			getActiveComboForFamily: mock(async () => null),
			getApiKeyPin: mock(async () => null),
			saveRequest: mock(async () => {}),
			updateAccountUsage: mock(async () => {}),
		} as never,
		runtime: { port: 8080, clientId: "test" } as never,
		config: {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getCacheWarmingEnabled: () => false,
			getCacheWarmingMinTokens: () => 100_000,
			getStorePayloads: () => false,
		} as never,
		provider: {
			name: "codex",
			canHandle: () => true,
		} as never,
		refreshInFlight: new Map(),
		asyncWriter: { enqueue: mock(() => {}) } as never,
		requestRecorder: {
			recordSynthetic: mock(() => {}),
			begin: mock(() => {}),
		} as never,
	};
}

function makeCountTokensRequest(): Request {
	return new Request("https://proxy.local/v1/messages/count_tokens", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			messages: [{ role: "user", content: "hello world" }],
		}),
	});
}

describe("count_tokens last-resort synthesis when pool is exhausted", () => {
	it.each([
		"codex",
		"openrouter",
	])("synthesizes a local count from a gated-out %s account", async (provider) => {
		// The only account is a non-paused local-count account that is rate-limited, so
		// selection gates it out → accounts.length === 0. A /v1/messages request
		// would 503 here (see pool-exhausted.test.ts); count_tokens must NOT.
		const fetchMock = mock(async () => {
			throw new Error("count_tokens synthesis must not hit upstream");
		});
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockFetch(fetchMock);
		try {
			const rateLimitedCodex = makeAccount({
				id: "acc-codex",
				name: "codex-account",
				provider,
				rate_limited_until: Date.now() + 60_000,
			});
			const ctx = makeContext([rateLimitedCodex]);

			const response = await handleProxy(
				makeCountTokensRequest(),
				new URL("https://proxy.local/v1/messages/count_tokens"),
				ctx,
			);

			expect(fetchMock).toHaveBeenCalledTimes(0);
			expect(response.status).toBe(200);
			expect(response.headers.get("x-clankermux-token-count-source")).toBe(
				"local-estimate",
			);
			const body = (await response.json()) as { input_tokens?: number };
			expect(typeof body.input_tokens).toBe("number");
			expect(body.input_tokens as number).toBeGreaterThan(0);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
	it.each([
		["codex", false],
		["codex", true],
		["openrouter", false],
		["openrouter", true],
	] as const)("counts locally for exhausted %s accounts (account pin=%s)", async (provider, accountPin) => {
		const account = makeAccount({
			provider,
			rate_limited_until: Date.now() + 60_000,
			refresh_token: "",
		});
		const ctx = makeContext([account]);
		ctx.dbOps.getApiKeyPin = mock(async () => ({
			pinnedAccountId: accountPin ? account.id : null,
			pinnedProviders: accountPin ? null : [provider],
		})) as never;
		const originalFetch = globalThis.fetch;
		const fetchMock = mock(async () => {
			throw new Error("local pinned count contacted upstream");
		});
		globalThis.fetch = mockFetch(fetchMock);
		try {
			const req = makeCountTokensRequest();
			const response = await handleProxy(
				req,
				new URL(req.url),
				ctx,
				"key-pinned",
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("x-clankermux-token-count-source")).toBe(
				"local-estimate",
			);
			expect((await response.json()).input_tokens).toBeGreaterThan(0);
			expect(fetchMock).not.toHaveBeenCalled();
			expect(ctx.requestRecorder.begin).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("counts locally for an account held at its usage ceiling", async () => {
		// No usage reading, so the ceiling holds it as usage unknown: a local
		// count spends nothing and still answers.
		const fetchMock = mock(async () => {
			throw new Error("a ceiling-held local count reached the upstream");
		});
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockFetch(fetchMock);
		try {
			const ctx = makeContext([
				makeAccount({ id: "acc-ceiling", usage_ceiling_weekly_pct: 50 }),
			]);
			const response = await handleProxy(
				makeCountTokensRequest(),
				new URL("https://proxy.local/v1/messages/count_tokens"),
				ctx,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("x-clankermux-token-count-source")).toBe(
				"local-estimate",
			);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it.each([
		"paused",
		"custom-endpoint",
		"organization-denied",
	])("does not bypass %s for a pinned local count or substitute an unpinned account", async (reason) => {
		const account = makeAccount({
			provider: "openrouter",
			rate_limited_until: Date.now() + 60_000,
			paused: reason === "paused",
			custom_endpoint:
				reason === "custom-endpoint" ? "https://gateway.example" : null,
			rate_limited_reason:
				reason === "organization-denied" ? "org_permission_denied" : null,
		});
		const ctx = makeContext([
			account,
			makeAccount({ id: "other", provider: "codex" }),
		]);
		ctx.dbOps.getApiKeyPin = mock(async () => ({
			pinnedAccountId: account.id,
			pinnedProviders: null,
		})) as never;
		const originalFetch = globalThis.fetch;
		const fetchMock = mock(async () => {
			throw new Error("blocked destination contacted");
		});
		globalThis.fetch = mockFetch(fetchMock);
		try {
			const req = makeCountTokensRequest();
			const response = await handleProxy(
				req,
				new URL(req.url),
				ctx,
				"key-pinned",
			);
			expect(response.status).toBe(503);
			expect(response.headers.get("x-clankermux-pool-status")).toBe(
				"pinned-target-unavailable",
			);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("does not use a paused OpenRouter account for a local count", async () => {
		const ctx = makeContext([
			makeAccount({ provider: "openrouter", paused: true }),
		]);
		const originalFetch = globalThis.fetch;
		const fetchMock = mock(async () => {
			throw new Error("Paused account contacted");
		});
		globalThis.fetch = mockFetch(fetchMock);
		try {
			const req = makeCountTokensRequest();
			const response = await handleProxy(req, new URL(req.url), ctx);
			expect(response.status).not.toBe(200);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("still returns 503 for a real /v1/messages request when the pool is exhausted", async () => {
		// Guard: the count_tokens carve-out must not change normal pool-exhausted
		// behavior for billable traffic.
		const rateLimitedCodex = makeAccount({
			id: "acc-codex",
			name: "codex-account",
			provider: "codex",
			rate_limited_until: Date.now() + 60_000,
		});
		const ctx = makeContext([rateLimitedCodex]);

		const response = await handleProxy(
			new Request("https://proxy.local/v1/messages", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "claude-sonnet-4-5",
					messages: [{ role: "user", content: "hello" }],
					max_tokens: 16,
				}),
			}),
			new URL("https://proxy.local/v1/messages"),
			ctx,
		);

		expect(response.status).toBe(503);
	});

	it("respects an Anthropic pin: does NOT substitute Codex for a pinned key", async () => {
		// API key pinned to the anthropic provider, with every account gated out.
		// The Codex account must NOT answer count_tokens — that would violate the
		// pin. Expect the pinned-target-unavailable terminal, not a synthesized 200.
		const fetchMock = mock(async () => {
			throw new Error("pinned count_tokens must not synthesize from Codex");
		});
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockFetch(fetchMock);
		try {
			const rateLimitedAnthropic = makeAccount({
				id: "acc-anthropic",
				name: "anthropic-account",
				provider: "anthropic",
				rate_limited_until: Date.now() + 60_000,
			});
			const rateLimitedCodex = makeAccount({
				id: "acc-codex",
				name: "codex-account",
				provider: "codex",
				rate_limited_until: Date.now() + 60_000,
			});
			const ctx = makeContext([rateLimitedAnthropic, rateLimitedCodex]);
			ctx.dbOps.getApiKeyPin = mock(async () => ({
				pinnedAccountId: null,
				pinnedProviders: ["anthropic"],
			})) as never;

			const response = await handleProxy(
				makeCountTokensRequest(),
				new URL("https://proxy.local/v1/messages/count_tokens"),
				ctx,
				"key-1",
				"pinned-key",
			);

			expect(fetchMock).toHaveBeenCalledTimes(0);
			expect(response.status).toBe(503);
			expect(response.headers.get("x-clankermux-pool-status")).toBe(
				"pinned-target-unavailable",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
