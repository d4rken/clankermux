/**
 * Usage ceilings end to end through `handleProxy`: what reaches the upstream
 * and what the client gets. Every case counts the upstream sends, because a
 * ceiling that answers the right status after sending anyway has failed.
 *
 * Fake API-key accounts and a mock upstream only; the usage cache is seeded
 * directly.
 */
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import { handleResponsesRequest } from "@clankermux/openai-responses-adapter";
import { usageCache } from "@clankermux/providers";
import type { Account } from "@clankermux/types";
import { clearAnthropicBurstThrottle } from "../handlers/burst-cooldown";
import { resetRateLimitProbeGatesForTests } from "../handlers/rate-limit-cooldown";
import { resetOverloadHoldSlots } from "../overload-hold";
import { clearProviderOverloadCooldown } from "../provider-overload-cooldown";
import { isUsageCeilingResponse } from "../usage-ceiling";
import {
	callHandleProxy,
	makeAccount,
	makeContext,
	upstreamOnlyFetch,
} from "./fixtures/proxy-terminal-harness";
import { handleProxy, routingAttempts } from "./fixtures/routing-harness";

const MODEL = "claude-sonnet-4-5";
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const seeded = new Set<string>();
function seedUsage(
	accountId: string,
	fiveHour: number,
	weekly: number,
	opts: { ageMs?: number; fiveHourResetMs?: number; limits?: unknown[] } = {},
): void {
	seeded.add(accountId);
	const data = {
		five_hour: {
			utilization: fiveHour,
			resets_at: iso(opts.fiveHourResetMs ?? Date.now() + 2 * HOUR),
		},
		seven_day: { utilization: weekly, resets_at: iso(Date.now() + 90 * HOUR) },
		...(opts.limits ? { limits: opts.limits } : {}),
	};
	if (opts.ageMs)
		usageCache.setWithAgeForTests(accountId, data as never, opts.ageMs);
	else usageCache.set(accountId, data as never);
}

function makeRequest(body: Record<string, unknown> = {}): Request {
	return new Request("https://proxy.local/v1/messages", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: MODEL,
			messages: [{ role: "user", content: "hello" }],
			max_tokens: 16,
			...body,
		}),
	});
}

function ok200(): Response {
	return new Response(
		JSON.stringify({
			id: "msg_1",
			type: "message",
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			model: MODEL,
			stop_reason: "end_turn",
			usage: { input_tokens: 10, output_tokens: 5 },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

function unauthorized(): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: { type: "authentication_error", message: "bad token" },
		}),
		{ status: 401, headers: { "content-type": "application/json" } },
	);
}

/** The mock upstream, recording which account's key each send carried. */
function upstream(handler: (key: string | null) => Response) {
	const sends: Array<string | null> = [];
	globalThis.fetch = upstreamOnlyFetch(async (input) => {
		const key =
			input instanceof Request ? input.headers.get("x-api-key") : null;
		sends.push(key);
		return handler(key);
	});
	return sends;
}

/**
 * Accounts as selection reads them, and as the per-send re-read returns
 * them: `dispatched` overrides what `getAccount` answers, which is how a
 * ceiling set after selection reaches the send.
 */
function contextFor(
	accounts: Account[],
	dispatched: (account: Account) => Account = (a) => a,
) {
	const ctx = makeContext(accounts);
	(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
		async (id: string) => {
			const account = accounts.find((a) => a.id === id);
			return account ? dispatched(account) : null;
		},
	);
	return ctx;
}

async function send(ctx: ReturnType<typeof makeContext>, req = makeRequest()) {
	return callHandleProxy(req, new URL(req.url), ctx);
}

function labels(ctx: ReturnType<typeof makeContext>): string[] {
	return (ctx.recorder.recordSynthetic.mock.calls as unknown[][]).map(
		(call) => call[2] as string,
	);
}

type CeilingBody = {
	error: {
		type: string;
		earliest_known_reset_at: string | null;
		excluded_accounts: Array<{
			name: string;
			recovers_at: string | null;
			blockers: Array<{
				reason: string;
				axis: string;
				family: string | null;
				ceiling_pct: number | null;
				utilization_pct: number | null;
				resets_at: string | null;
			}>;
		}>;
	};
};

