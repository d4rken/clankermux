import { describe, expect, spyOn, test } from "bun:test";
import {
	getNativeResponsesRequestContext,
	NATIVE_RESPONSES_RESPONSE_HEADER,
} from "@clankermux/types";
import { handleResponsesRequest } from "../handler";
import type { HandleProxyFn } from "../types";

const ANTHROPIC_MESSAGE_BODY = JSON.stringify({
	id: "msg_1",
	type: "message",
	role: "assistant",
	model: "claude-haiku-4-5",
	content: [{ type: "text", text: "Hello" }],
	stop_reason: "end_turn",
	stop_sequence: null,
	usage: { input_tokens: 10, output_tokens: 5 },
});

describe("handleResponsesRequest", () => {
	test("Test 1: invalid request (no input field) → 400", async () => {
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response("should not be called", { status: 200 });

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({ model: "claude-haiku-4-5" }), // no input
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(400);

		const body = await resp.json();
		expect(body.type).toBe("error");
		expect(body.error.type).toBe("invalid_request_error");
	});

	test("Test 1b: non-boolean `stream` → 400 invalid_request_error naming the field", async () => {
		// `stream` now decides between two very different response legs, so a
		// string "false" must be rejected rather than read as truthy.
		let proxyCalls = 0;
		const mockHandleProxy: HandleProxyFn = async () => {
			proxyCalls++;
			return new Response(ANTHROPIC_MESSAGE_BODY, { status: 200 });
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "gpt-5.5-codex",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: "false",
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(resp.status).toBe(400);
		expect(proxyCalls).toBe(0);
		const body = await resp.json();
		expect(body.error.type).toBe("invalid_request_error");
		expect(body.error.message).toContain("stream");
	});

	test("Test 1c: an absent `stream` field is still accepted (non-stream default)", async () => {
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(200);
	});

	test("Test 2: non-streaming path → calls handleProxy with /v1/messages, returns translated response", async () => {
		// A field rather than a local: the assignment happens inside the proxy
		// callback, and a `let` stays narrowed to its initializer across it.
		const captured: { url: URL | null } = { url: null };

		const mockHandleProxy: HandleProxyFn = async (_req, url) => {
			captured.url = url;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);

		expect(captured.url?.pathname).toBe("/v1/messages");
		expect(resp.status).toBe(200);

		const body = await resp.json();
		expect(body.object).toBe("response");
		expect(Array.isArray(body.output)).toBe(true);
		expect(body.output[0].type).toBe("message");
	});

	test("Test 2b: marks the floor in the in-process context, not in a header", async () => {
		// See the note on `captured` above: assigned from inside the callback.
		const observed: { denyHeader: string | null; floor: unknown } = {
			denyHeader: null,
			floor: undefined,
		};

		const mockHandleProxy: HandleProxyFn = async (req) => {
			observed.denyHeader = req.headers.get(
				"x-clankermux-deny-official-anthropic",
			);
			observed.floor =
				getNativeResponsesRequestContext(req)?.denyDirectOfficialAnthropic;
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: false,
			}),
			headers: { "Content-Type": "application/json" },
		});

		await handleResponsesRequest(req, new URL(req.url), mockHandleProxy, {});

		// Responses traffic may reach a Claude account only through the SDK
		// bridge. The mark rides the unforgeable context; a header would be
		// something a client could send itself.
		expect(observed.floor).toBe(true);
		expect(observed.denyHeader).toBeNull();
	});

	test("Test 3: error passthrough → if handleProxy returns 429, handler returns 429", async () => {
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response("rate limited", { status: 429 });

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(429);
	});

	test("Test 3b: error passthrough keeps the proxy's retry guidance headers", async () => {
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(
				JSON.stringify({
					type: "error",
					error: { type: "pool_exhausted", message: "no capacity" },
				}),
				{
					status: 429,
					headers: {
						"Content-Type": "application/json",
						"Retry-After": "47",
						"x-clankermux-pool-status": "exhausted",
						"anthropic-ratelimit-unified-5h-utilization": "100",
						"x-request-id": "req_internal",
					},
				},
			);

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(429);
		expect(resp.headers.get("Retry-After")).toBe("47");
		expect(resp.headers.get("x-clankermux-pool-status")).toBe("exhausted");
		expect(resp.headers.get("anthropic-ratelimit-unified-5h-utilization")).toBe(
			"100",
		);
		// Allowlisted, not copied wholesale.
		expect(resp.headers.get("x-request-id")).toBeNull();
		expect(resp.headers.get("Content-Type")).toContain("application/json");
		expect(
			((await resp.json()) as { error: { message: string } }).error.message,
		).toBe("no capacity");
	});

	test("Test 3b2: a thrown give-up error paces the 503 it becomes", async () => {
		// The server hands this adapter the raw proxy entry point, so a terminal
		// that throws never passes through the dispatcher that would otherwise
		// attach the pacing.
		const mockHandleProxy: HandleProxyFn = async () => {
			const err = Object.assign(
				new Error("All accounts failed to proxy the request (2 attempted)"),
				{ statusCode: 503, retryAfterSeconds: 23 },
			);
			throw err;
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(503);
		expect(resp.headers.get("Retry-After")).toBe("23");
		const body = (await resp.json()) as {
			error: { type: string; availability_guaranteed: boolean };
		};
		expect(body.error.type).toBe("server_error");
		expect(body.error.availability_guaranteed).toBe(false);
	});

	test("Test 3b2b: only a finite positive integer becomes a Retry-After", async () => {
		// `Retry-After` takes whole seconds, so anything else would go out as a
		// literal NaN / Infinity / -1 / 1.5 and be worse than no header.
		for (const advice of [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			-1,
			0,
			1.5,
			"23",
			null,
		]) {
			const mockHandleProxy: HandleProxyFn = async () => {
				throw Object.assign(new Error("give up"), {
					statusCode: 503,
					retryAfterSeconds: advice,
				});
			};

			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: "Hi" }],
						},
					],
				}),
				headers: { "Content-Type": "application/json" },
			});

			const resp = await handleResponsesRequest(
				req,
				new URL(req.url),
				mockHandleProxy,
				{},
			);
			expect(resp.status).toBe(503);
			expect(resp.headers.get("Retry-After")).toBeNull();
			const body = (await resp.json()) as { error: Record<string, unknown> };
			expect("availability_guaranteed" in body.error).toBe(false);
		}
	});

	test("Test 3b2c: a non-503 throw is not paced", async () => {
		const mockHandleProxy: HandleProxyFn = async () => {
			throw Object.assign(new Error("bad request"), {
				statusCode: 400,
				retryAfterSeconds: 23,
			});
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(400);
		expect(resp.headers.get("Retry-After")).toBeNull();
		const body = (await resp.json()) as { error: Record<string, unknown> };
		expect("availability_guaranteed" in body.error).toBe(false);
	});

	test("Test 3b2d: a proxy refusal reaches the client as invalid_request_error with its reason", async () => {
		const mockHandleProxy: HandleProxyFn = async () => {
			throw Object.assign(new Error("unsupported image source: file"), {
				code: "REQUEST_UNTRANSLATABLE",
				statusCode: 400,
			});
		};
		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});
		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(400);
		expect(await resp.json()).toMatchObject({
			error: {
				message: "unsupported image source: file",
				type: "invalid_request_error",
				code: "invalid_request_error",
			},
		});
	});

	test("Test 3b3: a throw with no advice is serialized exactly as before", async () => {
		const mockHandleProxy: HandleProxyFn = async () => {
			throw Object.assign(new Error("boom"), { statusCode: 503 });
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(503);
		expect(resp.headers.get("Retry-After")).toBeNull();
		const body = (await resp.json()) as {
			error: Record<string, unknown>;
		};
		expect("availability_guaranteed" in body.error).toBe(false);
	});

	test("Test 3c: an error body that never settles still answers the client", async () => {
		// A 503 whose body stream stays open forever: the status is already
		// enough to translate, so the read must not hold the request open until
		// the server's idle timeout drops the connection.
		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"det'));
					},
				}),
				{ status: 503, headers: { "Content-Type": "application/json" } },
			);

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const started = Date.now();
		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(503);
		expect(Date.now() - started).toBeLessThan(10_000);
		const body = (await resp.json()) as { error: { message: string } };
		expect(typeof body.error.message).toBe("string");
		expect(body.error.message.length).toBeGreaterThan(0);
	});

	test("Test 3d: a body whose reader cannot be acquired is handled like a read failure", async () => {
		const mockHandleProxy: HandleProxyFn = async () => {
			const resp = new Response("boom", { status: 502 });
			Object.defineProperty(resp, "body", {
				get: () => ({
					getReader() {
						throw new TypeError("body already locked");
					},
				}),
			});
			return resp;
		};

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.status).toBe(502);
		const body = (await resp.json()) as { error: { message: string } };
		expect(body.error.message).toBe("Unknown error");
	});

	test("Test 4: streaming path → returns a text/event-stream response", async () => {
		const sseBody =
			"event: message_start\ndata: " +
			JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-haiku-4-5",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			}) +
			"\n\n" +
			"event: content_block_start\ndata: " +
			JSON.stringify({
				type: "content_block_start",
				index: 0,
				content_block: { type: "text", text: "" },
			}) +
			"\n\n" +
			"event: content_block_delta\ndata: " +
			JSON.stringify({
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "Hello" },
			}) +
			"\n\n" +
			"event: content_block_stop\ndata: " +
			JSON.stringify({
				type: "content_block_stop",
				index: 0,
			}) +
			"\n\n" +
			"event: message_delta\ndata: " +
			JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 5 },
			}) +
			"\n\n" +
			"event: message_stop\ndata: " +
			JSON.stringify({ type: "message_stop" }) +
			"\n\n";

		const mockHandleProxy: HandleProxyFn = async () =>
			new Response(sseBody, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});

		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream: true,
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			mockHandleProxy,
			{},
		);
		expect(resp.headers.get("content-type")).toContain("text/event-stream");

		// Read body and verify the translation actually ran
		const rawBody = await resp.text();
		expect(rawBody).toContain("response.created");
		expect(rawBody).toContain("response.completed");
	});

	test("a client abort stops the translated stream's heartbeat", async () => {
		const started = spyOn(globalThis, "setInterval");
		const cleared = spyOn(globalThis, "clearInterval");
		try {
			const abort = new AbortController();
			const mockHandleProxy: HandleProxyFn = async (forwarded) =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									`event: message_start\ndata: ${JSON.stringify({
										type: "message_start",
										message: {
											id: "msg_1",
											usage: { input_tokens: 1, output_tokens: 0 },
										},
									})}\n\n`,
								),
							);
							// What fetch does to a response body when its request aborts.
							forwarded.signal.addEventListener(
								"abort",
								() => controller.error(forwarded.signal.reason),
								{ once: true },
							);
						},
					}),
					{ status: 200, headers: { "Content-Type": "text/event-stream" } },
				);
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					input: "Hi",
					stream: true,
				}),
				headers: { "Content-Type": "application/json" },
				signal: abort.signal,
			});

			const resp = await handleResponsesRequest(
				req,
				new URL(req.url),
				mockHandleProxy,
				{},
			);
			const reader = (resp.body as ReadableStream<Uint8Array>).getReader();
			const first = await reader.read();
			expect(new TextDecoder().decode(first.value)).toContain(
				"response.created",
			);

			abort.abort();
			const outcome = await (async () => {
				try {
					for (;;) if ((await reader.read()).done) return "ended";
				} catch {
					return "errored";
				}
			})();
			expect(outcome).toBe("errored");

			const timers = started.mock.results.map((result) => result.value);
			expect(timers.length).toBeGreaterThan(0);
			for (const timer of timers)
				expect(cleared.mock.calls.some(([id]) => id === timer)).toBe(true);
		} finally {
			started.mockRestore();
			cleared.mockRestore();
		}
	});

	describe("native Responses passthrough (Stage B, response leg)", () => {
		// The `response` envelope the backend's terminal event carries — what a
		// non-streaming client must receive verbatim.
		const TERMINAL_RESPONSE = {
			id: "resp_backend_1",
			object: "response",
			status: "completed",
			model: "gpt-5.5-codex",
			output: [
				{
					type: "message",
					id: "msg_backend_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			],
			usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
		};

		// Raw Codex-backend Responses SSE — distinctively NOT Anthropic SSE and
		// carrying the backend's own response id, which must survive untouched.
		const RAW_CODEX_SSE = [
			"event: response.created",
			`data: ${JSON.stringify({
				type: "response.created",
				response: { id: "resp_backend_1", model: "gpt-5.5-codex" },
			})}`,
			"",
			"event: response.output_text.delta",
			`data: ${JSON.stringify({
				type: "response.output_text.delta",
				delta: "Hello",
			})}`,
			"",
			"event: response.completed",
			`data: ${JSON.stringify({
				type: "response.completed",
				response: TERMINAL_RESPONSE,
			})}`,
			"",
			"",
		].join("\n");

		function streamingRequest(stream: boolean): Request {
			return new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "gpt-5.5-codex",
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: "Hi" }],
						},
					],
					stream,
				}),
				headers: { "Content-Type": "application/json" },
			});
		}

		test("marked 200 SSE → returned as-is (same bytes), marker header stripped", async () => {
			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(RAW_CODEX_SSE, {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
						"x-other-header": "kept",
					},
				});

			const resp = await handleResponsesRequest(
				streamingRequest(true),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(200);
			// Internal marker must NOT leak to the client; other headers survive.
			expect(resp.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBeNull();
			expect(resp.headers.get("content-type")).toContain("text/event-stream");
			expect(resp.headers.get("x-other-header")).toBe("kept");

			// The SAME bytes reach the client — no translation, no responseId
			// substitution: the backend's own response id survives.
			const rawBody = await resp.text();
			expect(rawBody).toBe(RAW_CODEX_SSE);
			expect(rawBody).toContain("resp_backend_1");
		});

		test("unmarked 200 SSE → still translated via the stream translator (regression)", async () => {
			const anthropicSse =
				"event: message_start\ndata: " +
				JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_1",
						type: "message",
						role: "assistant",
						model: "claude-haiku-4-5",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				}) +
				"\n\n" +
				"event: message_delta\ndata: " +
				JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 5 },
				}) +
				"\n\n" +
				"event: message_stop\ndata: " +
				JSON.stringify({ type: "message_stop" }) +
				"\n\n";

			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(anthropicSse, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});

			const resp = await handleResponsesRequest(
				streamingRequest(true),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(200);
			const rawBody = await resp.text();
			// Translation ran: Responses vocabulary out, Anthropic vocabulary gone.
			expect(rawBody).toContain("response.created");
			expect(rawBody).toContain("response.completed");
			expect(rawBody).not.toContain("message_start");
		});

		test("non-streaming client → the terminal `response` envelope as JSON, no proxy headers", async () => {
			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(RAW_CODEX_SSE, {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						"Content-Length": String(RAW_CODEX_SSE.length),
						[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
						"x-clankermux-account-id": "acc-1",
					},
				});

			const resp = await handleResponsesRequest(
				streamingRequest(false),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(200);
			expect(resp.headers.get("content-type")).toBe("application/json");
			// Fresh headers: no internal marker and no stale SSE
			// content-type/length.
			expect(resp.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBeNull();
			// The published request id is the ONE exception: it is this feature's
			// handle for `/client/v1/requests/{id}`. Everything else under the
			// prefix — the account id, the internal native-Responses marker — is
			// still barred from a client-facing response.
			for (const [name] of resp.headers.entries()) {
				if (name === "x-clankermux-request-id") continue;
				expect(name.startsWith("x-clankermux-")).toBe(false);
			}

			// The backend's own envelope, verbatim — not a translation, and not
			// re-ided with the adapter's synthetic resp_*.
			const body = await resp.json();
			expect(body).toEqual(TERMINAL_RESPONSE);
		});

		test("non-streaming client → response.incomplete / response.failed keep their status", async () => {
			for (const [type, status] of [
				["response.incomplete", "incomplete"],
				["response.failed", "failed"],
			] as const) {
				const response = { ...TERMINAL_RESPONSE, status };
				const sse = `event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`;
				const mockHandleProxy: HandleProxyFn = async () =>
					new Response(sse, {
						status: 200,
						headers: {
							"Content-Type": "text/event-stream",
							[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
						},
					});

				const resp = await handleResponsesRequest(
					streamingRequest(false),
					new URL("http://localhost/v1/responses"),
					mockHandleProxy,
					{},
				);

				expect(resp.status).toBe(200);
				expect(await resp.json()).toEqual(response);
			}
		});

		test("non-streaming client + ChatGPT-shaped empty-output terminal → assembled output", async () => {
			// What the real backend sends: the message lives in the
			// response.output_item.done event and the terminal envelope's `output` is
			// an empty array.
			const item = {
				type: "message",
				id: "msg_backend_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Hello" }],
			};
			const emptyTerminal = { ...TERMINAL_RESPONSE, output: [] };
			const sse = [
				"event: response.output_item.done",
				`data: ${JSON.stringify({
					type: "response.output_item.done",
					item,
					output_index: 0,
				})}`,
				"",
				"event: response.completed",
				`data: ${JSON.stringify({
					type: "response.completed",
					response: emptyTerminal,
				})}`,
				"",
				"",
			].join("\n");

			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(sse, {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
						"x-clankermux-account-id": "acc-1",
					},
				});

			const resp = await handleResponsesRequest(
				streamingRequest(false),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(200);
			expect(resp.headers.get("content-type")).toBe("application/json");
			expect(resp.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBeNull();
			// The published request id is the ONE exception: it is this feature's
			// handle for `/client/v1/requests/{id}`. Everything else under the
			// prefix — the account id, the internal native-Responses marker — is
			// still barred from a client-facing response.
			for (const [name] of resp.headers.entries()) {
				if (name === "x-clankermux-request-id") continue;
				expect(name.startsWith("x-clankermux-")).toBe(false);
			}

			// The client gets the content, not the backend's empty array.
			expect(await resp.json()).toEqual({ ...emptyTerminal, output: [item] });
		});

		test("non-streaming client + no terminal event → 502 in the OpenAI error shape", async () => {
			const truncated = [
				"event: response.created",
				`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_backend_1" } })}`,
				"",
				"",
			].join("\n");
			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(truncated, {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
					},
				});

			const resp = await handleResponsesRequest(
				streamingRequest(false),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(502);
			expect(resp.headers.get("content-type")).toBe("application/json");
			const body = await resp.json();
			expect(body.error.type).toBe("api_error");
			expect(body.error.code).toBe("api_error");
			expect(typeof body.error.message).toBe("string");
			// Never the Anthropic-translation fallback.
			expect(body.object).toBeUndefined();
		});

		test("non-streaming client + malformed terminal event → 502", async () => {
			const mockHandleProxy: HandleProxyFn = async () =>
				new Response("event: response.completed\ndata: {broken\n\n", {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream",
						[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
					},
				});

			const resp = await handleResponsesRequest(
				streamingRequest(false),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(502);
			expect((await resp.json()).error.type).toBe("api_error");
		});

		test("marked 200 with a null body → 502, never an empty success", async () => {
			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(null, {
					status: 200,
					headers: { [NATIVE_RESPONSES_RESPONSE_HEADER]: "1" },
				});

			const resp = await handleResponsesRequest(
				streamingRequest(false),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(502);
			expect((await resp.json()).error.type).toBe("api_error");
		});

		test("non-200 keeps error translation even if a marker were present (ordering)", async () => {
			// Stage A only marks 200s; should one ever arrive marked, the error
			// handling above the passthrough branch still wins.
			const mockHandleProxy: HandleProxyFn = async () =>
				new Response(
					JSON.stringify({
						type: "error",
						error: { type: "rate_limit_error", message: "slow down" },
					}),
					{
						status: 429,
						headers: {
							"Content-Type": "application/json",
							[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
						},
					},
				);

			const resp = await handleResponsesRequest(
				streamingRequest(true),
				new URL("http://localhost/v1/responses"),
				mockHandleProxy,
				{},
			);

			expect(resp.status).toBe(429);
			const body = await resp.json();
			expect(body.error.type).toBe("rate_limit_error");
			expect(body.error.message).toBe("slow down");
		});
	});

	describe("native Responses context attachment", () => {
		/**
		 * Drive the handler with the given Responses body and return the context
		 * attached to the synthetic Request that reached handleProxy.
		 */
		async function captureContext(bodyOverrides: Record<string, unknown>) {
			let capturedReq: Request | null = null;
			const mockHandleProxy: HandleProxyFn = async (req) => {
				capturedReq = req;
				return new Response(ANTHROPIC_MESSAGE_BODY, {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			};
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "gpt-5.5-codex",
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: "Hi" }],
						},
					],
					...bodyOverrides,
				}),
				headers: { "Content-Type": "application/json" },
			});
			const resp = await handleResponsesRequest(
				req,
				new URL(req.url),
				mockHandleProxy,
				{},
			);
			// A streamed reply nobody reads would keep its heartbeat running.
			await resp.body?.cancel();
			expect(capturedReq).not.toBeNull();
			return getNativeResponsesRequestContext(
				capturedReq as unknown as Request,
			);
		}

		test("keeps easy-message input unchanged for native Responses accounts", async () => {
			const input = [
				{ role: "system", content: "Use tools." },
				{ role: "user", content: [{ type: "input_text", text: "Read x" }] },
			];
			const ctx = await captureContext({ input, instructions: "Be concise." });
			const native = JSON.parse(ctx?.nativeBody ?? "{}");
			expect(native.input).toEqual(input);
			expect(native.instructions).toBe("Be concise.");
		});

		test("attaches the original body for stream:true", async () => {
			const ctx = await captureContext({
				stream: true,
				tools: [{ type: "web_search" }],
			});
			expect(ctx).toBeDefined();
			const native = JSON.parse(ctx?.nativeBody ?? "{}");
			expect(native.model).toBe("gpt-5.5-codex");
			expect(native.tools).toEqual([{ type: "web_search" }]);
			expect(native.input).toEqual([
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Hi" }],
				},
			]);
		});

		test("attaches the original body for stream:false and for an absent stream", async () => {
			// A non-streaming client is native-eligible too, and its own `stream`
			// value rides along inside nativeBody — the context carries no separate
			// copy of the client's intent.
			for (const overrides of [{ stream: false }, {}]) {
				const ctx = await captureContext(overrides);
				expect(ctx).toBeDefined();
				const native = JSON.parse(ctx?.nativeBody ?? "{}");
				expect(native.model).toBe("gpt-5.5-codex");
				expect(native.stream).toBe(
					(overrides as { stream?: boolean }).stream ?? undefined,
				);
			}
		});

		test("carries the original reasoning.effort string", async () => {
			const ctx = await captureContext({ reasoning: { effort: "high" } });
			expect(ctx).toBeDefined();
			expect(ctx?.reasoningEffort).toBe("high");
		});

		test("reasoningEffort is null when reasoning.effort is absent or non-string", async () => {
			expect((await captureContext({}))?.reasoningEffort).toBeNull();
			expect(
				(await captureContext({ reasoning: {} }))?.reasoningEffort,
			).toBeNull();
			expect(
				(
					await captureContext({
						reasoning: { effort: 3 as unknown as string },
					})
				)?.reasoningEffort,
			).toBeNull();
		});

		test("carries the original prompt_cache_key string", async () => {
			const ctx = await captureContext({
				prompt_cache_key: "01a0ccd4-7cbd-778d-aac9-4151ff4fd1d9",
			});
			expect(ctx?.promptCacheKey).toBe("01a0ccd4-7cbd-778d-aac9-4151ff4fd1d9");
		});

		test("promptCacheKey is null when prompt_cache_key is absent or non-string", async () => {
			expect((await captureContext({}))?.promptCacheKey).toBeNull();
			expect(
				(await captureContext({ prompt_cache_key: 42 }))?.promptCacheKey,
			).toBeNull();
		});

		test("string input is normalized in the attached nativeBody", async () => {
			const ctx = await captureContext({ input: "plain text", stream: true });
			expect(ctx).toBeDefined();
			const native = JSON.parse(ctx?.nativeBody ?? "{}");
			expect(native.input).toEqual([
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "plain text" }],
				},
			]);
		});

		const USER_TURN = {
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "Read x" }],
		};

		test("nativeBody drops minted reasoning and searches, strips minted message and call ids, and keeps the rest as sent", async () => {
			const minted = {
				type: "reasoning",
				id: "resp_0123456789abcdef01234567_rs_0",
				summary: [],
				content: [{ type: "reasoning_text", text: "Let me think." }],
			};
			const issued = {
				type: "reasoning",
				id: "rs_68a1b2c3d4e5f60718293a4b",
				summary: [{ type: "summary_text", text: "Thought about x." }],
				encrypted_content: "gAAAAABo-opaque==",
			};
			const encryptedLookalike = {
				...minted,
				id: "resp_0123456789abcdef01234567_rs_2",
				encrypted_content: "gAAAAABo-opaque==",
			};
			const issuedMessage = {
				type: "message",
				id: "msg_68a1b2c3d4e5f60718293a4c",
				role: "assistant",
				content: [{ type: "output_text", text: "Reading." }],
			};
			const call = {
				type: "function_call",
				call_id: "call_1",
				name: "read",
				arguments: '{"path":"x"}',
			};
			const customCall = {
				type: "custom_tool_call",
				call_id: "call_2",
				name: "apply_patch",
				input: "*** Begin Patch",
			};
			const message = {
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Done." }],
			};
			const callOutput = {
				type: "function_call_output",
				call_id: "call_1",
				output: "ok",
			};
			const customOutput = {
				type: "custom_tool_call_output",
				call_id: "call_2",
				output: "ok",
			};
			const input = [
				USER_TURN,
				minted,
				issued,
				encryptedLookalike,
				issuedMessage,
				{ ...call, id: "resp_0123456789abcdef01234567_fc_3" },
				callOutput,
				{ ...customCall, id: "resp_0123456789abcdef01234567_fc_4" },
				customOutput,
				{
					type: "web_search_call",
					id: "resp_0123456789abcdef01234567_ws_5",
					status: "completed",
					action: { type: "search", query: "x" },
				},
				{
					...message,
					id: "resp_0123456789abcdef01234567_msg_6",
					status: "completed",
				},
			];

			const ctx = await captureContext({ input });

			expect(ctx?.nativeBody).toBe(
				JSON.stringify({
					model: "gpt-5.5-codex",
					input: [
						USER_TURN,
						issued,
						encryptedLookalike,
						issuedMessage,
						call,
						callOutput,
						customCall,
						customOutput,
						message,
					],
				}),
			);
		});

		test("nativeBody is the body as sent when nothing in it was minted", async () => {
			const input = [
				USER_TURN,
				{
					type: "message",
					id: "msg_68a1b2c3d4e5f60718293a4c",
					role: "assistant",
					content: [{ type: "output_text", text: "Hi." }],
				},
			];
			const ctx = await captureContext({ input });
			expect(ctx?.nativeBody).toBe(
				JSON.stringify({ model: "gpt-5.5-codex", input }),
			);
		});

		test("recognizes the items its own replies carry", async () => {
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({ model: "glm-5", input: [USER_TURN] }),
				headers: { "Content-Type": "application/json" },
			});
			const resp = await handleResponsesRequest(
				req,
				new URL(req.url),
				async () =>
					Response.json({
						...JSON.parse(ANTHROPIC_MESSAGE_BODY),
						content: [
							{ type: "thinking", thinking: "Let me think.", signature: "s" },
							{ type: "text", text: "Hello" },
							{
								type: "tool_use",
								id: "toolu_1",
								name: "read",
								input: { path: "x" },
							},
						],
						stop_reason: "tool_use",
					}),
				{},
			);
			const reply = (await resp.json()) as {
				output: Array<Record<string, unknown>>;
			};
			const [reasoning, message, call] = reply.output;
			expect(reasoning).toMatchObject({ type: "reasoning" });
			expect(call).toMatchObject({ type: "function_call" });

			const ctx = await captureContext({
				input: [USER_TURN, reasoning, message, call],
			});

			const { id: _messageId, status: _status, ...sentMessage } = message;
			const { id: _callId, ...sentCall } = call;
			expect(JSON.parse(ctx?.nativeBody ?? "{}").input).toEqual([
				USER_TURN,
				sentMessage,
				sentCall,
			]);
		});

		test("recognizes the items its own streamed replies carry", async () => {
			const event = (data: Record<string, unknown>) =>
				`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
			const block = (
				index: number,
				content_block: Record<string, unknown>,
				delta: Record<string, unknown>,
			) =>
				event({ type: "content_block_start", index, content_block }) +
				event({ type: "content_block_delta", index, delta }) +
				event({ type: "content_block_stop", index });
			const sse =
				event({
					type: "message_start",
					message: {
						id: "msg_1",
						type: "message",
						role: "assistant",
						model: "glm-5",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				}) +
				block(
					0,
					{ type: "thinking", thinking: "" },
					{ type: "thinking_delta", thinking: "Let me think." },
				) +
				block(
					1,
					{ type: "text", text: "" },
					{ type: "text_delta", text: "Hello" },
				) +
				block(
					2,
					{ type: "tool_use", id: "toolu_1", name: "read", input: {} },
					{ type: "input_json_delta", partial_json: '{"path":"x"}' },
				) +
				event({
					type: "message_delta",
					delta: { stop_reason: "tool_use", stop_sequence: null },
					usage: { output_tokens: 5 },
				}) +
				event({ type: "message_stop" });
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "glm-5",
					input: [USER_TURN],
					stream: true,
				}),
				headers: { "Content-Type": "application/json" },
			});
			const resp = await handleResponsesRequest(
				req,
				new URL(req.url),
				async () =>
					new Response(sse, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					}),
				{},
			);
			const items = (await resp.text())
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => JSON.parse(line.slice(6)))
				.filter((data) => data.type === "response.output_item.done")
				.map((data) => data.item as Record<string, unknown>);
			const [reasoning, message, call] = items;
			expect(reasoning).toMatchObject({ type: "reasoning" });
			expect(message).toMatchObject({ type: "message" });
			expect(call).toMatchObject({ type: "function_call" });

			const ctx = await captureContext({
				input: [USER_TURN, reasoning, message, call],
			});

			const { id: _messageId, status: _status, ...sentMessage } = message;
			const { id: _callId, ...sentCall } = call;
			expect(JSON.parse(ctx?.nativeBody ?? "{}").input).toEqual([
				USER_TURN,
				sentMessage,
				sentCall,
			]);
		});
	});

	describe("non-200 error translation (issue #5)", () => {
		const errorRequest = () =>
			new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "gpt-5.3-codex",
					input: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: "Hi" }],
						},
					],
				}),
				headers: { "Content-Type": "application/json" },
			});

		const translate = async (upstream: Response) =>
			handleResponsesRequest(
				errorRequest(),
				new URL("http://localhost/v1/responses"),
				async () => upstream,
				{},
			);

		test("surfaces a FastAPI `detail` string instead of 'Unknown error'", async () => {
			// The proxy forwards a codex 400 verbatim, so this is the ChatGPT
			// backend's own envelope — not an Anthropic one.
			const resp = await translate(
				new Response(
					JSON.stringify({
						detail: "Unsupported parameter: max_output_tokens",
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				),
			);

			expect(resp.status).toBe(400);
			const body = await resp.json();
			expect(body.error.message).toBe(
				"Unsupported parameter: max_output_tokens",
			);
		});

		test("surfaces a structured FastAPI validation detail", async () => {
			const resp = await translate(
				new Response(
					JSON.stringify({
						detail: [
							{
								loc: ["body", "max_output_tokens"],
								msg: "Extra inputs are not permitted",
								type: "extra_forbidden",
								input: 4096,
							},
						],
					}),
					{ status: 422, headers: { "Content-Type": "application/json" } },
				),
			);

			const body = await resp.json();
			expect(body.error.message).toBe(
				"body.max_output_tokens: Extra inputs are not permitted",
			);
		});

		test("keeps an Anthropic error.message verbatim and unprefixed", async () => {
			const resp = await translate(
				new Response(
					JSON.stringify({
						type: "error",
						error: { type: "invalid_request_error", message: "bad model" },
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				),
			);

			const body = await resp.json();
			expect(body.error.message).toBe("bad model");
			expect(body.error.type).toBe("invalid_request_error");
			expect(body.error.code).toBe("invalid_request_error");
		});

		test("trims and caps the upstream error's type and code at 128 characters", async () => {
			const resp = await translate(
				new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: ` ${"t".repeat(500)} `,
							message: "m",
							code: ` ${"c".repeat(500)}`,
						},
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				),
			);

			expect((await resp.json()).error).toEqual({
				message: "m",
				type: "t".repeat(128),
				code: "c".repeat(128),
			});
		});

		test("carries the upstream error.code, which may differ from its type", async () => {
			const resp = await translate(
				new Response(
					JSON.stringify({
						type: "error",
						error: {
							type: "invalid_request_error",
							message: "prompt is too long: 215012 tokens > 200000 maximum",
							code: "context_length_exceeded",
						},
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				),
			);

			expect(resp.status).toBe(400);
			expect((await resp.json()).error).toEqual({
				message: "prompt is too long: 215012 tokens > 200000 maximum",
				type: "invalid_request_error",
				code: "context_length_exceeded",
			});
		});

		test("falls back to 'Unknown error' for an unrecognized body, never raw bytes", async () => {
			// An unrecognized body may hold credentials or prompt text, so the
			// handler must not excerpt it into the client-facing message.
			const resp = await translate(
				new Response("<html>Bearer sk-live-SECRET</html>", {
					status: 502,
					headers: { "Content-Type": "text/html" },
				}),
			);

			const body = await resp.json();
			expect(body.error.message).toBe("Unknown error");
			expect(body.error.type).toBe("api_error");
		});

		test("still recovers a message from a JSON body sent with the wrong content-type", async () => {
			const resp = await translate(
				new Response(JSON.stringify({ detail: "Not authenticated" }), {
					status: 401,
					headers: { "Content-Type": "text/plain" },
				}),
			);

			const body = await resp.json();
			expect(body.error.message).toBe("Not authenticated");
		});

		test("recovers an Anthropic envelope sent with the wrong content-type", async () => {
			const resp = await translate(
				new Response(
					JSON.stringify({
						type: "error",
						error: { type: "invalid_request_error", message: "bad model" },
					}),
					{ status: 400, headers: { "Content-Type": "text/plain" } },
				),
			);

			const body = await resp.json();
			// Unprefixed message and the real type, same as a correctly-labelled body.
			expect(body.error.message).toBe("bad model");
			expect(body.error.type).toBe("invalid_request_error");
		});

		test("a body stream that fails before any bytes still yields the upstream status", async () => {
			// The status code is meaningful on its own; a broken body must not turn
			// into a rejected promise out of the handler.
			const failing = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.error(new Error("connection reset"));
				},
			});
			const resp = await translate(
				new Response(failing, {
					status: 502,
					headers: { "Content-Type": "application/json" },
				}),
			);

			expect(resp.status).toBe(502);
			const body = await resp.json();
			expect(body.error.message).toBe("Unknown error");
		});

		test("a stream that errors after delivering a partial envelope falls back", async () => {
			// One chunk is delivered on the first pull and the stream errors on the
			// next, so the handler really does hold a truncated body. It must not
			// throw, and the unparseable fragment must not reach the client.
			let pulls = 0;
			const failing = new ReadableStream<Uint8Array>({
				pull(controller) {
					pulls++;
					if (pulls === 1) {
						controller.enqueue(
							new TextEncoder().encode('{"detail":"Unsupported par'),
						);
						return;
					}
					controller.error(new Error("connection reset"));
				},
			});
			const resp = await translate(
				new Response(failing, {
					status: 400,
					headers: { "Content-Type": "application/json" },
				}),
			);

			expect(resp.status).toBe(400);
			const body = await resp.json();
			expect(body.error.message).toBe("Unknown error");
		});

		test("a single oversized chunk is truncated rather than buffered whole", async () => {
			// A stream may hand back a chunk of any size; the read has to copy only
			// what fits so one huge chunk cannot defeat the cap.
			const huge = new Uint8Array(512 * 1024).fill(0x61); // 512KB of "a"
			const resp = await translate(
				new Response(huge, {
					status: 500,
					headers: { "Content-Type": "text/plain" },
				}),
			);

			expect(resp.status).toBe(500);
			const body = await resp.json();
			expect(body.error.message).toBe("Unknown error");
		});

		test("an empty body falls back to the generic message", async () => {
			const resp = await translate(new Response(null, { status: 504 }));
			expect(resp.status).toBe(504);
			expect((await resp.json()).error.message).toBe("Unknown error");
		});
	});
});

test("nested tool namespaces return a tagged client error before proxy dispatch", async () => {
	let sent = false;
	const req = new Request("http://localhost/v1/responses", {
		method: "POST",
		body: JSON.stringify({
			model: "alias",
			input: "hello",
			tools: [
				{
					type: "namespace",
					name: "outer",
					tools: [{ type: "namespace", name: "inner", tools: [] }],
				},
			],
		}),
	});
	const resp = await handleResponsesRequest(
		req,
		new URL(req.url),
		async () => {
			sent = true;
			return Response.json({});
		},
		{},
	);
	expect(resp.status).toBe(400);
	expect(sent).toBe(false);
	expect(await resp.json()).toMatchObject({
		error: {
			type: "invalid_request_error",
			message: "Nested tool namespaces are not supported",
		},
	});
});

test("Pi easy input retains user text on translated dispatch and original bytes for native dispatch", async () => {
	const payload = {
		model: "gpt-6-astra",
		input: [
			{ role: "developer", content: "Follow the user" },
			{
				role: "user",
				content: [{ type: "input_text", text: "Read fixture.txt" }],
			},
		],
		stream: false,
	};
	const raw = JSON.stringify(payload);
	const req = new Request("http://localhost/v1/responses", {
		method: "POST",
		body: raw,
	});
	let called = false;
	const resp = await handleResponsesRequest(
		req,
		new URL(req.url),
		async (forwarded) => {
			called = true;
			const context = getNativeResponsesRequestContext(forwarded);
			expect(context?.nativeBody).toBe(raw);
			const body = await forwarded.json();
			expect(body.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: "Read fixture.txt" }] },
			]);
			expect(body.system).toBe("Follow the user");
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				headers: { "content-type": "application/json" },
			});
		},
		{},
	);
	expect(called).toBe(true);
	expect(resp.status).toBe(200);
});

// pi 1.8 replays tool calls with status "completed" (pi #12367) and drops any
// id it didn't issue, so after a non-OpenAI leg the call arrives with no id.
// The minted shape comes from other clients that replay this proxy's ids.
const MINTED_RESPONSE = "resp_0123456789abcdef01234567";
test.each([
	["function_call", "no id (pi 1.8 after a non-OpenAI leg)", undefined],
	["function_call", "an issued id", "fc_68a1"],
	[
		"function_call",
		"a proxy-minted id (non-pi client)",
		`${MINTED_RESPONSE}_fc_1`,
	],
	["custom_tool_call", "no id (pi 1.8 after a non-OpenAI leg)", undefined],
	["custom_tool_call", "an issued id", "ctc_68a1"],
	[
		"custom_tool_call",
		"a proxy-minted id (non-pi client)",
		`${MINTED_RESPONSE}_fc_1`,
	],
] as const)("replayed %s with status and %s keeps status natively and drops it in translation", async (type, _label, id) => {
	const callId = `call_${type}`;
	const call =
		type === "function_call"
			? {
					type,
					...(id ? { id } : {}),
					call_id: callId,
					name: "read",
					arguments: '{"path":"fixture.txt"}',
					status: "completed",
				}
			: {
					type,
					...(id ? { id } : {}),
					call_id: callId,
					name: "apply_patch",
					input: "*** Begin Patch\n*** End Patch",
					status: "completed",
				};
	const output = {
		type:
			type === "function_call"
				? "function_call_output"
				: "custom_tool_call_output",
		call_id: callId,
		output: "done",
	};
	const payload = {
		model: "gpt-6-astra",
		tools: [
			{ type: "function", name: "read", parameters: { type: "object" } },
			{ type: "custom", name: "apply_patch", description: "Patch files" },
		],
		input: [
			{ role: "user", content: "Read and patch fixture.txt" },
			call,
			output,
			{ role: "user", content: "Continue" },
		],
		stream: false,
	};
	const raw = JSON.stringify(payload);
	const minted = id?.startsWith(MINTED_RESPONSE) ?? false;
	const req = new Request("http://localhost/v1/responses", {
		method: "POST",
		body: raw,
	});
	let called = false;
	const resp = await handleResponsesRequest(
		req,
		new URL(req.url),
		async (forwarded) => {
			called = true;
			const context = getNativeResponsesRequestContext(forwarded);
			if (!minted) expect(context?.nativeBody).toBe(raw);
			const nativeInput = JSON.parse(context?.nativeBody ?? "null").input;
			const { id: _minted, ...unminted } = call;
			expect(nativeInput[1]).toEqual(minted ? unminted : call);
			expect(nativeInput[1].status).toBe("completed");
			expect(nativeInput[1].call_id).toBe(callId);
			expect(nativeInput[2]).toEqual(output);

			const body = await forwarded.json();
			const blocks = body.messages.flatMap(
				(m: { content: { type: string }[] }) => m.content,
			);
			const toolUses = blocks.filter(
				(b: { type: string }) => b.type === "tool_use",
			);
			expect(toolUses.map((b: { id: string }) => b.id)).toEqual([callId]);
			for (const block of toolUses) expect(block).not.toHaveProperty("status");
			expect(
				blocks
					.filter((b: { type: string }) => b.type === "tool_result")
					.map((b: { tool_use_id: string }) => b.tool_use_id),
			).toEqual([callId]);
			return new Response(ANTHROPIC_MESSAGE_BODY, {
				headers: { "content-type": "application/json" },
			});
		},
		{},
	);
	expect(called).toBe(true);
	expect(resp.status).toBe(200);
});

/**
 * `x-clankermux-request-id` is the handle a client uses to read its own row
 * back from `/client/v1/requests/{id}`, so it has to reach the client on EVERY
 * route the proxy serves — not just the ones that happen to forward upstream
 * headers verbatim.
 *
 * `forwardToClient` sets it on the response this adapter receives as
 * `handleProxy`'s return value, which is exactly what the mocks below model.
 * Each of these three legs then builds a fresh Response and drops it.
 */
describe("the client-facing request id survives the Responses adapter", () => {
	const REQUEST_ID = "rid-responses-1";

	function clientRequest(stream: boolean): Request {
		return new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Hi" }],
					},
				],
				stream,
			}),
			headers: { "Content-Type": "application/json" },
		});
	}

	/** What `forwardToClient` hands back: the proxy's id is already on it. */
	function forwarded(body: string, headers: Record<string, string>): Response {
		return new Response(body, {
			status: 200,
			headers: { ...headers, "x-clankermux-request-id": REQUEST_ID },
		});
	}

	const ANTHROPIC_SSE = [
		`event: message_start\ndata: ${JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-haiku-4-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		})}\n\n`,
		`event: content_block_start\ndata: ${JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		})}\n\n`,
		`event: content_block_delta\ndata: ${JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Hello" },
		})}\n\n`,
		`event: content_block_stop\ndata: ${JSON.stringify({
			type: "content_block_stop",
			index: 0,
		})}\n\n`,
		`event: message_delta\ndata: ${JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 5 },
		})}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
	].join("");

	const NATIVE_TERMINAL = {
		id: "resp_backend_1",
		object: "response",
		status: "completed",
		model: "gpt-5.5-codex",
		output: [
			{
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Hello" }],
			},
		],
		usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
	};

	const NATIVE_SSE = `event: response.completed\ndata: ${JSON.stringify({
		type: "response.completed",
		response: NATIVE_TERMINAL,
	})}\n\n`;

	test("on the translated JSON leg", async () => {
		const resp = await handleResponsesRequest(
			clientRequest(false),
			new URL("http://localhost/v1/responses"),
			async () =>
				forwarded(ANTHROPIC_MESSAGE_BODY, {
					"Content-Type": "application/json",
				}),
			{},
		);

		expect(resp.status).toBe(200);
		expect(resp.headers.get("x-clankermux-request-id")).toBe(REQUEST_ID);
	});

	test("on the translated stream leg", async () => {
		const resp = await handleResponsesRequest(
			clientRequest(true),
			new URL("http://localhost/v1/responses"),
			async () =>
				forwarded(ANTHROPIC_SSE, { "Content-Type": "text/event-stream" }),
			{},
		);

		expect(resp.headers.get("content-type")).toContain("text/event-stream");
		expect(resp.headers.get("x-clankermux-request-id")).toBe(REQUEST_ID);
		await resp.text();
	});

	test("on the native non-streaming leg", async () => {
		const resp = await handleResponsesRequest(
			clientRequest(false),
			new URL("http://localhost/v1/responses"),
			async () =>
				forwarded(NATIVE_SSE, {
					"Content-Type": "text/event-stream",
					[NATIVE_RESPONSES_RESPONSE_HEADER]: "1",
				}),
			{},
		);

		expect(resp.status).toBe(200);
		expect(resp.headers.get("content-type")).toBe("application/json");
		// The internal marker still must not leak; only the id is published.
		expect(resp.headers.get(NATIVE_RESPONSES_RESPONSE_HEADER)).toBeNull();
		expect(resp.headers.get("x-clankermux-request-id")).toBe(REQUEST_ID);
	});
});

