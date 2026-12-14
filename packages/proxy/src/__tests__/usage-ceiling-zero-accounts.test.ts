/**
 * The usage-ceiling 429 against the other zero-accounts terminals, through
 * `handleProxy`: the size 400 the context-window gate can answer with, the
 * last-resort relaxation, and a pin's scope. Every case counts the upstream
 * sends.
 *
 * Fake accounts and a mock upstream only; the usage cache is seeded directly.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { usageCache } from "@clankermux/providers";
import {
	makeAccount as canonicalAccount,
	mockFetch,
} from "@clankermux/test-support";
import type { Account } from "@clankermux/types";
import type { ProxyContext } from "../handlers";
import { resetRateLimitProbeGatesForTests } from "../handlers/rate-limit-cooldown";
import { setOverloadHoldBudgetOverrideForTests } from "../overload-hold";
import {
	applyProviderOverloadCooldown,
	clearProviderOverloadCooldown,
} from "../provider-overload-cooldown";
import { isUsageCeilingResponse } from "../usage-ceiling";

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

async function callHandleProxy(req: Request, ctx: ProxyContext) {
	const { handleProxy } = await import("./fixtures/routing-harness");
	return handleProxy(req, new URL(req.url), ctx, "key-1", "test-key");
}

let idCounter = 0;
function makeAccount(overrides: Partial<Account> = {}): Account {
	idCounter++;
	return canonicalAccount({
		id: `ceiling-zero-${idCounter}`,
		name: "account",
		api_key: "test-key",
		refresh_token: "",
		created_at: Date.now(),
		...overrides,
	});
}

const seeded = new Set<string>();
/** Anthropic windows with the 5h one at `fiveHour` percent. */
function seedAnthropic(id: string, fiveHour: number): void {
	seeded.add(id);
	usageCache.set(id, {
		five_hour: { utilization: fiveHour, resets_at: iso(Date.now() + 2 * HOUR) },
		seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
	} as never);
}
/** A Codex weekly window at `weekly` percent. */
function seedCodex(id: string, weekly: number): void {
	seeded.add(id);
	usageCache.set(id, {
		seven_day: { utilization: weekly, resets_at: iso(Date.now() + 90 * HOUR) },
	} as never);
}

// gpt-5.5's window is 272K; the gate excludes above 97% of it (263,840), the
// last-resort relaxation admits up to the full window.
function sizedRequest(tokens: number): Request {
	return new Request("https://proxy.local/v1/messages", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "gpt-5.5",
			messages: [{ role: "user", content: "x".repeat((tokens - 16) * 3) }],
			max_tokens: 16,
		}),
	});
}
const TOO_LARGE = 350_000;
const RELAX_BAND = 268_000;

function normalRequest(): Request {
	return new Request("https://proxy.local/v1/messages", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "claude-opus-4-7",
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 16,
		}),
	});
}

type PinCfg = {
	pinnedAccountId: string | null;
	pinnedProviders: string[] | null;
};

