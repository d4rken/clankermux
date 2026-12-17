import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import type { DatabaseOperations } from "@clankermux/database";
import {
	DatabaseFactory,
	DatabaseOperations as DirectDbOps,
} from "@clankermux/database";
import { OAuthFlow } from "@clankermux/oauth-flow";
import { usageCache } from "@clankermux/providers";
import * as codexProviders from "@clankermux/providers/codex";
import {
	clearAllPendingRotationsForTests,
	getPendingRotation,
	type PendingRotationWriter,
	recordPendingRotation,
	registerCodexUsageRefresher,
	registerPollingRestarter,
	unregisterCodexUsageRefresher,
} from "@clankermux/proxy";
import { tempDbTracker } from "@clankermux/test-support";
import {
	createAnthropicReauthCallbackHandler,
	createAnthropicReauthInitHandler,
	createCodexReauthHandler,
	createOAuthInitHandler,
} from "../oauth";

// Every fixture database in this file lives inside one tracked temp
// directory, so teardown takes the DB and its -wal/-shm sidecars with it.
const tmpDb = tempDbTracker("test-oauth-handler");

describe("OAuth Handler - Backward Compatibility", () => {
	let dbOps: DatabaseOperations;
	let handler: (req: Request) => Promise<Response>;

	beforeAll(async () => {
		// Initialize test database
		DatabaseFactory.initialize(tmpDb.next());
		dbOps = DatabaseFactory.getInstance();

		// Create handler
		handler = createOAuthInitHandler(dbOps);
	});

	afterAll(() => {
		// reset() closes the singleton connection before the files go away.
		try {
			DatabaseFactory.reset();
		} finally {
			tmpDb.cleanup();
		}
	});

	describe('Deprecated "max" mode handling', () => {
		it('should accept "max" mode and convert to "claude-oauth"', async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account",
					mode: "max",
					priority: 0,
				}),
			});

			const response = await handler(request);
			const data = await response.json();

			// Should succeed (creates OAuth session)
			expect(response.status).toBe(200);
			expect(data.success).toBe(true);
			expect(data.authUrl).toBeDefined();
			expect(data.sessionId).toBeDefined();

			// Note: We can't easily verify the warning was logged without mocking the logger,
			// but the fact that it succeeded proves the mode was converted
		});

		it('should accept "claude-oauth" mode normally', async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account-2",
					mode: "claude-oauth",
					priority: 0,
				}),
			});

			const response = await handler(request);
			const data = await response.json();

			expect(response.status).toBe(200);
			expect(data.success).toBe(true);
			expect(data.authUrl).toBeDefined();
		});

		it('should accept "console" mode normally', async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account-3",
					mode: "console",
					priority: 0,
				}),
			});

			const response = await handler(request);
			const data = await response.json();

			expect(response.status).toBe(200);
			expect(data.success).toBe(true);
			expect(data.authUrl).toBeDefined();
		});

		it("should reject invalid mode", async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account-4",
					mode: "invalid-mode",
					priority: 0,
				}),
			});

			const response = await handler(request);

			expect(response.status).toBe(400);
			const data = await response.json();
			expect(data.error).toContain("mode");
		});

		it("should default to claude-oauth when mode is omitted", async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account-5",
					priority: 0,
				}),
			});

			const response = await handler(request);
			const data = await response.json();

			expect(response.status).toBe(200);
			expect(data.success).toBe(true);
		});
	});

	describe("Input validation", () => {
		it("should require account name", async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					mode: "claude-oauth",
					priority: 0,
				}),
			});

			const response = await handler(request);

			expect(response.status).toBe(400);
			const data = await response.json();
			expect(data.error).toContain("name");
		});

		it("should accept custom endpoint", async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account-6",
					mode: "claude-oauth",
					priority: 0,
					customEndpoint: "https://api.anthropic.com",
				}),
			});

			const response = await handler(request);
			const data = await response.json();

			expect(response.status).toBe(200);
			expect(data.success).toBe(true);
		});

		it("should reject invalid custom endpoint URL", async () => {
			const request = new Request("http://localhost/api/oauth/init", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "test-account-7",
					mode: "claude-oauth",
					priority: 0,
					customEndpoint: "not-a-valid-url",
				}),
			});

			const response = await handler(request);

			// Validation errors currently return 500 (caught by outer try/catch)
			expect(response.status).toBe(500);
		});
	});
});