describe("terminal status follows who capped the output", () => {
	const reply = (stopReason: string) => ({
		id: "msg_1",
		type: "message",
		role: "assistant",
		model: "claude-haiku-4-5",
		content: [{ type: "text", text: "Partial" }],
		stop_reason: stopReason,
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 5 },
	});

	const streamOf = (stopReason: string) =>
		[
			["message_start", { message: { usage: { input_tokens: 10 } } }],
			["message_delta", { delta: { stop_reason: stopReason } }],
			["message_stop", {}],
		]
			.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)
			.join("");

	async function send(
		stopReason: string,
		extra: Record<string, unknown>,
	): Promise<{ resp: Response; gaps: unknown }> {
		const seen: { gaps: unknown } = { gaps: undefined };
		const handleProxy: HandleProxyFn = async (req) => {
			seen.gaps = getNativeResponsesRequestContext(req)?.translationGaps;
			return extra.stream
				? new Response(streamOf(stopReason), {
						headers: { "Content-Type": "text/event-stream" },
					})
				: Response.json(reply(stopReason));
		};
		const req = new Request("http://localhost/v1/responses", {
			method: "POST",
			body: JSON.stringify({
				model: "claude-haiku-4-5",
				input: "Hi",
				...extra,
			}),
			headers: { "Content-Type": "application/json" },
		});
		const resp = await handleResponsesRequest(
			req,
			new URL(req.url),
			handleProxy,
			{},
		);
		return { resp, gaps: seen.gaps };
	}

	for (const [label, extra, status] of [
		["client cap", { max_output_tokens: 100 }, "incomplete"],
		["no cap", {}, "completed"],
		["null cap", { max_output_tokens: null }, "completed"],
	] as const)
		for (const stream of [false, true])
			test(`max_tokens with ${label} is ${status} (stream: ${stream})`, async () => {
				const { resp, gaps } = await send("max_tokens", { ...extra, stream });
				expect(gaps).toMatchObject({
					maxTokensDefaulted: status === "completed",
				});
				expect(resp.status).toBe(200);
				if (stream) {
					expect(await resp.text()).toContain(`event: response.${status}\n`);
				} else {
					expect((await resp.json()).status).toBe(status);
				}
			});

	test("a non-streamed context overflow answers 400 context_length_exceeded", async () => {
		const { resp } = await send("model_context_window_exceeded", {
			stream: false,
		});
		expect(resp.status).toBe(400);
		expect((await resp.json()).error).toMatchObject({
			type: "invalid_request_error",
			code: "context_length_exceeded",
		});
	});

	describe("a non-streamed custom tool call without valid input", () => {
		async function sendCustom(
			stopReason: string,
			extra: Record<string, unknown>,
		): Promise<Response> {
			const handleProxy: HandleProxyFn = async (req) => {
				const sent = (await req.json()) as { tools: Array<{ name: string }> };
				return Response.json({
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude-haiku-4-5",
					content: [
						{ type: "text", text: "Running it." },
						{
							type: "tool_use",
							id: "c",
							name: sent.tools[0]?.name,
							input: {},
						},
					],
					stop_reason: stopReason,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 5 },
				});
			};
			const req = new Request("http://localhost/v1/responses", {
				method: "POST",
				body: JSON.stringify({
					model: "claude-haiku-4-5",
					input: "Hi",
					tools: [{ type: "custom", name: "exec" }],
					stream: false,
					...extra,
				}),
				headers: { "Content-Type": "application/json" },
			});
			return handleResponsesRequest(req, new URL(req.url), handleProxy, {});
		}

		test("cut off under the client's cap: 200 incomplete without the call", async () => {
			const resp = await sendCustom("max_tokens", { max_output_tokens: 100 });
			expect(resp.status).toBe(200);
			const body = await resp.json();
			expect(body).toMatchObject({
				status: "incomplete",
				incomplete_details: { reason: "max_output_tokens" },
			});
			expect(body.output.map((item: { type: string }) => item.type)).toEqual([
				"message",
			]);
		});

		test("cut off under the supplied cap: 502 invalid_tool_arguments", async () => {
			const resp = await sendCustom("max_tokens", {});
			expect(resp.status).toBe(502);
			expect((await resp.json()).error).toMatchObject({
				type: "api_error",
				code: "invalid_tool_arguments",
				message: expect.stringContaining("output token limit"),
			});
		});

		test("cut off by the context window: 400 context_length_exceeded", async () => {
			const resp = await sendCustom("model_context_window_exceeded", {});
			expect(resp.status).toBe(400);
			expect((await resp.json()).error).toEqual({
				message:
					"Your input exceeds the context window of this model. Please adjust your input and try again.",
				type: "invalid_request_error",
				code: "context_length_exceeded",
			});
		});

		test("in a finished reply: 502 invalid_upstream_response", async () => {
			const resp = await sendCustom("tool_use", { max_output_tokens: 100 });
			expect(resp.status).toBe(502);
			expect((await resp.json()).error).toMatchObject({
				type: "api_error",
				code: "invalid_upstream_response",
			});
		});
	});
});