describe("usage-ceiling enforcement through handleProxy", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeAll(async () => {
		await import("./fixtures/routing-harness");
	});

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		clearProviderOverloadCooldown();
		clearAnthropicBurstThrottle();
		resetOverloadHoldSlots();
		resetRateLimitProbeGatesForTests();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		for (const id of seeded) usageCache.delete(id);
		seeded.clear();
	});

	it("stops every request against an unchanged reading at the ceiling", async () => {
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		seedUsage(capped.id, 60, 10);
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped]);

		for (let i = 0; i < 3; i++) {
			const response = await send(ctx);
			expect(response.status).toBe(429);
			expect(response.headers.get("x-clankermux-pool-status")).toBe(
				"usage-ceiling",
			);
		}
		expect(sends).toEqual([]);
		expect(labels(ctx)).toEqual([
			"usage_ceiling",
			"usage_ceiling",
			"usage_ceiling",
		]);
	});

	it("routes around a capped account to an uncapped one", async () => {
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			priority: 0,
			usage_ceiling_weekly_pct: 50,
		});
		const free = makeAccount({
			name: "Borrower",
			api_key: "key-free",
			priority: 1,
		});
		seedUsage(capped.id, 5, 55);
		seedUsage(free.id, 5, 55);
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, free]);

		for (let i = 0; i < 2; i++) expect((await send(ctx)).status).toBe(200);
		expect(sends).toEqual(["key-free", "key-free"]);
	});

	it("stops once an under-ceiling reading is older than its freshness bound", async () => {
		const capped = makeAccount({
			api_key: "key-capped",
			usage_ceiling_5h_pct: 80,
		});
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped]);

		seedUsage(capped.id, 20, 10, { ageMs: 60_000 });
		expect((await send(ctx)).status).toBe(200);

		// No poll cadence is registered, so the bound is twice the 150 s
		// Anthropic read gap.
		seedUsage(capped.id, 20, 10, { ageMs: 301_000 });
		const response = await send(ctx);
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("60");
		const body = (await response.json()) as CeilingBody;
		expect(body.error.earliest_known_reset_at).toBeNull();
		expect(body.error.excluded_accounts[0].blockers).toEqual([
			{
				reason: "usage_unknown",
				axis: "five_hour",
				family: null,
				ceiling_pct: 80,
				utilization_pct: null,
				resets_at: null,
			},
		]);
		expect(sends).toHaveLength(1);
	});

	it("refuses at the send a ceiling set between selection and dispatch", async () => {
		const account = makeAccount({ name: "Owner", api_key: "key-a" });
		const resetMs = Date.now() + 30_000;
		seedUsage(account.id, 70, 10, { fiveHourResetMs: resetMs });
		const sends = upstream(() => ok200());
		const ctx = contextFor([account], (a) => ({
			...a,
			usage_ceiling_5h_pct: 60,
		}));

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(response.status).toBe(429);
		// A deadline inside the re-check ceiling is advertised as it is.
		const retryAfter = Number(response.headers.get("retry-after"));
		expect(retryAfter).toBeGreaterThan(0);
		expect(retryAfter).toBeLessThanOrEqual(30);
		const body = (await response.json()) as CeilingBody;
		expect(body.error.type).toBe("rate_limit_error");
		expect(body.error.earliest_known_reset_at).toBe(iso(resetMs));
		expect(body.error.excluded_accounts).toEqual([
			{
				name: "Owner",
				recovers_at: iso(resetMs),
				blockers: [
					{
						reason: "at_ceiling",
						axis: "five_hour",
						family: null,
						ceiling_pct: 60,
						utilization_pct: 70,
						resets_at: iso(resetMs),
					},
				],
			},
		]);

		const calls = ctx.recorder.recordSynthetic.mock.calls as unknown[][];
		expect(calls.map((c) => c[2])).toEqual(["usage_ceiling"]);
		// Nothing left the proxy, so no upstream attempt is counted.
		expect((calls[0][0] as { failoverAttempts: number }).failoverAttempts).toBe(
			0,
		);
		const row = routingAttempts(ctx).find((a) => a.account_id === account.id);
		expect(row).toMatchObject({
			kind: "local_reject",
			outgoing_model: null,
			status: 429,
			error: "usage_ceiling",
		});
	});

	it("fails over to the next candidate when the first is capped at the send", async () => {
		const first = makeAccount({ api_key: "key-first", priority: 0 });
		const second = makeAccount({ api_key: "key-second", priority: 1 });
		seedUsage(first.id, 70, 10);
		seedUsage(second.id, 70, 10);
		const sends = upstream(() => ok200());
		const ctx = contextFor([first, second], (a) =>
			a.id === first.id ? { ...a, usage_ceiling_5h_pct: 60 } : a,
		);

		expect((await send(ctx)).status).toBe(200);
		expect(sends).toEqual(["key-second"]);
		// The refused first candidate sent nothing, so the served send is the
		// request's first dispatched attempt.
		const begun = ctx.recorder.begin.mock.calls as unknown[][];
		expect(begun).toHaveLength(1);
		expect(begun[0][0]).toMatchObject({ failoverAttempts: 0 });
	});

	it("answers the ceiling 429 when every candidate is capped at the send", async () => {
		const first = makeAccount({ name: "A", api_key: "key-first", priority: 0 });
		const second = makeAccount({
			name: "B",
			api_key: "key-second",
			priority: 1,
		});
		seedUsage(first.id, 70, 10);
		seedUsage(second.id, 10, 95);
		const sends = upstream(() => ok200());
		const ctx = contextFor([first, second], (a) => ({
			...a,
			usage_ceiling_5h_pct: 60,
			usage_ceiling_weekly_pct: 90,
		}));

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(response.status).toBe(429);
		const body = (await response.json()) as CeilingBody;
		expect(body.error.excluded_accounts.map((e) => e.name)).toEqual(["A", "B"]);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("keeps the real terminal when another candidate failed upstream", async () => {
		const first = makeAccount({ api_key: "key-first", priority: 0 });
		const second = makeAccount({ api_key: "key-second", priority: 1 });
		seedUsage(first.id, 70, 10);
		seedUsage(second.id, 10, 10);
		const sends = upstream(() => unauthorized());
		const ctx = contextFor([first, second], (a) =>
			a.id === first.id ? { ...a, usage_ceiling_5h_pct: 60 } : a,
		);

		await expect(send(ctx)).rejects.toThrow();
		expect(sends).toEqual(["key-second"]);
		expect(labels(ctx)).toEqual(["all_accounts_failed"]);
	});

	it("keeps the real terminal when the gate held one account and the other failed", async () => {
		const capped = makeAccount({
			api_key: "key-capped",
			priority: 0,
			usage_ceiling_5h_pct: 60,
		});
		const other = makeAccount({ api_key: "key-other", priority: 1 });
		seedUsage(capped.id, 70, 10);
		seedUsage(other.id, 10, 10);
		const sends = upstream(() => unauthorized());
		const ctx = contextFor([capped, other]);

		await expect(send(ctx)).rejects.toThrow();
		expect(sends).toEqual(["key-other"]);
		expect(labels(ctx)).toEqual(["all_accounts_failed"]);
	});

	it("lets a family wall answer for a pool it emptied alongside the ceiling, naming the held account", async () => {
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const spent = makeAccount({ name: "Spent", api_key: "key-spent" });
		const ceilingResetMs = Date.now() + 2 * HOUR;
		seedUsage(capped.id, 70, 10, { fiveHourResetMs: ceilingResetMs });
		seedUsage(spent.id, 2, 60, {
			limits: [
				{
					kind: "weekly_scoped",
					group: "weekly",
					percent: 100,
					resets_at: iso(Date.now() + 90 * HOUR),
					scope: { model: { id: null, display_name: "Fable" } },
					is_active: true,
				},
			],
		});
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, spent]);

		const response = await send(ctx, makeRequest({ model: "claude-fable-5" }));
		expect(sends).toEqual([]);
		expect(response.status).toBe(429);
		expect(response.headers.get("x-clankermux-pool-status")).toBe(
			"family-weekly-exhausted",
		);
		// The held account recovers first, so it dates the retry advice.
		const body = (await response.json()) as {
			error: { message: string; earliest_known_reset_at: string };
		};
		expect(body.error.earliest_known_reset_at).toBe(iso(ceilingResetMs));
		expect(body.error.message).toContain("usage ceiling");
		expect(body.error.message).toContain("Owner");
		expect(body.error.message).not.toContain("All available accounts");
		expect(labels(ctx)).toEqual(["family_weekly_exhausted"]);
	});

	it("answers a mix of a held account and a cooling one with the pool terminal", async () => {
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const cooling = makeAccount({
			name: "Cooling",
			api_key: "key-cooling",
			rate_limited_until: Date.now() + 10 * 60_000,
		});
		seedUsage(capped.id, 70, 10);
		seedUsage(cooling.id, 10, 10);
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, cooling]);

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(response.status).toBe(503);
		expect(isUsageCeilingResponse(response)).toBe(false);
		const body = (await response.json()) as {
			error: { accounts: Array<{ name: string; reason: string }> };
		};
		expect(
			Object.fromEntries(body.error.accounts.map((a) => [a.name, a.reason])),
		).toEqual({ Owner: "usage_ceiling", Cooling: "rate_limited" });
		expect(labels(ctx)).toEqual(["pool_exhausted"]);
	});

	it("answers the ceiling 429 when the cooling account is held at its ceiling too", async () => {
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const cooling = makeAccount({
			name: "Cooling",
			api_key: "key-cooling",
			rate_limited_until: Date.now() + 10 * 60_000,
			usage_ceiling_weekly_pct: 50,
		});
		seedUsage(capped.id, 70, 10);
		seedUsage(cooling.id, 10, 55);
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, cooling]);

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(isUsageCeilingResponse(response)).toBe(true);
		const body = (await response.json()) as CeilingBody;
		expect(body.error.excluded_accounts.map((e) => e.name).sort()).toEqual([
			"Cooling",
			"Owner",
		]);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("answers the pool terminal when a held account's cooldown outlasts its ceiling", async () => {
		const ownerReset = Date.now() + HOUR;
		const cooledUntil = Date.now() + 30 * 60_000;
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const cooling = makeAccount({
			name: "Cooling",
			api_key: "key-cooling",
			rate_limited_until: cooledUntil,
			usage_ceiling_5h_pct: 60,
		});
		seedUsage(capped.id, 70, 10, { fiveHourResetMs: ownerReset });
		seedUsage(cooling.id, 70, 10, {
			fiveHourResetMs: Date.now() + 5 * 60_000,
		});
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, cooling]);

		const response = await send(ctx);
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
		// The cooling account serves once its cooldown lifts, not when its
		// ceiling's window resets five minutes from now.
		expect(body.error.next_available_at).toBe(iso(cooledUntil));
		expect(
			Object.fromEntries(
				body.error.accounts.map((a) => [a.name, [a.reason, a.available_at]]),
			),
		).toEqual({
			Owner: ["usage_ceiling", iso(ownerReset)],
			Cooling: ["rate_limited", iso(cooledUntil)],
		});
		expect(labels(ctx)).toEqual(["pool_exhausted"]);
	});

	it("advertises a cooling account's later or unknown ceiling recovery in the pool terminal", async () => {
		const laterReset = Date.now() + 2 * HOUR;
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const cooling = makeAccount({
			name: "Cooling",
			api_key: "key-cooling",
			rate_limited_until: Date.now() + 10 * 60_000,
		});
		const heldLater = makeAccount({
			name: "HeldLater",
			api_key: "key-held-later",
			rate_limited_until: Date.now() + 5 * 60_000,
			usage_ceiling_5h_pct: 60,
		});
		const heldUnknown = makeAccount({
			name: "HeldUnknown",
			api_key: "key-held-unknown",
			rate_limited_until: Date.now() + 5 * 60_000,
			usage_ceiling_5h_pct: 60,
		});
		seedUsage(capped.id, 70, 10, { fiveHourResetMs: Date.now() + 3 * HOUR });
		seedUsage(cooling.id, 10, 10);
		seedUsage(heldLater.id, 70, 10, { fiveHourResetMs: laterReset });
		// No reading for HeldUnknown: its ceiling holds it on unknown usage.
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, cooling, heldLater, heldUnknown]);

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(response.status).toBe(503);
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
		const byName = Object.fromEntries(
			body.error.accounts.map((a) => [a.name, [a.reason, a.available_at]]),
		);
		expect(byName.HeldLater).toEqual(["usage_ceiling", iso(laterReset)]);
		expect(byName.HeldUnknown).toEqual(["usage_ceiling", null]);
		expect(byName.Cooling?.[0]).toBe("rate_limited");
		expect(body.error.next_available_at).toBe(byName.Cooling?.[1]);
		expect(labels(ctx)).toEqual(["pool_exhausted"]);
	});

	it("answers the ceiling 429 beside a paused account, which no clock brings back", async () => {
		const capped = makeAccount({
			name: "Owner",
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const paused = makeAccount({
			name: "Paused",
			api_key: "key-paused",
			paused: true,
		});
		seedUsage(capped.id, 70, 10);
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, paused]);

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(isUsageCeilingResponse(response)).toBe(true);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("lets a usage throttle answer before the ceiling", async () => {
		const capped = makeAccount({
			api_key: "key-capped",
			usage_ceiling_5h_pct: 60,
		});
		const paced = makeAccount({ api_key: "key-paced" });
		seedUsage(capped.id, 70, 10);
		// 90% one hour into a 5h window: far ahead of pace.
		seedUsage(paced.id, 90, 5, { fiveHourResetMs: Date.now() + 4 * HOUR });
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped, paced]);
		ctx.config = {
			...ctx.config,
			getUsageThrottlingFiveHourEnabled: () => true,
		} as never;

		const response = await send(ctx);
		expect(sends).toEqual([]);
		expect(labels(ctx)).toEqual(["usage_throttled"]);
		expect(response.status).not.toBe(429);
	});

	it("answers /v1/responses with the ceiling 429 in the OpenAI error shape", async () => {
		const capped = makeAccount({
			name: "Owner",
			provider: "codex",
			api_key: null,
			refresh_token: "rt",
			access_token: "at",
			expires_at: Date.now() + HOUR,
			usage_ceiling_weekly_pct: 50,
		});
		const resetMs = Date.now() + 90 * HOUR;
		seeded.add(capped.id);
		usageCache.set(capped.id, {
			seven_day: { utilization: 60, resets_at: iso(resetMs) },
		} as never);
		const sends = upstream(() => ok200());
		const ctx = contextFor([capped]);
		const req = new Request("https://proxy.local/v1/responses", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: "gpt-5.5-codex",
				input: "hello",
				stream: false,
			}),
		});

		const response = await handleResponsesRequest(
			req,
			new URL(req.url),
			handleProxy as never,
			ctx,
		);

		expect(sends).toEqual([]);
		expect(response.status).toBe(429);
		expect(response.headers.get("x-clankermux-pool-status")).toBe(
			"usage-ceiling",
		);
		expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
		const body = (await response.json()) as {
			error: { type: string; code: string; message: string };
		};
		expect(body.error.type).toBe("rate_limit_error");
		expect(body.error.code).toBe("rate_limit_error");
		expect(body.error.message).toContain("usage ceiling");
		expect(body.error.message).toContain("Owner");
	});

	for (const marker of [
		"x-clankermux-auto-refresh",
		"x-clankermux-keepalive",
	] as const) {
		it(`answers an internal ${marker} probe of a held account with the ceiling 429`, async () => {
			const capped = makeAccount({
				api_key: "key-capped",
				usage_ceiling_5h_pct: 60,
			});
			seedUsage(capped.id, 70, 10);
			const sends = upstream(() => ok200());
			const ctx = contextFor([capped]);
			const req = new Request("http://internal.clankermux/v1/messages", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-clankermux-account-id": capped.id,
					"x-clankermux-bypass-session": "true",
					[marker]: "true",
				},
				body: JSON.stringify({
					model: MODEL,
					messages: [{ role: "user", content: "hello" }],
					max_tokens: 1,
				}),
			});

			const response = await handleProxy(
				req,
				new URL(req.url),
				ctx,
				null,
				null,
				true,
			);

			expect(sends).toEqual([]);
			expect(isUsageCeilingResponse(response)).toBe(true);
		});
	}

	it("keeps the upstream's answer when the ceiling refuses a repair resend", async () => {
		const account = makeAccount({ api_key: "key-a" });
		seedUsage(account.id, 70, 10);
		let capped = false;
		const sends = upstream(() => {
			// The owner's use, observed between the two sends of one attempt.
			capped = true;
			return new Response(
				JSON.stringify({
					type: "error",
					error: {
						type: "invalid_request_error",
						message:
							"messages.1.content.0: Invalid `signature` in `thinking` block",
					},
				}),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		});
		const ctx = contextFor([account], (a) =>
			capped ? { ...a, usage_ceiling_5h_pct: 60 } : a,
		);

		const response = await send(
			ctx,
			makeRequest({
				messages: [
					{ role: "user", content: "hello" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "hmm", signature: "stale" },
							{ type: "text", text: "hi" },
						],
					},
					{ role: "user", content: "again" },
				],
			}),
		);
		expect(sends).toHaveLength(1);
		// The first send reached the upstream, so its own refusal answers: the
		// ceiling 429 would claim nothing was sent.
		expect(response.status).toBe(400);
		expect(isUsageCeilingResponse(response)).toBe(false);
		expect(await response.text()).toContain("Invalid `signature`");
		expect(labels(ctx)).toEqual([]);
		const rows = routingAttempts(ctx).filter(
			(a) => a.account_id === account.id,
		);
		expect(rows.map((a) => [a.kind, a.status, a.error])).toEqual([
			["upstream_send", 400, expect.stringContaining("400")],
			["local_reject", 429, "usage_ceiling"],
		]);
	});

	it("refuses a ceiling reached while the send was being prepared, leaving no upstream marker", async () => {
		const account = makeAccount({ name: "Owner", api_key: "key-a" });
		seedUsage(account.id, 70, 10);
		const sends = upstream(() => ok200());
		const ctx = makeContext([account]);
		// Selection and the send's first read see no ceiling; the last read
		// before the wire does.
		let reads = 0;
		(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
			async (id: string) => {
				if (id !== account.id) return null;
				reads++;
				return reads >= 2 ? { ...account, usage_ceiling_5h_pct: 60 } : account;
			},
		);
		const leases = spyOn(usageCache, "beginQuotaUse");
		try {
			const response = await send(ctx);
			expect(sends).toEqual([]);
			expect(isUsageCeilingResponse(response)).toBe(true);
			expect(leases).not.toHaveBeenCalled();
		} finally {
			leases.mockRestore();
		}
		expect(routingAttempts(ctx)).toEqual([
			expect.objectContaining({
				account_id: account.id,
				kind: "local_reject",
				outgoing_model: null,
				status: 429,
				error: "usage_ceiling",
			}),
		]);
		expect(labels(ctx)).toEqual(["usage_ceiling"]);
	});

	it("refuses an account disabled while the send was being prepared", async () => {
		const account = makeAccount({ name: "Owner", api_key: "key-a" });
		seedUsage(account.id, 10, 10);
		const sends = upstream(() => ok200());
		const ctx = makeContext([account]);
		let reads = 0;
		(ctx.dbOps as unknown as Record<string, unknown>).getAccount = mock(
			async (id: string) => {
				if (id !== account.id) return null;
				reads++;
				return reads >= 2 ? { ...account, disabled: true } : account;
			},
		);

		await send(ctx).catch(() => null);
		expect(sends).toEqual([]);
		expect(routingAttempts(ctx)).toEqual([
			expect.objectContaining({
				kind: "local_reject",
				outgoing_model: null,
				status: 403,
				error: "Account was disabled before dispatch",
			}),
		]);
	});
});