// ---------------------------------------------------------------------------
// Codex reauth handler
// ---------------------------------------------------------------------------

// Stub the Codex device flow so tests never hit the network. Spies, not
// mock.module: a module mock is process-wide and cannot be undone, and through
// the barrel's re-exports it replaced the real functions for every later file.
const mockInitiateCodexDeviceFlow = mock(async () => ({
	deviceAuthId: "test-device-auth-id",
	userCode: "TEST-CODE",
	verificationUrl: "https://auth.openai.com/codex/device",
	interval: 5,
}));

const codexSpies: { mockRestore(): void }[] = [];
beforeAll(() => {
	codexSpies.push(
		spyOn(codexProviders, "initiateCodexDeviceFlow").mockImplementation(
			mockInitiateCodexDeviceFlow,
		),
		spyOn(codexProviders, "pollCodexForToken").mockImplementation(async () => ({
			access_token: "at",
			refresh_token: "rt",
			expires_in: 3600,
		})),
		// The handler calls this on the success path before writing the tokens;
		// without it the whole post-token block throws and never runs.
		spyOn(codexProviders, "extractCodexIdentity").mockImplementation(
			() => null,
		),
	);
});
afterAll(() => {
	for (const spy of codexSpies.splice(0)) spy.mockRestore();
});

