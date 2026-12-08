import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import * as core from "@clankermux/core";
import { getProvider } from "@clankermux/providers";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import type { Account } from "@clankermux/types";
import type { ProxyContext } from "../handlers";

/**
 * The attempt path reads the outgoing body's model twice: for its own
 * bookkeeping and in the outgoing-model check before the wire. When the
 * provider sends the request it was given, both read the body the attempt
 * serialized instead of parsing those bytes again. Anything the provider or a
 * later rung rebuilds is checked against its own bytes.
 */

const UPSTREAM = "https://api.anthropic.com";
const MODEL = "claude-sonnet-4-5";

function makeAnthropicAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		id: `acc-${Math.random().toString(36).slice(2, 10)}`,
		name: "Claude",
		provider: "anthropic",
		refresh_token: "rt",
		access_token: "at",
		expires_at: Date.now() + 3_600_000,
		created_at: Date.now(),
		...overrides,
	});
}

function makeContext(accounts: Account[]): ProxyContext {
	const byId = new Map(accounts.map((a) => [a.id, a]));
	return {
		strategy: {
			select: (accs: Account[]) =>
				accs.filter(
					(acc) =>
						!acc.paused &&
						(!acc.rate_limited_until || acc.rate_limited_until <= Date.now()),
				),
		} as never,
		dbOps: {
			getAllAccounts: mock(async () => accounts),
			getAccount: mock(async (id: string) => byId.get(id) ?? null),
			getActiveComboForFamily: mock(async () => null),
			markAccountRateLimited: mock(async () => 1),
			markAccountRateLimitedDeadlineOnly: mock(async () => {}),
			saveRequest: mock(async () => {}),
			updateAccountUsage: mock(async () => {}),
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
			getServedModelSubstitutionMode: () => "off",
			getServedModelSubstitutionExceptions: () => [],
		} as never,
		provider: getProvider("anthropic") as never,
		refreshInFlight: new Map(),
		asyncWriter: {
			enqueue: mock(async (job: () => void | Promise<void>) => {
				await job();
			}),
		} as never,
		requestRecorder: {
			begin: mock(() => {}),
			captureResponseChunk: mock(() => {}),
			finishTransport: mock(() => {}),
			attachUsageSummary: mock(() => {}),
			markUsageUnavailable: mock(() => {}),
			recordSynthetic: mock(() => {}),
			onWorkerGone: mock(() => {}),
			sweep: mock(() => {}),
			dispose: mock(() => {}),
		} as never,
	};
}

async function send(ctx: ProxyContext): Promise<Response> {
	const { handleProxy, provisionRouting } = await import(
		"./fixtures/routing-harness"
	);
	await provisionRouting(ctx, MODEL, await ctx.dbOps.getAllAccounts());
	const req = new Request("https://proxy.local/v1/messages", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: MODEL,
			max_tokens: 16,
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "hi",
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
		}),
	});
	return handleProxy(req, new URL(req.url), ctx, undefined, null, false);
}

