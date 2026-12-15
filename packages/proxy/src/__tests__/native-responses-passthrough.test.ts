import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import {
	type Account,
	NATIVE_RESPONSES_REQUEST_HEADER,
	NATIVE_RESPONSES_RESPONSE_HEADER,
	type NativeResponsesContext,
	type RequestMeta,
	setNativeResponsesMetaContext,
	setNativeResponsesRequestContext,
} from "@clankermux/types";
import { setCodexTransientHoldOverrideForTests } from "../codex-transient-hold";
import type { ProxyContext } from "../handlers";
import { configureLiteralRoute } from "./fixtures/routing-harness";

mock.module("../inline-worker", () => ({ EMBEDDED_WORKER_CODE: "" }));

/**
 * Stage A native Responses passthrough — per-attempt branch in
 * proxyWithAccount (driven end-to-end through handleProxy so the
 * Request→RequestMeta re-keying in proxy.ts is covered too):
 * - codex account + native context → upstream fetch receives the ORIGINAL
 *   Responses body (model override / built-in tools intact) and the response
 *   comes back as raw Codex SSE with the marker. This holds whatever the client
 *   asked for: the upstream transport is SSE either way, and the adapter
 *   reduces it to one JSON document for a non-streaming client.
 * - non-codex account (same request) → receives the TRANSLATED body.
 */

async function callHandleProxy(req: Request, url: URL, ctx: ProxyContext) {
	const { handleProxy } = await import("./fixtures/routing-harness");
	return handleProxy(req, url, ctx);
}

function makeAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		name: "account",
		refresh_token: "rt-token",
		access_token: "at-token",
		expires_at: Date.now() + 3_600_000,
		created_at: Date.now(),
		...overrides,
	});
}

function makeCodexAccount(overrides: Partial<Account> = {}): Account {
	return makeAccount({
		id: "codex-1",
		name: "Codex",
		provider: "codex",
		refresh_token: "rt-codex",
		access_token: "at-codex",
		expires_at: Date.now() + 3_600_000,
		...overrides,
	});
}

function makeContext(accounts: Account[]): ProxyContext {
	const byId = new Map(accounts.map((a) => [a.id, a]));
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
		} as never,
		// Fallback provider for unregistered provider names ("test-provider"):
		// pass-through transforms with a deterministic upstream URL.
		provider: {
			name: "test-provider",
			canHandle: () => true,
			buildUrl: () => "https://upstream.local/v1/messages",
			prepareHeaders: () => new Headers(),
			transformRequestBody: null,
			processResponse: async (r: Response) => r,
			parseRateLimit: () => ({
				isRateLimited: false,
				resetTime: undefined,
				statusHeader: undefined,
				remaining: undefined,
			}),
			// Real classification, not a constant false: the recorded row's
			// is_stream and the whole streaming analytics path hang off this, so a
			// harness that always says "not a stream" would hide exactly the
			// regression the integration lane below exists to catch.
			isStreamingResponse: (response: Response) =>
				response.headers.get("content-type")?.includes("text/event-stream") ??
				false,
		} as never,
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

const NATIVE_RESPONSES_BODY = {
	model: "gpt-5.5-codex",
	instructions: "Be brief.",
	input: [
		{
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "native marker hello" }],
		},
	],
	tools: [{ type: "web_search" }],
	stream: true,
};

function makeNativeContext(
	overrides: Partial<NativeResponsesContext> = {},
): NativeResponsesContext {
	return {
		nativeBody: JSON.stringify(NATIVE_RESPONSES_BODY),
		...overrides,
	};
}

/** The synthetic /v1/messages request the responses adapter would forward. */
function makeTranslatedRequest(nativeCtx?: NativeResponsesContext): Request {
	const req = new Request("https://proxy.local/v1/messages", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "claude-sonnet-4-5",
			messages: [{ role: "user", content: "translated marker hello" }],
			max_tokens: 16,
			stream: true,
		}),
	});
	if (nativeCtx) {
		setNativeResponsesRequestContext(req, nativeCtx);
	}
	return req;
}