describe("createCodexReauthHandler", () => {
	let dbOps: DatabaseOperations;
	let handler: (req: Request) => Promise<Response>;

	beforeAll(async () => {
		// Use DirectDbOps to avoid polluting the DatabaseFactory singleton
		// (multiple describe blocks each closing the singleton causes "Database has closed").
		dbOps = new DirectDbOps(tmpDb.next());
		handler = createCodexReauthHandler(dbOps);
	});

	afterAll(async () => {
		try {
			await dbOps?.close();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("should return 400 when accountId is missing", async () => {
		const req = new Request("http://localhost/api/oauth/reauth/codex", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toBeDefined();
	});

	it("should return 404 when account does not exist", async () => {
		const req = new Request("http://localhost/api/oauth/reauth/codex", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				accountId: "00000000-0000-0000-0000-000000000000",
			}),
		});

		const res = await handler(req);
		expect(res.status).toBe(404);
		const data = await res.json();
		expect(data.error).toMatch(/not found/i);
	});

	it("should return 400 when account has wrong provider", async () => {
		// Insert a non-codex account directly
		const accountId = "aaaaaaaa-0000-0000-0000-000000000001";
		const now = Date.now();
		await dbOps.getAdapter().run(
			`INSERT INTO accounts (id, name, provider, api_key, refresh_token, access_token,
			expires_at, created_at, request_count, total_requests, priority,
			custom_endpoint)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL)`,
			[
				accountId,
				"anthropic-account",
				"anthropic",
				null,
				"rt",
				"at",
				now + 3600000,
				now,
			],
		);

		const req = new Request("http://localhost/api/oauth/reauth/codex", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ accountId }),
		});

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toMatch(/codex/i);
	});

	it("should return 200 with sessionId, verificationUrl, userCode for a valid Codex account", async () => {
		// Insert a codex account
		const accountId = "bbbbbbbb-0000-0000-0000-000000000002";
		const now = Date.now();
		await dbOps.getAdapter().run(
			`INSERT INTO accounts (id, name, provider, api_key, refresh_token, access_token,
			expires_at, created_at, request_count, total_requests, priority,
			custom_endpoint)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL)`,
			[
				accountId,
				"codex-account",
				"codex",
				null,
				"old-rt",
				"old-at",
				now + 3600000,
				now,
			],
		);

		const req = new Request("http://localhost/api/oauth/reauth/codex", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ accountId }),
		});

		const res = await handler(req);
		expect(res.status).toBe(200);
		const data = await res.json();
		expect(data.success).toBe(true);
		expect(typeof data.sessionId).toBe("string");
		expect(data.sessionId.length).toBeGreaterThan(0);
		expect(data.verificationUrl).toBe("https://auth.openai.com/codex/device");
		expect(data.userCode).toBe("TEST-CODE");
	});

	// A reauth normally follows a plan change or a revoked grant, so every usage
	// observation made under the OLD credentials is suspect. Leaving it in place
	// meant the dashboard kept serving pre-reauth limits until something else
	// happened to overwrite them.
	describe("post-reauth usage invalidation", () => {
		async function insertCodexAccount(accountId: string): Promise<void> {
			const now = Date.now();
			await dbOps.getAdapter().run(
				`INSERT INTO accounts (id, name, provider, api_key, refresh_token, access_token,
				expires_at, created_at, request_count, total_requests, priority,
				custom_endpoint, codex_usage_json, codex_usage_observed_at)
				VALUES (?, ?, 'codex', NULL, 'old-rt', 'old-at', ?, ?, 0, 0, 0, NULL, ?, ?)`,
				[
					accountId,
					`codex-${accountId}`,
					now + 3600000,
					now,
					JSON.stringify({
						five_hour: null,
						seven_day: { utilization: 99, resets_at: null },
					}),
					now - 60_000,
				],
			);
		}

		async function reauth(accountId: string): Promise<void> {
			const res = await handler(
				new Request("http://localhost/api/oauth/reauth/codex", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ accountId }),
				}),
			);
			expect(res.status).toBe(200);
			// The device-flow polling runs detached from the response; give the
			// background task its turns.
			for (let i = 0; i < 10; i++) {
				await new Promise<void>((r) => setTimeout(r, 0));
			}
		}

		function readUsageColumns(accountId: string) {
			return dbOps.getAdapter().get<{
				codex_usage_json: string | null;
				codex_usage_observed_at: number | null;
			}>(
				"SELECT codex_usage_json, codex_usage_observed_at FROM accounts WHERE id = ?",
				[accountId],
			);
		}

		it("NULLs the persisted snapshot, drops the cache entry, and triggers one free read", async () => {
			const accountId = "dddddddd-0000-0000-0000-000000000010";
			await insertCodexAccount(accountId);
			usageCache.set(accountId, {
				five_hour: { utilization: 99, resets_at: null },
				seven_day: { utilization: 99, resets_at: null },
			});

			const refreshed: string[] = [];
			registerCodexUsageRefresher("oauth-test-refresher", async (id) => {
				refreshed.push(id);
				return { success: true, message: "ok" };
			});
			try {
				await reauth(accountId);
			} finally {
				unregisterCodexUsageRefresher("oauth-test-refresher");
			}

			const row = await readUsageColumns(accountId);
			expect(row?.codex_usage_json ?? null).toBeNull();
			expect(row?.codex_usage_observed_at ?? null).toBeNull();
			expect(usageCache.peekAge(accountId)).toBeNull();
			expect(refreshed).toEqual([accountId]);
		});

		// A rotation awaiting a persist describes a generation the provider has
		// already replaced once a reauth lands; retrying it would write dead
		// credentials over the fresh ones.
		it("drops a pending refresh-token rotation for the re-authenticated account", async () => {
			const accountId = "dddddddd-0000-0000-0000-000000000012";
			await insertCodexAccount(accountId);
			recordPendingRotation(
				accountId,
				{
					accessToken: "at-pending",
					expiresAt: Date.now() + 3_600_000,
					refreshToken: "rt-pending",
					identity: null,
					attemptedRefreshToken: "old-rt",
				},
				{ updateAccountTokens: async () => true } as PendingRotationWriter,
			);

			try {
				await reauth(accountId);
				expect(getPendingRotation(accountId)).toBeUndefined();
			} finally {
				clearAllPendingRotationsForTests();
			}
		});

		it("still completes the reauth when the triggered refresh fails", async () => {
			const accountId = "dddddddd-0000-0000-0000-000000000011";
			await insertCodexAccount(accountId);

			const rejections: unknown[] = [];
			const onRejection = (reason: unknown) => rejections.push(reason);
			process.on("unhandledRejection", onRejection);
			registerCodexUsageRefresher("oauth-test-refresher-fail", async () => {
				throw new Error("refresher exploded");
			});
			try {
				await reauth(accountId);
			} finally {
				unregisterCodexUsageRefresher("oauth-test-refresher-fail");
				process.off("unhandledRejection", onRejection);
			}

			// The invalidation still happened and nothing escaped as an unhandled
			// rejection.
			const row = await readUsageColumns(accountId);
			expect(row?.codex_usage_json ?? null).toBeNull();
			expect(rejections).toHaveLength(0);
		});
	});
});