function makeContext(
	accounts: Account[],
	pin: PinCfg | null = null,
): ProxyContext {
	return {
		strategy: {
			select: (accs: Account[]) => {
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
			getAccount: mock(
				async (id: string) => accounts.find((a) => a.id === id) ?? null,
			),
			getActiveComboForFamily: mock(async () => null),
			getApiKeyPin: mock(async () => ({
				malformed: false,
				...(pin ?? { pinnedAccountId: null, pinnedProviders: null }),
			})),
			markAccountRateLimited: mock(async () => 1),
			markAccountRateLimitedDeadlineOnly: mock(async () => {}),
			saveRequest: mock(async () => {}),
			updateAccountUsage: mock(async () => {}),
			updateAccountRateLimitMeta: mock(async () => {}),
			resetConsecutiveRateLimits: mock(async () => {}),
			getAdapter: mock(() => ({
				run: mock(async () => {}),
				get: mock(async () => null),
			})),
		} as never,
		runtime: { port: 8080, clientId: "test" } as never,
		config: {
			getUsageThrottlingFiveHourEnabled: () => false,
			getUsageThrottlingWeeklyEnabled: () => false,
			getCacheWarmingEnabled: () => false,
			getCacheWarmingMinTokens: () => 100_000,
			getStorePayloads: () => false,
		} as never,
		provider: { name: "anthropic", canHandle: () => true } as never,
		refreshInFlight: new Map(),
		asyncWriter: {
			enqueue: mock(async (job: () => void | Promise<void>) => {
				await job();
			}),
		} as never,
		requestRecorder: {
			begin: mock(() => {}),
			hasRecord: mock(() => false),
			captureResponseChunk: mock(() => {}),
			finishTransport: mock(() => {}),
			attachUsageSummary: mock(() => {}),
			markUsageUnavailable: mock(() => {}),
			recordSynthetic: mock(() => {}),
			sweep: mock(() => {}),
			dispose: mock(() => {}),
		} as never,
	};
}

function labels(ctx: ProxyContext): string[] {
	const recorder = ctx.requestRecorder as unknown as {
		recordSynthetic: ReturnType<typeof mock>;
	};
	return (recorder.recordSynthetic.mock.calls as unknown[][]).map(
		(call) => call[2] as string,
	);
}

type CeilingBody = {
	error: {
		type: string;
		earliest_known_reset_at: string | null;
		excluded_accounts: Array<{ name: string }>;
	};
};

describe("the usage-ceiling 429 among the zero-accounts terminals", () => {
	let originalFetch: typeof globalThis.fetch;
	let sends: string[];

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		clearProviderOverloadCooldown();
		resetRateLimitProbeGatesForTests();
		sends = [];
		globalThis.fetch = mockFetch(async (input) => {
			sends.push(input instanceof Request ? input.url : String(input));
			return new Response("unexpected send", { status: 500 });
		});
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		clearProviderOverloadCooldown();
		for (const id of seeded) usageCache.delete(id);
		seeded.clear();
	});

	it("answers the ceiling 429, not the size 400, when a held account could take the request", async () => {
		const codex = makeAccount({ name: "Codex", provider: "codex" });
		const held = makeAccount({ name: "Owner", usage_ceiling_5h_pct: 60 });
		seedAnthropic(held.id, 70);
		const ctx = makeContext([codex, held]);

		const response = await callHandleProxy(sizedRequest(TOO_LARGE), ctx);

		expect(sends).toEqual([]);
		expect(isUsageCeilingResponse(response)).toBe(true);
		expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
		const body = (await response.json()) as CeilingBody;
		expect(body.error.excluded_accounts.map((e) => e.name)).toEqual(["Owner"]);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("keeps the size 400 when the held account could not take the request either", async () => {
		const codex = makeAccount({ name: "Codex", provider: "codex" });
		const held = makeAccount({
			name: "Owner",
			provider: "codex",
			usage_ceiling_weekly_pct: 50,
		});
		seedCodex(held.id, 60);
		const ctx = makeContext([codex, held]);

		const response = await callHandleProxy(sizedRequest(TOO_LARGE), ctx);

		expect(sends).toEqual([]);
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: { type: string } };
		expect(body.error.type).toBe("context_window_exceeded");
		expect(labels(ctx)).toEqual(["context_window_exceeded"]);
	});

	it("answers the ceiling 429, not the size 400, when the fitting sibling was cooling and held from the start", async () => {
		const codex = makeAccount({ name: "Codex", provider: "codex" });
		const opus = makeAccount({
			name: "Opus",
			rate_limited_until: Date.now() + 10 * 60_000,
			usage_ceiling_5h_pct: 60,
		});
		seedAnthropic(opus.id, 70);
		const ctx = makeContext([codex, opus]);

		const response = await callHandleProxy(sizedRequest(TOO_LARGE), ctx);

		expect(sends).toEqual([]);
		// Its ceiling lifts two hours from now, after the cooldown.
		expect(isUsageCeilingResponse(response)).toBe(true);
		const body = (await response.json()) as CeilingBody;
		expect(body.error.excluded_accounts.map((e) => e.name)).toEqual(["Opus"]);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("answers the ceiling 429 when every account the hold and the relaxation would try reached its ceiling meanwhile", async () => {
		// The relaxation could send the request to the Codex account in full; the
		// hold waits for Opus's short cooldown. Both reach their ceilings while
		// it waits: Opus's cooldown has expired by the time it wakes, its
		// ceiling has not.
		const codex = makeAccount({
			name: "Codex",
			provider: "codex",
			usage_ceiling_weekly_pct: 50,
		});
		const opus = makeAccount({
			name: "Opus",
			rate_limited_until: Date.now() + 80,
			usage_ceiling_5h_pct: 60,
		});
		seedCodex(codex.id, 10);
		seedAnthropic(opus.id, 10);
		const timer = setTimeout(() => {
			seedCodex(codex.id, 60);
			seedAnthropic(opus.id, 70);
		}, 20);
		const ctx = makeContext([codex, opus]);

		try {
			const response = await callHandleProxy(sizedRequest(RELAX_BAND), ctx);

			expect(sends).toEqual([]);
			expect(isUsageCeilingResponse(response)).toBe(true);
			const body = (await response.json()) as CeilingBody;
			expect(body.error.excluded_accounts.map((e) => e.name).sort()).toEqual([
				"Codex",
				"Opus",
			]);
			expect(labels(ctx)).toEqual(["usage_ceiling"]);
		} finally {
			clearTimeout(timer);
		}
	});

	it("answers the ceiling 429, not the size 400, when the fitting sibling the hold waited for reaches its ceiling meanwhile", async () => {
		// No Codex account fits even the full window; Opus could, once its short
		// cooldown lifts, and reaches its ceiling while the hold waits for it.
		const codex = makeAccount({ name: "Codex", provider: "codex" });
		const opus = makeAccount({
			name: "Opus",
			rate_limited_until: Date.now() + 80,
			usage_ceiling_5h_pct: 60,
		});
		seedAnthropic(opus.id, 10);
		const timer = setTimeout(() => seedAnthropic(opus.id, 70), 20);
		const ctx = makeContext([codex, opus]);

		try {
			const response = await callHandleProxy(sizedRequest(TOO_LARGE), ctx);

			expect(sends).toEqual([]);
			expect(isUsageCeilingResponse(response)).toBe(true);
			expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
			const body = (await response.json()) as CeilingBody;
			expect(body.error.excluded_accounts.map((e) => e.name)).toEqual(["Opus"]);
			expect(labels(ctx)).toEqual(["usage_ceiling"]);
		} finally {
			clearTimeout(timer);
		}
	});

	it("answers the ceiling 429 when the hold's wake attempt is refused at its ceiling at the send", async () => {
		// The hold waits out Opus's short cooldown and re-attempts it; selection
		// reads no ceiling, the send does.
		const codex = makeAccount({ name: "Codex", provider: "codex" });
		const opus = makeAccount({
			name: "Opus",
			rate_limited_until: Date.now() + 80,
		});
		seedAnthropic(opus.id, 70);
		const ctx = makeContext([codex, opus]);
		const getAccount = mock(async (id: string) =>
			id === opus.id
				? { ...opus, usage_ceiling_5h_pct: 60 }
				: id === codex.id
					? codex
					: null,
		);
		(ctx.dbOps as unknown as Record<string, unknown>).getAccount = getAccount;

		const response = await callHandleProxy(sizedRequest(TOO_LARGE), ctx);

		expect(sends).toEqual([]);
		// The wake did reach Opus's send, which re-read the account.
		expect(getAccount.mock.calls.map((c) => c[0])).toContain(opus.id);
		expect(isUsageCeilingResponse(response)).toBe(true);
		const body = (await response.json()) as CeilingBody;
		expect(body.error.excluded_accounts.map((e) => e.name)).toEqual(["Opus"]);
		const recorder = ctx.requestRecorder as unknown as {
			recordSynthetic: ReturnType<typeof mock>;
		};
		const calls = recorder.recordSynthetic.mock.calls as unknown[][];
		expect(calls.map((c) => c[2])).toEqual(["usage_ceiling"]);
		// The refused wake attempt sent nothing, so it is no failover attempt.
		expect((calls[0][0] as { failoverAttempts: number }).failoverAttempts).toBe(
			0,
		);
	});

	it("records a hold's served wake attempt as the first dispatch after a sibling's unsent refusal", async () => {
		const codex = makeAccount({ name: "Codex", provider: "codex" });
		const refused = makeAccount({
			name: "Refused",
			priority: 0,
			rate_limited_until: Date.now() + 80,
		});
		const served = makeAccount({
			name: "Served",
			priority: 1,
			rate_limited_until: Date.now() + 80,
		});
		seedAnthropic(refused.id, 70);
		seedAnthropic(served.id, 10);
		const ctx = makeContext([codex, refused, served]);
		(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
			async (id: string) =>
				id === refused.id
					? { ...refused, usage_ceiling_5h_pct: 60 }
					: ([codex, served].find((a) => a.id === id) ?? null),
		);
		globalThis.fetch = mockFetch(async (input) => {
			sends.push(input instanceof Request ? input.url : String(input));
			return Response.json({
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				model: "claude-opus-4-7",
				stop_reason: "end_turn",
				usage: { input_tokens: 10, output_tokens: 5 },
			});
		});

		const response = await callHandleProxy(sizedRequest(TOO_LARGE), ctx);

		expect(response.status).toBe(200);
		expect(sends).toHaveLength(1);
		const begin = (
			ctx.requestRecorder as unknown as { begin: ReturnType<typeof mock> }
		).begin.mock.calls as unknown[][];
		expect(begin).toHaveLength(1);
		expect(begin[0][0]).toMatchObject({ failoverAttempts: 0 });
	});

	it("answers the overload 529 when the account the overload left is refused at its ceiling at the send", async () => {
		const overloaded = makeAccount({ name: "Opus" });
		const survivor = makeAccount({ name: "Codex", provider: "codex" });
		seedCodex(survivor.id, 60);
		applyProviderOverloadCooldown("anthropic", Date.now() + 2 * HOUR);
		const ctx = makeContext([overloaded, survivor]);
		// Selection reads no ceiling on the survivor; its send does.
		(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
			async (id: string) =>
				id === survivor.id
					? { ...survivor, usage_ceiling_weekly_pct: 50 }
					: id === overloaded.id
						? overloaded
						: null,
		);

		// The overload outlasts the hold budget, so the 529 answers at once.
		setOverloadHoldBudgetOverrideForTests(50);
		let response: Response;
		try {
			response = await callHandleProxy(sizedRequest(1_000), ctx);
		} finally {
			setOverloadHoldBudgetOverrideForTests(null);
		}

		expect(sends).toEqual([]);
		expect(response.status).toBe(529);
		expect(isUsageCeilingResponse(response)).toBe(false);
		const body = (await response.json()) as {
			error: { type: string; providers: string[] };
		};
		expect(body.error.type).toBe("overloaded_error");
		expect(labels(ctx)).toEqual(["provider_overloaded"]);
	});

	it("names every provider's account in the pool terminal a cooling Codex account answers", async () => {
		// Anthropic waits an hour for its ceiling; Codex's ceiling lifts in five
		// minutes but its cooldown runs for thirty. The context's provider is
		// Anthropic.
		const anthropicReset = Date.now() + HOUR;
		const codexCooledUntil = Date.now() + 30 * 60_000;
		const anthropic = makeAccount({ name: "Owner", usage_ceiling_5h_pct: 60 });
		const codex = makeAccount({
			name: "Codex",
			provider: "codex",
			rate_limited_until: codexCooledUntil,
			usage_ceiling_weekly_pct: 50,
		});
		seeded.add(anthropic.id).add(codex.id);
		usageCache.set(anthropic.id, {
			five_hour: { utilization: 70, resets_at: iso(anthropicReset) },
			seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
		} as never);
		usageCache.set(codex.id, {
			seven_day: {
				utilization: 60,
				resets_at: iso(Date.now() + 5 * 60_000),
			},
		} as never);
		const ctx = makeContext([anthropic, codex]);

		const response = await callHandleProxy(sizedRequest(1_000), ctx);

		expect(sends).toEqual([]);
		expect(response.status).toBe(503);
		expect(isUsageCeilingResponse(response)).toBe(false);
		const body = (await response.json()) as {
			error: {
				next_available_at: string | null;
				accounts: Array<{
					name: string;
					reason: string;
					available_at: string | null;
				}>;
			};
		};
		expect(
			Object.fromEntries(
				body.error.accounts.map((a) => [a.name, [a.reason, a.available_at]]),
			),
		).toEqual({
			Owner: ["usage_ceiling", iso(anthropicReset)],
			Codex: ["rate_limited", iso(codexCooledUntil)],
		});
		expect(body.error.next_available_at).toBe(iso(codexCooledUntil));
		expect(labels(ctx)).toEqual(["pool_exhausted"]);
	});

	it("ignores a cooling account outside the key's pin", async () => {
		const held = makeAccount({ name: "Owner", usage_ceiling_5h_pct: 60 });
		const outside = makeAccount({
			name: "Codex",
			provider: "codex",
			rate_limited_until: Date.now() + 10 * 60_000,
		});
		seedAnthropic(held.id, 70);
		const ctx = makeContext([held, outside], {
			pinnedAccountId: null,
			pinnedProviders: ["anthropic"],
		});

		const response = await callHandleProxy(normalRequest(), ctx);

		expect(sends).toEqual([]);
		expect(isUsageCeilingResponse(response)).toBe(true);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("answers the pinned terminal when a cooling account inside the pin could still serve", async () => {
		const held = makeAccount({ name: "Owner", usage_ceiling_5h_pct: 60 });
		const inside = makeAccount({
			name: "Sibling",
			rate_limited_until: Date.now() + 10 * 60_000,
		});
		seedAnthropic(held.id, 70);
		const ctx = makeContext([held, inside], {
			pinnedAccountId: null,
			pinnedProviders: ["anthropic"],
		});

		const response = await callHandleProxy(normalRequest(), ctx);

		expect(sends).toEqual([]);
		expect(isUsageCeilingResponse(response)).toBe(false);
		expect(response.status).toBe(503);
		expect(labels(ctx)).toEqual(["pinned_target_unavailable"]);
	});

	it("does not hold a pinned account whose short cooldown would lift onto its ceiling", async () => {
		const pinned = makeAccount({
			id: "pinned-held",
			name: "Opus",
			rate_limited_until: Date.now() + 200,
			usage_ceiling_5h_pct: 60,
		});
		seedAnthropic(pinned.id, 70);
		const ctx = makeContext([pinned], {
			pinnedAccountId: pinned.id,
			pinnedProviders: null,
		});

		const startedAt = Date.now();
		const response = await callHandleProxy(normalRequest(), ctx);

		expect(Date.now() - startedAt).toBeLessThan(200);
		expect(sends).toEqual([]);
		expect(response.status).toBe(503);
		expect(labels(ctx)).toEqual(["pinned_account_unavailable"]);
	});
});