const rawCodexSse = [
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

describe("native Codex stream failure routing", () => {
	let originalFetch: typeof globalThis.fetch;
	beforeEach(() => {
		originalFetch = globalThis.fetch;
		// A native stream that fails before any content buys its account one held
		// retry (codex-transient-hold.ts). At the real 30s the only-account case
		// below would outrun bun's per-test timeout.
		setCodexTransientHoldOverrideForTests(1);
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
		setCodexTransientHoldOverrideForTests(null);
	});

	// Hands `upstream` only the Codex backend's requests. Anything else in the
	// process, such as the pricing catalogue's models.dev download that a cost
	// estimate can start mid-request, gets a 404 and is neither counted nor sent.
	function mockCodexUpstream(upstream: (auth: string) => Response) {
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			if (!(input instanceof Request) || !input.url.includes("chatgpt.com"))
				return new Response(null, { status: 404 });
			return upstream(input.headers.get("authorization") ?? "");
		}) as never;
	}

	it("remembers an HTTP 503 after failing over within the request", async () => {
		const first = makeCodexAccount({
			id: crypto.randomUUID(),
			access_token: "first",
		});
		const second = makeCodexAccount({
			id: crypto.randomUUID(),
			access_token: "second",
		});
		const ctx = makeContext([first, second]);
		const calls: string[] = [];
		mockCodexUpstream((auth) => {
			calls.push(auth);
			return auth === "Bearer first"
				? Response.json(
						{ error: { code: "server_error", message: "Unavailable" } },
						{ status: 503 },
					)
				: new Response(rawCodexSse);
		});
		for (let i = 0; i < 2; i++) {
			const req = makeTranslatedRequest(makeNativeContext());
			const res = await callHandleProxy(req, new URL(req.url), ctx);
			expect(await res.text()).toBe(rawCodexSse);
		}
		expect(calls).toEqual(["Bearer first", "Bearer second", "Bearer second"]);
		expect(ctx.dbOps.markAccountRateLimited).not.toHaveBeenCalled();
	});

	for (const [event, payload] of [
		["error", { type: "error", error: { type: "server_error" } }],
		["error", { type: "error", code: "service_unavailable_error" }],
		[
			"response.failed",
			{
				type: "response.failed",
				response: { error: { code: "server_error" } },
			},
		],
		// Codex's overload pair, verbatim off the wire: the code is what the
		// collector reports, and it does not repeat the type.
		[
			"error",
			{
				type: "error",
				error: {
					type: "service_unavailable_error",
					code: "server_is_overloaded",
				},
			},
		],
		[
			"response.failed",
			{
				type: "response.failed",
				response: { error: { code: "server_is_overloaded" } },
			},
		],
	] as const) {
		it(`routes the next request away from ${event} ${JSON.stringify(payload)}`, async () => {
			const id = crypto.randomUUID();
			const first = makeCodexAccount({ id, access_token: "first" });
			const second = makeCodexAccount({
				id: `${id}-sibling`,
				access_token: "second",
			});
			const ctx = makeContext([first, second]);
			const calls: string[] = [];
			const failedSse =
				'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial output"}\n\n' +
				`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
			mockCodexUpstream((auth) => {
				calls.push(auth);
				return new Response(auth === "Bearer first" ? failedSse : rawCodexSse);
			});

			const req = makeTranslatedRequest(makeNativeContext());
			const res = await callHandleProxy(req, new URL(req.url), ctx);
			expect(await res.text()).toBe(failedSse);
			expect(calls).toEqual(["Bearer first"]);

			const retry = makeTranslatedRequest(makeNativeContext());
			const retried = await callHandleProxy(retry, new URL(retry.url), ctx);
			expect(await retried.text()).toBe(rawCodexSse);
			expect(calls).toEqual(["Bearer first", "Bearer second"]);
			expect(first.rate_limited_until).toBeNull();
			expect(ctx.dbOps.markAccountRateLimited).not.toHaveBeenCalled();
		});
	}

	it("keeps a failed account available when it is the only eligible account", async () => {
		const account = makeCodexAccount({ id: crypto.randomUUID() });
		const ctx = makeContext([account]);
		let calls = 0;
		mockCodexUpstream(() => {
			calls++;
			return new Response(
				calls === 1
					? 'event: error\ndata: {"type":"error","error":{"type":"server_error"}}\n\n'
					: rawCodexSse,
			);
		});
		for (let i = 0; i < 2; i++) {
			const req = makeTranslatedRequest(makeNativeContext());
			const res = await callHandleProxy(req, new URL(req.url), ctx);
			const body = await res.text();
			if (i === 1) expect(body).toBe(rawCodexSse);
		}
		// Three: the first request holds and retries the same account (nobody else
		// to try), which succeeds, and the second request goes to it again.
		expect(calls).toBe(3);
	});

	for (const [label, body] of [
		[
			"permission error",
			'event: error\ndata: {"type":"error","error":{"type":"permission_error"}}\n\n',
		],
		[
			"incomplete response",
			'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
		],
		[
			"literal error text",
			`event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"server_error service_unavailable_error"}\n\n${rawCodexSse}`,
		],
	] as const) {
		it(`does not demote an account for ${label}`, async () => {
			const first = makeCodexAccount({
				id: crypto.randomUUID(),
				access_token: "first",
			});
			const second = makeCodexAccount({
				id: crypto.randomUUID(),
				access_token: "second",
			});
			const ctx = makeContext([first, second]);
			const calls: string[] = [];
			mockCodexUpstream((auth) => {
				calls.push(auth);
				return new Response(calls.length === 1 ? body : rawCodexSse);
			});
			for (let i = 0; i < 2; i++) {
				const req = makeTranslatedRequest(makeNativeContext());
				const res = await callHandleProxy(req, new URL(req.url), ctx);
				await res.text();
			}
			expect(calls).toEqual(["Bearer first", "Bearer first"]);
		});
	}
});

function codexSseResponse() {
	// Deliberately NO content-type header: the real Codex backend frequently
	// omits it on SSE responses (the provider applies a fix-up). Mocking it
	// here previously masked a live bug where native responses took the
	// non-stream path and usage collection never ran.
	return new Response(rawCodexSse, {
		status: 200,
	});
}

function isProxyCall(input: RequestInfo | URL): boolean {
	const url = input instanceof Request ? input.url : String(input);
	return (
		url.includes("chatgpt.com") ||
		url.includes("upstream.local") ||
		url.includes("/v1/messages")
	);
}

describe("native Responses passthrough (Stage A, request leg)", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("codex account → upstream receives the NATIVE body, response is raw marked SSE", async () => {
		const codex = makeCodexAccount();
		let capturedBody: string | null = null;
		let capturedNativeHeader: string | null = null;

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				const upstreamReq = input as Request;
				capturedBody = await upstreamReq.clone().text();
				capturedNativeHeader = upstreamReq.headers.get(
					NATIVE_RESPONSES_REQUEST_HEADER,
				);
				return codexSseResponse();
			},
		) as never;

		const ctx = makeContext([codex]);
		const req = makeTranslatedRequest(makeNativeContext());
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(200);
		expect(capturedBody).not.toBeNull();
		const upstreamBody = JSON.parse(capturedBody ?? "{}");
		// The ORIGINAL Responses body went upstream (lightly patched) — built-in
		// tool types survive, no Anthropic messages array.
		expect(upstreamBody.tools).toEqual([{ type: "web_search" }]);
		expect(upstreamBody.model).toBe("gpt-5.5-codex");
		expect(upstreamBody.messages).toBeUndefined();
		expect(JSON.stringify(upstreamBody)).toContain("native marker hello");
		expect(JSON.stringify(upstreamBody)).not.toContain(
			"translated marker hello",
		);
		expect(upstreamBody.stream).toBe(true);
		expect(upstreamBody.store).toBe(false);
		// The internal native flag is an in-proxy relay signal only — it must be
		// stripped before the request leaves for the Codex backend.
		expect(capturedNativeHeader).toBeNull();

		// Response leg: raw Codex-Responses SSE, marked for the adapter.
		expect(res.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBe("1");
		const resText = await res.text();
		expect(resText).toContain("response.created");
		expect(resText).not.toContain("message_start");
	});

	it("non-codex account with the same native context → upstream receives the TRANSLATED body", async () => {
		const generic = makeAccount({
			id: "generic-1",
			name: "Generic",
			provider: "test-provider" as Account["provider"],
			api_key: "test-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
		});
		let capturedBody: string | null = null;
		let capturedNativeHeader: string | null = null;

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				const upstreamReq = input as Request;
				capturedBody = await upstreamReq.clone().text();
				capturedNativeHeader = upstreamReq.headers.get(
					NATIVE_RESPONSES_REQUEST_HEADER,
				);
				return new Response(
					JSON.stringify({
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "hi" }],
						model: "claude-sonnet-4-5",
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		) as never;

		const ctx = makeContext([generic]);
		const req = makeTranslatedRequest(makeNativeContext());
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(200);
		expect(capturedBody).not.toBeNull();
		const upstreamBody = JSON.parse(capturedBody ?? "{}");
		// Translated Anthropic body — untouched by the native side-channel.
		expect(Array.isArray(upstreamBody.messages)).toBe(true);
		expect(JSON.stringify(upstreamBody)).toContain("translated marker hello");
		expect(JSON.stringify(upstreamBody)).not.toContain("native marker hello");
		expect(capturedNativeHeader).toBeNull();
		expect(res.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBeNull();
	});

	it("non-streaming client on a codex account → still the NATIVE body, forced to stream upstream", async () => {
		const codex = makeCodexAccount();
		let capturedBody: string | null = null;

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				capturedBody = await (input as Request).clone().text();
				return codexSseResponse();
			},
		) as never;

		const ctx = makeContext([codex]);
		const req = makeTranslatedRequest(
			makeNativeContext({
				nativeBody: JSON.stringify({
					...NATIVE_RESPONSES_BODY,
					stream: false,
				}),
			}),
		);
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(200);
		expect(capturedBody).not.toBeNull();
		const upstreamBody = JSON.parse(capturedBody ?? "{}");
		// The client's `stream: false` does not cost it the native path: the
		// double translation is skipped exactly as for a streaming client, and the
		// provider forces the SSE transport the backend serves reliably. The
		// adapter turns that SSE back into one JSON document.
		expect(JSON.stringify(upstreamBody)).toContain("native marker hello");
		expect(JSON.stringify(upstreamBody)).not.toContain(
			"translated marker hello",
		);
		expect(upstreamBody.tools).toEqual([{ type: "web_search" }]);
		expect(upstreamBody.stream).toBe(true);
		expect(upstreamBody.store).toBe(false);
		expect(res.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBe("1");
	});

	it("non-streaming client: failover to a non-codex sibling still uses the TRANSLATED body", async () => {
		const codex = makeCodexAccount({ priority: 0 });
		const generic = makeAccount({
			id: "generic-3",
			name: "Generic3",
			provider: "test-provider" as Account["provider"],
			api_key: "test-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
			priority: 1,
		});
		const bodiesByTarget: Record<string, string> = {};

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				const upstreamReq = input as Request;
				const text = await upstreamReq.clone().text();
				if (upstreamReq.url.includes("chatgpt.com")) {
					bodiesByTarget.codex = text;
					return new Response(JSON.stringify({ error: "unauthorized" }), {
						status: 401,
						headers: { "content-type": "application/json" },
					});
				}
				bodiesByTarget.generic = text;
				return new Response(
					JSON.stringify({
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "hi" }],
						model: "claude-sonnet-4-5",
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		) as never;

		const ctx = makeContext([codex, generic]);
		const req = makeTranslatedRequest(
			makeNativeContext({
				nativeBody: JSON.stringify({
					...NATIVE_RESPONSES_BODY,
					stream: false,
				}),
			}),
		);
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(200);
		// The native body is a per-attempt choice; the translated Anthropic buffer
		// is still intact for an account that cannot speak Responses.
		expect(bodiesByTarget.codex).toContain("native marker hello");
		expect(bodiesByTarget.generic).toContain("translated marker hello");
		expect(bodiesByTarget.generic).not.toContain("native marker hello");
		expect(res.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBeNull();
	});

	it("failover: codex 401 with native body, then non-codex sibling gets the translated body", async () => {
		const codex = makeCodexAccount({ priority: 0 });
		const generic = makeAccount({
			id: "generic-2",
			name: "Generic2",
			provider: "test-provider" as Account["provider"],
			api_key: "test-key",
			refresh_token: "",
			access_token: null,
			expires_at: null,
			priority: 1,
		});
		const bodiesByTarget: Record<string, string> = {};

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				const upstreamReq = input as Request;
				const text = await upstreamReq.clone().text();
				if (upstreamReq.url.includes("chatgpt.com")) {
					bodiesByTarget.codex = text;
					return new Response(JSON.stringify({ error: "unauthorized" }), {
						status: 401,
						headers: { "content-type": "application/json" },
					});
				}
				bodiesByTarget.generic = text;
				return new Response(
					JSON.stringify({
						id: "msg_1",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "hi" }],
						model: "claude-sonnet-4-5",
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			},
		) as never;

		const ctx = makeContext([codex, generic]);
		const req = makeTranslatedRequest(makeNativeContext());
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(200);
		// Per-attempt decision: the codex attempt went native, the failover
		// sibling re-entered the branch and picked the translated buffer.
		expect(bodiesByTarget.codex).toContain("native marker hello");
		expect(bodiesByTarget.codex).toContain("web_search");
		expect(bodiesByTarget.generic).toContain("translated marker hello");
		expect(bodiesByTarget.generic).not.toContain("native marker hello");
	});

	it("Stage B marker survival: full round-trip keeps the marker through forwardToClient/sanitization with the raw body byte-identical", async () => {
		// The /v1/responses adapter (Stage B) keys its passthrough decision on
		// this marker — it must survive every Response reconstruction between
		// CodexProvider.processResponse and the handleProxy caller (forwardToClient
		// + proxy header sanitization only strip encoding/length headers).
		const codex = makeCodexAccount();

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				return codexSseResponse();
			},
		) as never;

		const ctx = makeContext([codex]);
		const req = makeTranslatedRequest(makeNativeContext());
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(200);
		expect(res.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBe("1");
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		// Raw Codex SSE, byte-identical — no translation happened anywhere.
		const text = await res.text();
		expect(text).toBe(rawCodexSse);
	});

	it("applies the frozen literal routing target to the native body", async () => {
		const codex = makeCodexAccount();
		let capturedBody: string | null = null;

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				capturedBody = await (input as Request).clone().text();
				return codexSseResponse();
			},
		) as never;

		const { proxyWithAccount } = await import("./fixtures/routing-harness");
		const ctx = makeContext([codex]);
		await configureLiteralRoute(ctx, "gpt-5.4", codex.id, "gpt-5.4-override");
		const req = makeTranslatedRequest();
		const requestBodyBuffer = await req.clone().arrayBuffer();
		const requestMeta: RequestMeta = {
			id: "req-override-1",
			method: "POST",
			path: "/v1/messages",
			timestamp: Date.now(),
		};
		setNativeResponsesMetaContext(requestMeta, makeNativeContext());

		const res = await proxyWithAccount(
			req,
			new URL(req.url),
			codex,
			requestMeta,
			requestBodyBuffer,
			() => undefined,
			0,
			ctx,
		);

		expect(res?.status).toBe(200);
		expect(capturedBody).not.toBeNull();
		const upstreamBody = JSON.parse(capturedBody ?? "{}");
		// Native body forwarded with the override patched into `.model`; the rest
		// of the native payload survives.
		expect(upstreamBody.model).toBe("gpt-5.4-override");
		expect(upstreamBody.tools).toEqual([{ type: "web_search" }]);
		expect(JSON.stringify(upstreamBody)).toContain("native marker hello");
	});

	it("rejects corrupt nativeBody before any upstream send", async () => {
		const codex = makeCodexAccount();
		let capturedBody: string | null = null;
		let capturedNativeHeader: string | null = null;

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				const upstreamReq = input as Request;
				capturedBody = await upstreamReq.clone().text();
				capturedNativeHeader = upstreamReq.headers.get(
					NATIVE_RESPONSES_REQUEST_HEADER,
				);
				return codexSseResponse();
			},
		) as never;

		const ctx = makeContext([codex]);
		const req = makeTranslatedRequest(
			makeNativeContext({ nativeBody: "{not json" }),
		);
		const res = await callHandleProxy(req, new URL(req.url), ctx);

		expect(res.status).toBe(400);
		expect(capturedBody).toBeNull();
		expect(capturedNativeHeader).toBeNull();
	});
});

/**
 * Recording outcome for the native path. The premature-SSE-termination check
 * keys on `message_start`, which a healthy native Codex stream never emits — and
 * the path it sees is NOT `/v1/responses`: the adapter rewrites the request to
 * `/v1/messages` before handleProxy ever runs, so a path-only exclusion misses
 * every production native stream and records it as `stream_truncated_mid_content`.
 * Driven through `handleResponsesRequest` so the routing is the production one.
 */
describe("native Responses passthrough — request recording", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	function nativeResponsesRequest(): Request {
		return new Request("https://proxy.local/v1/responses", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(NATIVE_RESPONSES_BODY),
		});
	}

	it("records a successful native Codex stream as a SUCCESS, not a truncated stream", async () => {
		const { handleResponsesRequest } = await import(
			"@clankermux/openai-responses-adapter"
		);
		const { handleProxy } = await import("./fixtures/routing-harness");

		globalThis.fetch = mock(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!isProxyCall(input)) return originalFetch(input as never, init);
				return codexSseResponse();
			},
		) as never;

		const ctx = makeContext([makeCodexAccount()]);
		const finishTransport = ctx.requestRecorder.finishTransport as unknown as {
			mock: { calls: unknown[][] };
		};
		const req = nativeResponsesRequest();
		const res = await handleResponsesRequest(
			req,
			new URL(req.url),
			handleProxy as never,
			ctx,
		);

		expect(res.status).toBe(200);
		// Drain so the single-reader passthrough runs its inline analytics.
		const text = await res.text();
		expect(text).toContain("response.completed");
		expect(text).not.toContain("message_start");

		const outcomes = finishTransport.mock.calls.map((call) => ({
			outcome: call[1],
			reason: call[2],
		}));
		expect(outcomes.length).toBeGreaterThan(0);
		for (const o of outcomes) {
			expect(o.reason).not.toBe("stream_truncated_mid_content");
			expect(o.outcome).toBe("success");
		}
	});
});

/**
 * Non-streaming client, end to end: adapter handler → real handleProxy →
 * analytics passthrough → adapter extraction. The upstream is a mocked Codex
 * backend serving genuine Responses SSE, so this covers the part no unit test
 * can — that consuming the SSE inside the adapter leaves the proxy's accounting
 * intact. Three things are easy to get wrong here and each is asserted per
 * terminal kind: the client must get the backend's own envelope, the row must
 * still describe an SSE upstream, and reading the stream to its end must record
 * a clean completion carrying the backend's exact token counts rather than a
 * client disconnect with a bytes/4 estimate.
 */
describe("native Responses passthrough — non-streaming client (integration)", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	// Long enough that a bytes/4 estimate (~100 tokens) could never be mistaken
	// for the backend's reported 7 output tokens.
	const OUTPUT_TEXT =
		"Sure — here is a paragraph of model output that is comfortably longer " +
		"than four times the reported output-token count, so an estimate cannot " +
		"pass for the real number.";

	function terminalResponse(status: string) {
		return {
			id: "resp_backend_native",
			object: "response",
			status,
			model: "gpt-5.5-codex",
			output: [
				{
					type: "message",
					id: "msg_backend_native",
					role: "assistant",
					status: status === "completed" ? "completed" : "incomplete",
					content: [{ type: "output_text", text: OUTPUT_TEXT }],
				},
			],
			usage: {
				input_tokens: 11,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens: 7,
				total_tokens: 18,
			},
		};
	}

	function nativeSse(type: string, response: Record<string, unknown>): string {
		return [
			"event: response.created",
			`data: ${JSON.stringify({
				type: "response.created",
				response: { id: response.id, model: response.model },
			})}`,
			"",
			"event: response.output_text.delta",
			`data: ${JSON.stringify({
				type: "response.output_text.delta",
				delta: OUTPUT_TEXT,
			})}`,
			"",
			`event: ${type}`,
			`data: ${JSON.stringify({ type, response })}`,
			"",
			"",
		].join("\n");
	}

	function nonStreamingResponsesRequest(): Request {
		return new Request("https://proxy.local/v1/responses", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...NATIVE_RESPONSES_BODY, stream: false }),
		});
	}

	for (const [type, status] of [
		["response.completed", "completed"],
		["response.incomplete", "incomplete"],
		["response.failed", "failed"],
	] as const) {
		it(`${type}: client gets the terminal envelope, the row stays a stream with exact usage`, async () => {
			const { handleResponsesRequest } = await import(
				"@clankermux/openai-responses-adapter"
			);
			const { handleProxy } = await import("./fixtures/routing-harness");
			const { drainPendingUsageFinalizers } = await import(
				"../response-handler"
			);
			const response = terminalResponse(status);

			globalThis.fetch = mock(
				async (input: RequestInfo | URL, init?: RequestInit) => {
					if (!isProxyCall(input)) return originalFetch(input as never, init);
					// No content-type, like the real backend — the provider's fix-up is
					// what makes this classify as a stream downstream.
					return new Response(nativeSse(type, response), { status: 200 });
				},
			) as never;

			const ctx = makeContext([makeCodexAccount()]);
			const recorder = ctx.requestRecorder as unknown as {
				begin: { mock: { calls: unknown[][] } };
				finishTransport: { mock: { calls: unknown[][] } };
				attachUsageSummary: { mock: { calls: unknown[][] } };
			};

			const req = nonStreamingResponsesRequest();
			const res = await handleResponsesRequest(
				req,
				new URL(req.url),
				handleProxy as never,
				ctx,
			);

			// 1. The client gets one JSON document: the backend's own envelope,
			// including its honest status, and no SSE framing.
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/json");
			expect(await res.json()).toEqual(response);

			// 2. is_stream describes the UPSTREAM transport, which was SSE.
			const meta = recorder.begin.mock.calls[0]?.[0] as { isStream: boolean };
			expect(meta).toBeDefined();
			expect(meta.isStream).toBe(true);

			// 3. Reading the stream to EOF inside the adapter is a clean TRANSPORT
			// completion, not the client disconnect a cancel() would have recorded
			// — that is what this assertion has always been about, so no outcome
			// here may ever be "disconnect" or "timeout".
			//
			// The success/error value is a separate question, and it follows the
			// RESPONSE rather than the transport: a backend that returned 200
			// headers and then declared `response.failed` did not succeed, and
			// recording it as a success left the dashboard showing green during
			// exactly the incident an operator would be looking at.
			// `response.incomplete` is treated the same way — it stopped short of
			// what was asked for. Only `response.completed` is a success.
			const outcomes = recorder.finishTransport.mock.calls.map((call) => ({
				outcome: call[1],
				reason: call[2],
			}));
			expect(outcomes.length).toBeGreaterThan(0);
			// Only `response.failed` is an error. `response.incomplete` is a normal
			// outcome the client is fully informed about — the translated path
			// renders the same upstream condition as Anthropic
			// `stop_reason: "max_tokens"` and records a success, so treating it as
			// an error here would make one condition a success or a failure purely
			// by which internal path served it.
			const expectedOutcome = type === "response.failed" ? "error" : "success";
			const expectedReason =
				type === "response.failed"
					? "native_responses_stream_failed"
					: undefined;
			for (const o of outcomes) {
				expect(o.outcome).not.toBe("disconnect");
				expect(o.outcome).not.toBe("timeout");
				expect(o.outcome).toBe(expectedOutcome);
				expect(o.reason).toBe(expectedReason);
			}

			// 4. Usage comes from the terminal event verbatim — no bytes/4 floor,
			// which for incomplete/failed is exactly what a cancelled stream would
			// have produced.
			await drainPendingUsageFinalizers(2_000);
			const summary = recorder.attachUsageSummary.mock.calls[0]?.[1] as {
				usage: { inputTokens?: number; outputTokens?: number };
				outputApproximate?: boolean;
			};
			expect(summary).toBeDefined();
			expect(summary.usage.outputTokens).toBe(7);
			expect(summary.usage.inputTokens).toBe(11);
			expect(summary.outputApproximate).toBeFalsy();
		});
	}
});