// ---------------------------------------------------------------------------
// Anthropic reauth init handler
// ---------------------------------------------------------------------------

describe("createAnthropicReauthInitHandler", () => {
	let dbOps: DatabaseOperations;
	// Config is required by this handler — use a minimal stub
	const stubConfig = {
		getRuntime: () => ({ clientId: "test-client-id" }),
	} as unknown as import("@clankermux/config").Config;

	let handler: (req: Request) => Promise<Response>;

	beforeAll(async () => {
		dbOps = new DirectDbOps(tmpDb.next());
		handler = createAnthropicReauthInitHandler(dbOps, stubConfig);
	});

	afterAll(async () => {
		try {
			await dbOps?.close();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("should return 400 when accountId is missing", async () => {
		const req = new Request("http://localhost/api/oauth/reauth/anthropic", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toBeDefined();
	});

	it("should return 404 when account does not exist", async () => {
		const req = new Request("http://localhost/api/oauth/reauth/anthropic", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				accountId: "00000000-0000-0000-0000-000000000099",
			}),
		});

		const res = await handler(req);
		expect(res.status).toBe(404);
		const data = await res.json();
		expect(data.error).toMatch(/not found/i);
	});

	it("should return 400 when account has wrong provider (codex)", async () => {
		const accountId = "cccccccc-0000-0000-0000-000000000003";
		const now = Date.now();
		await dbOps.getAdapter().run(
			`INSERT INTO accounts (id, name, provider, api_key, refresh_token, access_token,
			expires_at, created_at, request_count, total_requests, priority,
			custom_endpoint)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL)`,
			[
				accountId,
				"codex-account-for-anthropic-test",
				"codex",
				null,
				"rt",
				"at",
				now + 3600000,
				now,
			],
		);

		const req = new Request("http://localhost/api/oauth/reauth/anthropic", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ accountId }),
		});

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toMatch(/anthropic/i);
	});

	it("fails the start when the OAuth session cannot be stored", async () => {
		const accountId = "cccccccc-0000-0000-0000-000000000004";
		await dbOps
			.getAdapter()
			.run(
				"INSERT INTO accounts (id, name, provider, created_at, refresh_token) VALUES (?, ?, 'anthropic', ?, 'rt')",
				[accountId, "reauth-store-failure", Date.now()],
			);
		const begin = spyOn(OAuthFlow.prototype, "begin").mockResolvedValue({
			sessionId: "33333333-3333-4333-8333-333333333333",
			authUrl: "https://example.invalid/authorize",
			pkce: { verifier: "v", challenge: "c" },
			oauthConfig: {},
		} as unknown as Awaited<ReturnType<OAuthFlow["begin"]>>);
		const store = spyOn(dbOps, "createOAuthSession").mockRejectedValue(
			new Error("SQLITE_BUSY: database is locked"),
		);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const res = await handler(
				new Request("http://localhost/api/oauth/reauth/anthropic", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ accountId }),
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(store).toHaveBeenCalled();
			expect(res.status).toBe(500);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			store.mockRestore();
			begin.mockRestore();
		}
	});
});

// ---------------------------------------------------------------------------
// Anthropic reauth callback handler
// ---------------------------------------------------------------------------