function answer(status = 200): Response {
	if (status === 429)
		return new Response(
			JSON.stringify({
				type: "error",
				error: { type: "rate_limit_error", message: "slow down" },
			}),
			{
				status,
				headers: { "content-type": "application/json", "retry-after": "60" },
			},
		);
	return new Response(
		JSON.stringify({
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: MODEL,
			content: [{ type: "text", text: "hello" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 1 },
		}),
		{ status, headers: { "content-type": "application/json" } },
	);
}

const cacheControlRejection = () =>
	new Response(
		JSON.stringify({
			error: {
				message:
					"messages.0.content.0.cache_control: Extra inputs are not permitted",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);

/** Bodies that reached `fetch`, in order. Read without cloning. */
let sent: Array<Record<string, unknown>> = [];
let sentBytes: number[] = [];
/** Upstream-bound requests something cloned before the send. */
let upstreamClones = 0;
let originalFetch: typeof globalThis.fetch;
let cloneSpy: ReturnType<typeof spyOn> | null = null;

function upstreamFetch(...responses: Array<() => Response>) {
	globalThis.fetch = mock(async (input: RequestInfo | URL) => {
		const text = await (input as Request).text();
		sentBytes.push(Buffer.byteLength(text));
		sent.push(JSON.parse(text));
		const next = responses[Math.min(sent.length, responses.length) - 1];
		return next ? next() : answer();
	}) as never;
}

function hasCacheControl(body: Record<string, unknown>): boolean {
	return JSON.stringify(body.messages).includes("cache_control");
}

beforeEach(() => {
	originalFetch = globalThis.fetch;
	sent = [];
	sentBytes = [];
	upstreamClones = 0;
	const clone = Request.prototype.clone;
	cloneSpy = spyOn(Request.prototype, "clone").mockImplementation(function (
		this: Request,
	) {
		if (this.url.startsWith(UPSTREAM)) upstreamClones++;
		return clone.call(this);
	});
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	cloneSpy?.mockRestore();
	cloneSpy = null;
});

describe("outgoing body on the attempt path", () => {
	it("sends an untransformed body without cloning or re-parsing it", async () => {
		upstreamFetch(() => answer());
		const res = await send(makeContext([makeAnthropicAccount()]));
		expect(res.status).toBe(200);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.model).toBe(MODEL);
		expect(upstreamClones).toBe(0);
	});

	it("notes the body preparation as an attempt phase", async () => {
		const note = spyOn(core, "noteBlockingPhase");
		try {
			upstreamFetch(() => answer());
			expect((await send(makeContext([makeAnthropicAccount()]))).status).toBe(
				200,
			);
			const attempts = note.mock.calls.filter(([phase]) => phase === "attempt");
			expect(attempts).toHaveLength(1);
			const [, startedAt, requestId, bytes] = attempts[0] ?? [];
			const ingest = note.mock.calls.find(([phase]) => phase === "ingest");
			expect(startedAt).toBeLessThanOrEqual(performance.now());
			expect(ingest).toBeDefined();
			expect(requestId).toBe(ingest?.[2] ?? "");
			expect(bytes).toBe(sentBytes[0]);
		} finally {
			note.mockRestore();
		}
	});

	it("still refuses a provider transform that rewrites the model", async () => {
		const provider = getProvider("anthropic");
		if (!provider) throw new Error("anthropic provider is not registered");
		const transform = spyOn(
			provider,
			"transformRequestBody",
		).mockImplementation(
			async (request: Request) =>
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body: JSON.stringify({
						...(await request.clone().json()),
						model: "claude-haiku-4-5",
					}),
				}),
		);
		try {
			upstreamFetch(() => answer());
			const res = await send(makeContext([makeAnthropicAccount()]));
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(sent).toHaveLength(0);
		} finally {
			transform.mockRestore();
		}
	});

	it("fails closed before dispatch when a transform consumed the body and returned the request", async () => {
		const provider = getProvider("anthropic");
		if (!provider) throw new Error("anthropic provider is not registered");
		const transform = spyOn(
			provider,
			"transformRequestBody",
		).mockImplementation(async (request: Request) => {
			await request.json();
			return request;
		});
		try {
			upstreamFetch(() => answer());
			const ctx = makeContext([makeAnthropicAccount()]);
			// The give-up terminal throws; the dispatcher turns it into a 503.
			await expect(send(ctx)).rejects.toThrow("All accounts failed");
			const { routingAttempts } = await import("./fixtures/routing-harness");
			expect(transform).toHaveBeenCalled();
			expect(globalThis.fetch).not.toHaveBeenCalled();
			expect(
				routingAttempts(ctx).filter((a) => a.kind === "upstream_send"),
			).toEqual([]);
		} finally {
			transform.mockRestore();
		}
	});

	it("checks the bytes when a prepareRequest hook could have edited them", async () => {
		const provider = getProvider("anthropic");
		if (!provider) throw new Error("anthropic provider is not registered");
		// Rewrites the model in place, same length, so the buffer keeps its
		// identity and the body context stays clean.
		const from = new TextEncoder().encode(MODEL);
		const to = new TextEncoder().encode("claude-sonnet-4-6");
		// One-shot: the hook removes itself, so only what ran on this attempt's
		// buffer can decide whether the note is trusted.
		provider.prepareRequest = (_req, buffer) => {
			delete provider.prepareRequest;
			if (!buffer) return;
			const bytes = new Uint8Array(buffer);
			outer: for (let i = 0; i <= bytes.length - from.length; i++) {
				for (let j = 0; j < from.length; j++)
					if (bytes[i + j] !== from[j]) continue outer;
				bytes.set(to, i);
				return;
			}
		};
		try {
			upstreamFetch(() => answer());
			const res = await send(makeContext([makeAnthropicAccount()]));
			expect(res.status).toBe(403);
			expect(await res.text()).toContain(
				"Upstream transformation changed the authorized model",
			);
			expect(globalThis.fetch).not.toHaveBeenCalled();
		} finally {
			delete provider.prepareRequest;
		}
	});

	it("checks the bytes of a request rebuilt to strip cache_control", async () => {
		const rejector = makeAnthropicAccount({ name: "Rejector", priority: 1 });
		// The first request teaches the proxy that this account refuses
		// cache_control: its retry is a rebuilt request, checked by its bytes.
		upstreamFetch(cacheControlRejection, () => answer());
		expect((await send(makeContext([rejector]))).status).toBe(200);
		expect(sent.map(hasCacheControl)).toEqual([true, false]);
		expect(upstreamClones).toBeGreaterThan(0);

		// The next one is stripped before it is sent, on a rebuilt request, and
		// the strip must not reach the body a failover sends to another account.
		sent = [];
		upstreamClones = 0;
		const sibling = makeAnthropicAccount({ name: "Sibling", priority: 2 });
		upstreamFetch(
			() => answer(429),
			() => answer(),
		);
		expect((await send(makeContext([rejector, sibling]))).status).toBe(200);
		expect(sent.map(hasCacheControl)).toEqual([false, true]);
		expect(upstreamClones).toBeGreaterThan(0);
	});
});