describe("createAnthropicReauthCallbackHandler", () => {
	let dbOps: DatabaseOperations;
	const stubConfig = {
		getRuntime: () => ({ clientId: "test-client-id" }),
	} as unknown as import("@clankermux/config").Config;

	let handler: (req: Request) => Promise<Response>;

	beforeAll(async () => {
		dbOps = new DirectDbOps(tmpDb.next());
		handler = createAnthropicReauthCallbackHandler(dbOps, stubConfig);
	});

	afterAll(async () => {
		try {
			await dbOps?.close();
		} finally {
			tmpDb.cleanup();
		}
	});

	it("should return 400 for non-POST method", async () => {
		const req = new Request(
			"http://localhost/api/oauth/reauth/anthropic/callback",
			{
				method: "GET",
			},
		);

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toMatch(/post/i);
	});

	it("should return 400 when sessionId is missing", async () => {
		const req = new Request(
			"http://localhost/api/oauth/reauth/anthropic/callback",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: "some-auth-code" }),
			},
		);

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toBeDefined();
	});

	it("should return 400 when code is missing", async () => {
		const req = new Request(
			"http://localhost/api/oauth/reauth/anthropic/callback",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					sessionId: "00000000-0000-0000-0000-000000000000",
				}),
			},
		);

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toBeDefined();
	});

	it("should return 400 when OAuth session is not found in DB (expired)", async () => {
		const req = new Request(
			"http://localhost/api/oauth/reauth/anthropic/callback",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					sessionId: "deadbeef-dead-dead-dead-deaddeadbeef",
					code: "some-auth-code",
				}),
			},
		);

		const res = await handler(req);
		expect(res.status).toBe(400);
		const data = await res.json();
		expect(data.error).toMatch(/session/i);
	});

	// A usage-endpoint 429 recorded under the OLD credentials outlives them: the
	// marker lives in the usage cache, keyed by account id. The access recheck
	// honours that deadline instead of spending a request against it, so a marker
	// carried across a reauth would defer the first check of the new token until
	// a window the new token was never subject to had expired.
	it("restarts usage polling so nothing learned under the old credentials outlives them", async () => {
		const accountId = "11111111-1111-4111-8111-111111111111";
		const sessionId = "22222222-2222-4222-8222-222222222222";
		const restarted: string[] = [];
		registerPollingRestarter(
			"anthropic-reauth-usage-restart-test",
			async (id) => {
				restarted.push(id);
				return true;
			},
		);
		const completeReauth = spyOn(
			OAuthFlow.prototype,
			"completeReauth",
		).mockResolvedValue(undefined);
		try {
			await dbOps
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, access_token, refresh_token) VALUES (?, ?, 'anthropic', ?, 'old-at', 'old-rt')",
					[accountId, "reauth-target", Date.now()],
				);
			await dbOps.createOAuthSession(
				sessionId,
				"reauth-target",
				"test-verifier",
				"claude-oauth",
			);

			const res = await handler(
				new Request("http://localhost/api/oauth/reauth/anthropic/callback", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ sessionId, code: "some-auth-code" }),
				}),
			);

			expect(res.status).toBe(200);
			expect(completeReauth).toHaveBeenCalled();
			expect(restarted).toContain(accountId);
		} finally {
			completeReauth.mockRestore();
			// There is no unregister counterpart; leave an inert entry behind rather
			// than a recorder other suites would feed.
			registerPollingRestarter(
				"anthropic-reauth-usage-restart-test",
				async () => false,
			);
		}
	});

	it("still completes the reauth when deleting the used session fails", async () => {
		const accountId = "44444444-4444-4444-8444-444444444444";
		const sessionId = "55555555-5555-4555-8555-555555555555";
		const completeReauth = spyOn(
			OAuthFlow.prototype,
			"completeReauth",
		).mockResolvedValue(undefined);
		const cleanup = spyOn(dbOps, "deleteOAuthSession").mockRejectedValue(
			new Error("SQLITE_BUSY: database is locked"),
		);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			await dbOps
				.getAdapter()
				.run(
					"INSERT INTO accounts (id, name, provider, created_at, access_token, refresh_token) VALUES (?, ?, 'anthropic', ?, 'old-at', 'old-rt')",
					[accountId, "reauth-cleanup-failure", Date.now()],
				);
			await dbOps.createOAuthSession(
				sessionId,
				"reauth-cleanup-failure",
				"test-verifier",
				"claude-oauth",
			);

			const res = await handler(
				new Request("http://localhost/api/oauth/reauth/anthropic/callback", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ sessionId, code: "some-auth-code" }),
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(cleanup).toHaveBeenCalledWith(sessionId);
			expect(res.status).toBe(200);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			cleanup.mockRestore();
			completeReauth.mockRestore();
		}
	});
});
