import { describe, expect, it } from "bun:test";
import {
	consumeUpstreamReportedNoUsage,
	resetUpstreamUsagePresence,
} from "@clankermux/core";
import { sanitizeHeaders, transformStreamingResponse } from "../stream";

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Collect all bytes from a ReadableStream into a string.
 */
async function readStream(
	stream: ReadableStream<Uint8Array> | null,
): Promise<string> {
	if (!stream) throw new Error("expected a non-null response body");
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const totalLength = chunks.reduce((acc, c) => acc + c.byteLength, 0);
	const combined = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(combined);
}

/**
 * Build a fake OpenAI SSE stream from an array of raw data payloads.
 * Each payload is wrapped in `data: <payload>\n\n`. The last element
 * of `chunks` can be "[DONE]" to send the stream terminator.
 */
function makeOpenAIStream(chunks: string[], requestId?: string): Response {
	const encoder = new TextEncoder();
	const lines = chunks.map((c) => `data: ${c}\n\n`).join("");
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(lines));
			controller.close();
		},
	});
	return new Response(body, {
		headers: {
			"content-type": "text/event-stream",
			// What the proxy injects before `processResponse`, and the only way
			// this transform can name the request it is translating.
			...(requestId ? { "x-clankermux-request-id": requestId } : {}),
		},
	});
}

function parseSSEEvents(raw: string): Array<{ event?: string; data?: string }> {
	const events: Array<{ event?: string; data?: string }> = [];
	const blocks = raw.split("\n\n").filter((b) => b.trim());
	for (const block of blocks) {
		const lines = block.split("\n");
		const ev: { event?: string; data?: string } = {};
		for (const line of lines) {
			if (line.startsWith("event: ")) ev.event = line.slice(7).trim();
			if (line.startsWith("data: ")) ev.data = line.slice(6).trim();
		}
		events.push(ev);
	}
	return events;
}

/**
 * Shape of the Anthropic SSE payloads asserted on in these tests.
 * Inner fields are optional because a given event only carries the subset
 * relevant to its `type`; the index signature keeps the shape open for
 * fields not modeled here.
 */
interface SSEPayload {
	index: number;
	content_block: { type?: string };
	delta: {
		type?: string;
		text?: string;
		thinking?: string;
		partial_json?: string;
		stop_reason?: string;
	};
	[key: string]: unknown;
}

/**
 * The `data` field of an SSE event that must carry one. Throws if it does not,
 * preserving the previous `e.data!` non-null assertion semantics.
 */
function dataOf(e: { data?: string }): string {
	if (e.data === undefined) throw new Error("expected SSE event to have data");
	return e.data;
}

/** Parse the `data` field of an SSE event into the shape these tests assert on. */
function parseData(e: { data?: string }): SSEPayload {
	return JSON.parse(dataOf(e)) as SSEPayload;
}

// ── sanitizeHeaders ──────────────────────────────────────────────────────────

describe("sanitizeHeaders", () => {
	it("removes x-ratelimit-* headers", () => {
		const h = new Headers({
			"x-ratelimit-limit-requests": "100",
			"content-type": "text/event-stream",
		});
		const result = sanitizeHeaders(h);
		expect(result.get("x-ratelimit-limit-requests")).toBeNull();
		expect(result.get("content-type")).toBe("text/event-stream");
	});

	it("removes openai-* headers", () => {
		const h = new Headers({
			"openai-organization": "org-123",
			"content-type": "application/json",
		});
		const result = sanitizeHeaders(h);
		expect(result.get("openai-organization")).toBeNull();
	});

	it("removes access-control-expose-headers", () => {
		const h = new Headers({
			"access-control-expose-headers": "x-ratelimit-limit-requests",
			"content-type": "application/json",
		});
		const result = sanitizeHeaders(h);
		expect(result.get("access-control-expose-headers")).toBeNull();
	});

	it("preserves non-provider headers", () => {
		const h = new Headers({
			"content-type": "text/event-stream",
			"transfer-encoding": "chunked",
		});
		const result = sanitizeHeaders(h);
		expect(result.get("transfer-encoding")).toBe("chunked");
	});

	it("defaults content-type to application/json when absent", () => {
		const result = sanitizeHeaders(new Headers());
		expect(result.get("content-type")).toBe("application/json");
	});
});

// ── transformStreamingResponse — passthrough when no body ────────────────────

describe("transformStreamingResponse — no body", () => {
	it("returns the response as-is when body is null", () => {
		const response = new Response(null, { status: 200 });
		const result = transformStreamingResponse(response);
		expect(result).toBe(response);
	});
});

// ── transformStreamingResponse — text stream ──────────────────────────────────

describe("transformStreamingResponse — text responses", () => {
	it("emits message_start + ping on the first chunk", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const types = events.map((e) => e.event);
		expect(types).toContain("message_start");
		expect(types).toContain("ping");
	});

	it("emits content_block_start before first text delta", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { content: "Hello" }, finish_reason: null },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const types = events.map((e) => e.event);
		expect(types).toContain("content_block_start");
	});

	it("emits content_block_delta with text_delta for each text chunk", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { content: "Hello" }, finish_reason: null },
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { content: " world" }, finish_reason: null },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const deltas = events.filter((e) => e.event === "content_block_delta");
		expect(deltas.length).toBeGreaterThanOrEqual(2);
		const texts = deltas.map((e) => parseData(e).delta.text);
		expect(texts).toContain("Hello");
		expect(texts).toContain(" world");
	});

	it("emits message_delta with stop_reason end_turn on [DONE]", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { content: "Done" }, finish_reason: "stop" },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const msgDelta = events.find((e) => e.event === "message_delta");
		expect(msgDelta).toBeDefined();
		if (!msgDelta) throw new Error("expected message_delta event");
		const parsed = JSON.parse(dataOf(msgDelta));
		expect(parsed.delta.stop_reason).toBe("end_turn");
	});

	it("ends a finished reply with no content with message_delta and message_stop", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { role: "assistant" }, finish_reason: null },
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			}),
			"[DONE]",
		]);
		const events = parseSSEEvents(
			await readStream(transformStreamingResponse(upstream).body),
		);
		expect(events.map((e) => e.event)).toEqual([
			"message_start",
			"ping",
			"message_delta",
			"message_stop",
		]);
		expect(parseData(events[2] ?? {}).delta.stop_reason).toBe("end_turn");
	});

	for (const [label, delta] of [
		["text", { content: "Hel" }],
		[
			"a tool call",
			{
				tool_calls: [
					{
						index: 0,
						id: "call_1",
						type: "function",
						function: { name: "read", arguments: '{"pa' },
					},
				],
			},
		],
	] as const)
		it(`ends ${label} that stopped for length with stop_reason max_tokens`, async () => {
			const upstream = makeOpenAIStream([
				JSON.stringify({
					id: "c1",
					model: "gpt-4",
					choices: [{ index: 0, delta, finish_reason: null }],
				}),
				JSON.stringify({
					id: "c1",
					model: "gpt-4",
					choices: [{ index: 0, delta: {}, finish_reason: "length" }],
				}),
				"[DONE]",
			]);
			const events = parseSSEEvents(
				await readStream(transformStreamingResponse(upstream).body),
			);
			const msgDelta = events.find((e) => e.event === "message_delta");
			expect(parseData(msgDelta ?? {}).delta.stop_reason).toBe("max_tokens");
			expect(events.at(-1)?.event).toBe("message_stop");
		});

	it("emits message_stop after message_delta", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const types = events.map((e) => e.event);
		const msgDeltaIdx = types.lastIndexOf("message_delta");
		const msgStopIdx = types.indexOf("message_stop");
		expect(msgStopIdx).toBeGreaterThan(msgDeltaIdx);
	});

	it("forwards usage tokens from the upstream stream", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
				usage: { prompt_tokens: 20, completion_tokens: 5 },
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const msgDelta = events.find((e) => e.event === "message_delta");
		expect(msgDelta).toBeDefined();
		if (!msgDelta) throw new Error("expected message_delta event");
		const parsed = JSON.parse(dataOf(msgDelta));
		expect(parsed.usage.input_tokens).toBe(20);
		expect(parsed.usage.output_tokens).toBe(5);
	});

	it("subtracts the cache classes out of the reported prompt total", async () => {
		// `prompt_tokens` is the WHOLE prompt and `prompt_tokens_details` breaks
		// out parts of it. Forwarding the total as `input_tokens` while also
		// reporting the parts bills the cached prefix twice.
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "qwen3-coder-plus",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
				usage: {
					prompt_tokens: 1_000,
					completion_tokens: 5,
					prompt_tokens_details: {
						cached_tokens: 800,
						cache_creation_input_tokens: 100,
					},
				},
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const events = parseSSEEvents(await readStream(transformed.body));
		const msgDelta = events.find((e) => e.event === "message_delta");
		if (!msgDelta) throw new Error("expected message_delta event");
		const parsed = JSON.parse(dataOf(msgDelta));

		expect(parsed.usage.input_tokens).toBe(100);
		expect(parsed.usage.cache_read_input_tokens).toBe(800);
		expect(parsed.usage.cache_creation_input_tokens).toBe(100);
		// The four classes are additive, so they reconstruct the billable total.
		expect(
			parsed.usage.input_tokens +
				parsed.usage.cache_read_input_tokens +
				parsed.usage.cache_creation_input_tokens,
		).toBe(1_000);
	});

	describe("reporting that upstream sent no usage at all", () => {
		// The required counts below are emitted either way, because the Anthropic
		// shape demands them and a client SDK reads straight through them. The
		// mark is how the collector, reading this same translated stream, learns
		// they are this translator's placeholders rather than measurements.
		//
		// Marking and reading are module state, so they rely on running in ONE
		// process. That holds because this transform hands `forwardToClient` a
		// live in-memory stream, which does not cross a worker boundary; see the
		// premise on `upstream-usage-presence`.
		it("marks the request when no usage chunk ever arrives", async () => {
			resetUpstreamUsagePresence();
			const upstream = makeOpenAIStream(
				[
					JSON.stringify({
						id: "c1",
						model: "qwen3-coder-plus",
						choices: [
							{ index: 0, delta: { content: "Hi" }, finish_reason: null },
						],
					}),
					"[DONE]",
				],
				"req-silent",
			);
			const events = parseSSEEvents(
				await readStream(transformStreamingResponse(upstream).body),
			);
			const msgDelta = events.find((e) => e.event === "message_delta");
			if (!msgDelta) throw new Error("expected message_delta event");
			// The wire still carries what its shape requires.
			expect(JSON.parse(dataOf(msgDelta)).usage.output_tokens).toBe(0);
			// And the mark says those are placeholders. Read-once.
			expect(consumeUpstreamReportedNoUsage("req-silent")).toBe(true);
			expect(consumeUpstreamReportedNoUsage("req-silent")).toBe(false);
		});

		it("does NOT mark a request whose upstream did report usage", async () => {
			resetUpstreamUsagePresence();
			const upstream = makeOpenAIStream(
				[
					JSON.stringify({
						id: "c1",
						model: "qwen3-coder-plus",
						choices: [
							{ index: 0, delta: { content: "Hi" }, finish_reason: null },
						],
						usage: { prompt_tokens: 0, completion_tokens: 0 },
					}),
					"[DONE]",
				],
				"req-reported",
			);
			await readStream(transformStreamingResponse(upstream).body);
			// A reported all-zero vector is a measurement and must survive.
			expect(consumeUpstreamReportedNoUsage("req-reported")).toBe(false);
		});

		it("cannot mark a response that carries no request id", async () => {
			// A known limit rather than a bug: with nothing to key on, the row
			// falls back to the old behaviour. Pinned so it stays a decision.
			resetUpstreamUsagePresence();
			const upstream = makeOpenAIStream([
				JSON.stringify({
					id: "c1",
					model: "qwen3-coder-plus",
					choices: [
						{ index: 0, delta: { content: "Hi" }, finish_reason: null },
					],
				}),
				"[DONE]",
			]);
			await readStream(transformStreamingResponse(upstream).body);
			expect(consumeUpstreamReportedNoUsage(undefined)).toBe(false);
		});
	});

	it("leaves the prompt total alone when no cache detail is reported", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
				usage: { prompt_tokens: 1_000, completion_tokens: 5 },
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const events = parseSSEEvents(await readStream(transformed.body));
		const msgDelta = events.find((e) => e.event === "message_delta");
		if (!msgDelta) throw new Error("expected message_delta event");
		const parsed = JSON.parse(dataOf(msgDelta));

		expect(parsed.usage.input_tokens).toBe(1_000);
		// Nothing was reported for either cache class, so neither is stated. A 0
		// here would be a count upstream never sent.
		expect(parsed.usage.cache_read_input_tokens).toBeUndefined();
		expect(parsed.usage.cache_creation_input_tokens).toBeUndefined();
	});

	it("drops a cache count that exceeds its own prompt total", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "qwen3-coder-plus",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
				usage: {
					prompt_tokens: 10,
					completion_tokens: 5,
					prompt_tokens_details: { cached_tokens: 25 },
				},
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const events = parseSSEEvents(await readStream(transformed.body));
		const msgDelta = events.find((e) => e.event === "message_delta");
		if (!msgDelta) throw new Error("expected message_delta event");
		const parsed = JSON.parse(dataOf(msgDelta));

		// 25 cached tokens out of a 10-token prompt is not a vector to repair.
		// Cutting it to 10 would publish the proxy's arithmetic under the
		// provider's name, so the prompt total stands alone and no cache class
		// is claimed at all.
		expect(parsed.usage.input_tokens).toBe(10);
		expect(parsed.usage.cache_read_input_tokens).toBeUndefined();
		expect(parsed.usage.cache_creation_input_tokens).toBeUndefined();
	});

	it("includes content_block_stop for text block", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const types = events.map((e) => e.event);
		expect(types).toContain("content_block_stop");
	});
});

// ── transformStreamingResponse — tool call stream ────────────────────────────

describe("transformStreamingResponse — tool calls", () => {
	it("emits content_block_start with tool_use type on first tool call chunk", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_abc",
									type: "function",
									function: { name: "search", arguments: "" },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ index: 0, function: { arguments: '{"q":"bun"}' } },
							],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const blockStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);
		expect(blockStart).toBeDefined();
		if (!blockStart) throw new Error("expected block_start event");
		const blockStartData = JSON.parse(dataOf(blockStart));
		expect(blockStartData.content_block.name).toBe("search");
		expect(blockStartData.content_block.id).toBe("call_abc");
	});

	it("buffers all argument chunks and emits a single input_json_delta at [DONE]", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_abc",
									type: "function",
									function: { name: "search", arguments: '{"q"' },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ index: 0, function: { arguments: ':"bun"}' } }],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const deltas = events.filter(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "input_json_delta",
		);
		// Should be exactly one buffered emission
		expect(deltas).toHaveLength(1);
		const delta0 = deltas[0];
		expect(delta0).toBeDefined();
		if (!delta0) throw new Error("expected input_json_delta event");
		expect(JSON.parse(dataOf(delta0)).delta.partial_json).toBe('{"q":"bun"}');
	});

	it("emits message_delta with stop_reason tool_use for tool calls", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_1",
									type: "function",
									function: { name: "fn", arguments: "{}" },
								},
							],
						},
						finish_reason: "tool_calls",
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const msgDelta = events.find((e) => e.event === "message_delta");
		expect(msgDelta).toBeDefined();
		if (!msgDelta) throw new Error("expected message_delta event");
		expect(JSON.parse(dataOf(msgDelta)).delta.stop_reason).toBe("tool_use");
	});

	it("handles multiple parallel tool calls (indexes 0 and 1)", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_a",
									type: "function",
									function: { name: "search", arguments: '{"q":"a"}' },
								},
								{
									index: 1,
									id: "call_b",
									type: "function",
									function: { name: "lookup", arguments: '{"id":"1"}' },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const toolStarts = events.filter(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);
		expect(toolStarts).toHaveLength(2);
	});

	it("drops tool call chunks with invalid index (too large)", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 999,
									id: "call_overflow",
									type: "function",
									function: { name: "overflow", arguments: "{}" },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const events = parseSSEEvents(
			await readStream(transformStreamingResponse(upstream).body),
		);
		expect(events.map((e) => e.event)).toEqual([
			"message_start",
			"ping",
			"message_delta",
			"message_stop",
		]);
		expect(parseData(events[2] ?? {}).delta.stop_reason).toBe("end_turn");
	});
});

// ── transformStreamingResponse — flush (stream truncated without [DONE]) ─────

describe("transformStreamingResponse — flush path (no [DONE])", () => {
	it("emits stop events when stream ends without [DONE] for text content", async () => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				// Send a text chunk but no [DONE]
				controller.enqueue(
					encoder.encode(
						`data: ${JSON.stringify({
							id: "c1",
							model: "gpt-4",
							choices: [
								{ index: 0, delta: { content: "Hello" }, finish_reason: null },
							],
						})}\n\n`,
					),
				);
				controller.close(); // close without [DONE]
			},
		});
		const upstream = new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const types = events.map((e) => e.event);
		// Should emit message_stop and message_delta even without [DONE]
		expect(types).toContain("message_delta");
		expect(types).toContain("message_stop");
	});

	it("emits buffered tool call JSON on flush without [DONE]", async () => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					encoder.encode(
						`data: ${JSON.stringify({
							id: "c1",
							model: "gpt-4",
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call_flush",
												type: "function",
												function: { name: "fn", arguments: '{"x":1}' },
											},
										],
									},
									finish_reason: null,
								},
							],
						})}\n\n`,
					),
				);
				controller.close(); // truncated stream
			},
		});
		const upstream = new Response(body, {
			headers: { "content-type": "text/event-stream" },
		});
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const jsonDelta = events.find(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "input_json_delta",
		);
		expect(jsonDelta).toBeDefined();
	});

	for (const [label, delta] of [
		["text", { content: "Hel" }],
		[
			"a tool call",
			{
				tool_calls: [
					{
						index: 0,
						id: "call_1",
						type: "function",
						function: { name: "read", arguments: '{"pa' },
					},
				],
			},
		],
	] as const)
		it(`ends ${label} that stopped for length with stop_reason max_tokens`, async () => {
			const upstream = makeOpenAIStream([
				JSON.stringify({
					id: "c1",
					model: "gpt-4",
					choices: [{ index: 0, delta, finish_reason: null }],
				}),
				JSON.stringify({
					id: "c1",
					model: "gpt-4",
					choices: [{ index: 0, delta: {}, finish_reason: "length" }],
				}),
			]);
			const events = parseSSEEvents(
				await readStream(transformStreamingResponse(upstream).body),
			);
			const msgDelta = events.find((e) => e.event === "message_delta");
			expect(parseData(msgDelta ?? {}).delta.stop_reason).toBe("max_tokens");
		});

	it("ends a finished reply with no content with message_delta and message_stop", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "glm-5",
				choices: [
					{ index: 0, delta: { role: "assistant" }, finish_reason: null },
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "glm-5",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			}),
		]);
		const events = parseSSEEvents(
			await readStream(transformStreamingResponse(upstream).body),
		);
		expect(events.map((e) => e.event)).toEqual([
			"message_start",
			"ping",
			"message_delta",
			"message_stop",
		]);
		expect(parseData(events[2] ?? {}).delta.stop_reason).toBe("end_turn");
	});

	it("closes the text block when a malformed tool call opened no block of its own", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "glm-5",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
			}),
			JSON.stringify({
				id: "c1",
				model: "glm-5",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ index: 0, function: { arguments: "{}" } }],
						},
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "glm-5",
				choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			}),
		]);
		const events = parseSSEEvents(
			await readStream(transformStreamingResponse(upstream).body),
		);
		const types = events.map((e) => e.event);
		expect(types.slice(-3)).toEqual([
			"content_block_stop",
			"message_delta",
			"message_stop",
		]);
		expect(parseData(events.at(-3) ?? {}).index).toBe(0);
		expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("end_turn");
	});

	for (const finishReason of [null, ""])
		it(`leaves a reply with no content unfinished when finish_reason is ${JSON.stringify(finishReason)}`, async () => {
			const upstream = makeOpenAIStream([
				JSON.stringify({
					id: "c1",
					model: "glm-5",
					choices: [
						{
							index: 0,
							delta: { role: "assistant" },
							finish_reason: finishReason,
						},
					],
				}),
			]);
			const events = parseSSEEvents(
				await readStream(transformStreamingResponse(upstream).body),
			);
			expect(events.map((e) => e.event)).toEqual(["message_start", "ping"]);
		});
});

describe("transformStreamingResponse — empty finish_reason", () => {
	it("keeps an earlier length stop when a later chunk sends an empty finish_reason", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: "" }],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: {}, finish_reason: "length" }],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: {}, finish_reason: "" }],
			}),
			"[DONE]",
		]);
		const events = parseSSEEvents(
			await readStream(transformStreamingResponse(upstream).body),
		);
		const msgDelta = events.find((e) => e.event === "message_delta");
		expect(parseData(msgDelta ?? {}).delta.stop_reason).toBe("max_tokens");
	});
});

// ── transformStreamingResponse — thinking/reasoning blocks ───────────────────

describe("transformStreamingResponse — reasoning_content (thinking blocks)", () => {
	it("emits content_block_start with type thinking before first reasoning_content chunk", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Let me think..." },
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const thinkingStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "thinking",
		);
		expect(thinkingStart).toBeDefined();
		if (!thinkingStart) throw new Error("expected thinking block_start event");
		expect(JSON.parse(dataOf(thinkingStart)).index).toBe(0);
	});

	it("emits content_block_delta with type thinking_delta for reasoning_content chunks", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "First thought." },
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: " Second thought." },
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const thinkingDeltas = events.filter(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "thinking_delta",
		);
		expect(thinkingDeltas.length).toBeGreaterThanOrEqual(2);
		const thoughts = thinkingDeltas.map((e) => parseData(e).delta.thinking);
		expect(thoughts).toContain("First thought.");
		expect(thoughts).toContain(" Second thought.");
	});

	it("emits content_block_start for thinking only once across multiple chunks", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{ index: 0, delta: { reasoning_content: "A" }, finish_reason: null },
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{ index: 0, delta: { reasoning_content: "B" }, finish_reason: null },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const thinkingStarts = events.filter(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "thinking",
		);
		expect(thinkingStarts).toHaveLength(1);
	});

	it("closes thinking block (content_block_stop at index 0) before opening text block when text follows", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Thinking..." },
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{ index: 0, delta: { content: "Answer." }, finish_reason: null },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const types = events.map((e) => e.event);

		// content_block_stop at index 0 must appear before content_block_start for text
		const stops = events
			.map((e, i) => ({ e, i }))
			.filter(
				({ e }) => e.event === "content_block_stop" && parseData(e).index === 0,
			);
		const textStart = events
			.map((e, i) => ({ e, i }))
			.find(
				({ e }) =>
					e.event === "content_block_start" &&
					parseData(e).content_block?.type === "text",
			);
		expect(stops).toHaveLength(1);
		expect(textStart).toBeDefined();
		if (!textStart) throw new Error("expected text content_block_start event");
		expect(stops[0]?.i).toBeLessThan(textStart.i);

		// text block must be at index 1
		expect(JSON.parse(dataOf(textStart.e)).index).toBe(1);
		expect(types).toContain("message_start");
	});

	it("emits text block at index 1 when thinking preceded it", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Think." },
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{ index: 0, delta: { content: "Reply." }, finish_reason: null },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const textBlockStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);
		expect(textBlockStart).toBeDefined();
		if (!textBlockStart) throw new Error("expected text block_start event");
		expect(JSON.parse(dataOf(textBlockStart)).index).toBe(1);

		// text_delta should also be at index 1
		const textDeltas = events.filter(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "text_delta",
		);
		expect(textDeltas.length).toBeGreaterThanOrEqual(1);
		const textDelta0 = textDeltas[0];
		expect(textDelta0).toBeDefined();
		if (!textDelta0) throw new Error("expected text_delta event");
		expect(JSON.parse(dataOf(textDelta0)).index).toBe(1);
	});

	it("emits content_block_stop at index 1 on stream end when thinking+text both present", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Think." },
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{ index: 0, delta: { content: "Answer." }, finish_reason: "stop" },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		// Exactly 2 content_block_stop events: thinking (index 0) and text (index 1)
		const allStops = events.filter((e) => e.event === "content_block_stop");
		expect(allStops).toHaveLength(2);
		expect(allStops.map((e) => parseData(e).index).sort()).toEqual([0, 1]);
	});

	it("handles reasoning_content only (no text) — thinking block without text block", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Pure thought." },
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		// Thinking block start was emitted
		const thinkingStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "thinking",
		);
		expect(thinkingStart).toBeDefined();

		// No text block start emitted
		const textStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);
		expect(textStart).toBeUndefined();

		// Thinking block must be closed exactly once and message terminated
		const stops = events.filter((e) => e.event === "content_block_stop");
		expect(stops).toHaveLength(1);
		const stop0 = stops[0];
		expect(stop0).toBeDefined();
		if (!stop0) throw new Error("expected content_block_stop event");
		expect(JSON.parse(dataOf(stop0)).index).toBe(0);
		const types = events.map((e) => e.event);
		expect(types).toContain("message_stop");
	});

	it("closes thinking block before first tool_use block when reasoning_content precedes tool_calls", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Thinking..." },
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "tc1",
									type: "function",
									function: { name: "search", arguments: "" },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ index: 0, function: { arguments: '{"q":"hi"}' } }],
						},
						finish_reason: "tool_calls",
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		const thinkingStart = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "thinking",
		);
		const thinkingStop = events.findIndex(
			(e) => e.event === "content_block_stop" && parseData(e).index === 0,
		);
		const toolStart = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);

		expect(thinkingStart).toBeGreaterThanOrEqual(0);
		expect(thinkingStop).toBeGreaterThanOrEqual(0);
		expect(toolStart).toBeGreaterThanOrEqual(0);
		// thinking must be closed before tool opens
		expect(thinkingStop).toBeLessThan(toolStart);
		// tool block gets index 1 (thinking consumed 0)
		const toolStartEvent = events[toolStart];
		expect(toolStartEvent).toBeDefined();
		if (!toolStartEvent)
			throw new Error("expected tool_use block_start event at index");
		expect(JSON.parse(dataOf(toolStartEvent)).index).toBe(1);
	});

	it("closes text block before first tool_use block when text precedes tool_calls", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4o",
				choices: [
					{
						index: 0,
						delta: { content: "Let me check." },
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4o",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "tc1",
									type: "function",
									function: { name: "search", arguments: "" },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4o",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [{ index: 0, function: { arguments: '{"q":"x"}' } }],
						},
						finish_reason: "tool_calls",
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		const textStartIdx = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);
		const textStopIdx = events.findIndex(
			(e) => e.event === "content_block_stop" && parseData(e).index === 0,
		);
		const toolStartIdx = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);

		expect(textStartIdx).toBeGreaterThanOrEqual(0);
		expect(textStopIdx).toBeGreaterThanOrEqual(0);
		expect(toolStartIdx).toBeGreaterThanOrEqual(0);
		// text block (idx=0) must be closed before tool block opens
		expect(textStopIdx).toBeLessThan(toolStartIdx);
		// tool block gets index 1
		const toolStartEvent2 = events[toolStartIdx];
		expect(toolStartEvent2).toBeDefined();
		if (!toolStartEvent2)
			throw new Error("expected tool_use block_start event at index");
		expect(JSON.parse(dataOf(toolStartEvent2)).index).toBe(1);
	});

	it("closes text block before thinking block when content precedes reasoning_content", async () => {
		// text chunk → reasoning_content chunk → [DONE]
		// Text block (index 0) must be closed before thinking block (index 1) opens.
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{ index: 0, delta: { content: "Intro." }, finish_reason: null },
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Now thinking." },
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		const textStartIdx = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);
		const textStopIdx = events.findIndex(
			(e) => e.event === "content_block_stop" && parseData(e).index === 0,
		);
		const thinkingStartIdx = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "thinking",
		);

		expect(textStartIdx).toBeGreaterThanOrEqual(0);
		expect(textStopIdx).toBeGreaterThanOrEqual(0);
		expect(thinkingStartIdx).toBeGreaterThanOrEqual(0);
		// text block (index 0) closed before thinking block opens
		expect(textStopIdx).toBeLessThan(thinkingStartIdx);
		// thinking block gets index 1
		const thinkingStartEvent = events[thinkingStartIdx];
		expect(thinkingStartEvent).toBeDefined();
		if (!thinkingStartEvent)
			throw new Error("expected thinking block_start event at index");
		expect(JSON.parse(dataOf(thinkingStartEvent)).index).toBe(1);
		// exactly 2 content_block_stop events: one for text (index 0), one for thinking (index 1)
		const stops = events.filter((e) => e.event === "content_block_stop");
		expect(stops).toHaveLength(2);
		expect(stops.map((e) => parseData(e).index).sort()).toEqual([0, 1]);
	});

	it("handles same-delta reasoning_content + content: emits thinking block then text block", async () => {
		// Single delta chunk carries both reasoning_content and content.
		// Thinking block (index 0) must come before text block (index 1).
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "deepseek-r1",
				choices: [
					{
						index: 0,
						delta: { reasoning_content: "Think.", content: "Answer." },
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		const thinkingStartIdx = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "thinking",
		);
		const textStartIdx = events.findIndex(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);

		expect(thinkingStartIdx).toBeGreaterThanOrEqual(0);
		expect(textStartIdx).toBeGreaterThanOrEqual(0);
		// thinking block (index 0) before text block (index 1)
		expect(thinkingStartIdx).toBeLessThan(textStartIdx);
		const thinkingStartEv = events[thinkingStartIdx];
		expect(thinkingStartEv).toBeDefined();
		if (!thinkingStartEv)
			throw new Error("expected thinking block_start event at index");
		const textStartEv = events[textStartIdx];
		expect(textStartEv).toBeDefined();
		if (!textStartEv)
			throw new Error("expected text block_start event at index");
		expect(JSON.parse(dataOf(thinkingStartEv)).index).toBe(0);
		expect(JSON.parse(dataOf(textStartEv)).index).toBe(1);

		// thinking block closed before text block opens
		const thinkingStopIdx = events.findIndex(
			(e) => e.event === "content_block_stop" && parseData(e).index === 0,
		);
		expect(thinkingStopIdx).toBeGreaterThanOrEqual(0);
		expect(thinkingStopIdx).toBeLessThan(textStartIdx);
		// exactly 2 content_block_stop events: one for thinking (index 0), one for text (index 1)
		const stops = events.filter((e) => e.event === "content_block_stop");
		expect(stops).toHaveLength(2);
		expect(stops.map((e) => parseData(e).index).sort()).toEqual([0, 1]);
	});
});

// ── transformStreamingResponse — model extraction ────────────────────────────

describe("transformStreamingResponse — model extraction", () => {
	it("extracts model from first chunk and includes it in message_start", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "claude-sonnet-4-5",
				choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const msgStart = events.find((e) => e.event === "message_start");
		expect(msgStart).toBeDefined();
		if (!msgStart) throw new Error("expected message_start event");
		const parsed = JSON.parse(dataOf(msgStart));
		expect(parsed.message.model).toBe("claude-sonnet-4-5");
	});
});

// ── transformStreamingResponse — response metadata ───────────────────────────

describe("transformStreamingResponse — response metadata", () => {
	it("preserves the upstream status code", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		expect(transformed.status).toBe(200);
	});
});

// ── transformStreamingResponse — block index collision ───────────────────────

describe("transformStreamingResponse — block index assignment", () => {
	it("text-only: text block gets index 0", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { content: "Hello" }, finish_reason: null },
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const textStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);
		expect(textStart).toBeDefined();
		if (!textStart) throw new Error("expected text block_start event");
		expect(JSON.parse(dataOf(textStart)).index).toBe(0);

		const textDeltas = events.filter(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "text_delta",
		);
		for (const d of textDeltas) {
			expect(parseData(d).index).toBe(0);
		}
	});

	it("tool-only: first tool call (OpenAI index 0) gets Anthropic block index 0", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_abc",
									type: "function",
									function: { name: "search", arguments: '{"q":"test"}' },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);
		const toolStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);
		expect(toolStart).toBeDefined();
		if (!toolStart) throw new Error("expected tool_use block_start event");
		expect(JSON.parse(dataOf(toolStart)).index).toBe(0);
	});

	it("text then tool: text gets index 0, tool gets index 1 — no collision", async () => {
		// OpenAI sends text content first, then tool_calls[0] — both naively map to index 0.
		// The fix ensures the tool call is assigned the next monotonic block index (1).
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{ index: 0, delta: { content: "thinking..." }, finish_reason: null },
				],
			}),
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_xyz",
									type: "function",
									function: { name: "lookup", arguments: '{"id":1}' },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		const textStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "text",
		);
		const toolStart = events.find(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);

		expect(textStart).toBeDefined();
		expect(toolStart).toBeDefined();
		if (!textStart) throw new Error("expected text block_start event");
		if (!toolStart) throw new Error("expected tool_use block_start event");

		const textIdx = JSON.parse(dataOf(textStart)).index;
		const toolIdx = JSON.parse(dataOf(toolStart)).index;

		// Indices must be distinct — no collision
		expect(textIdx).not.toBe(toolIdx);
		// Text block came first: index 0; tool block came second: index 1
		expect(textIdx).toBe(0);
		expect(toolIdx).toBe(1);

		// The input_json_delta must carry the same Anthropic index as the tool block_start
		const jsonDelta = events.find(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "input_json_delta",
		);
		expect(jsonDelta).toBeDefined();
		if (!jsonDelta) throw new Error("expected input_json_delta event");
		expect(JSON.parse(dataOf(jsonDelta)).index).toBe(toolIdx);

		// The content_block_stop for the tool must match too
		const stops = events.filter((e) => e.event === "content_block_stop");
		const stopIndices = stops.map((e) => parseData(e).index);
		expect(stopIndices).toContain(toolIdx);
	});

	it("multiple tool calls: each gets a distinct monotonic Anthropic block index", async () => {
		const upstream = makeOpenAIStream([
			JSON.stringify({
				id: "c1",
				model: "gpt-4",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_a",
									type: "function",
									function: { name: "search", arguments: '{"q":"a"}' },
								},
								{
									index: 1,
									id: "call_b",
									type: "function",
									function: { name: "lookup", arguments: '{"id":"1"}' },
								},
							],
						},
						finish_reason: null,
					},
				],
			}),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const raw = await readStream(transformed.body);
		const events = parseSSEEvents(raw);

		const toolStarts = events.filter(
			(e) =>
				e.event === "content_block_start" &&
				parseData(e).content_block?.type === "tool_use",
		);
		expect(toolStarts).toHaveLength(2);

		const indices = toolStarts.map((e) => parseData(e).index);
		// All indices must be unique
		expect(new Set(indices).size).toBe(2);
		// Must be 0 and 1 (monotonically assigned)
		expect(indices.sort()).toEqual([0, 1]);
	});
});

describe("transformStreamingResponse — `reasoning` alias (OpenRouter-shaped gateways)", () => {
	function reasoningChunk(delta: Record<string, unknown>): string {
		return JSON.stringify({
			id: "c1",
			model: "openai/gpt-6-luna",
			choices: [{ index: 0, delta, finish_reason: null }],
		});
	}

	async function thinkingTexts(chunks: string[]): Promise<string[]> {
		const transformed = transformStreamingResponse(makeOpenAIStream(chunks));
		const events = parseSSEEvents(await readStream(transformed.body));
		return events
			.filter(
				(e) =>
					e.event === "content_block_delta" &&
					parseData(e).delta?.type === "thinking_delta",
			)
			.map((e) => parseData(e).delta.thinking ?? "");
	}

	it("emits delta.reasoning as thinking before the text", async () => {
		const upstream = makeOpenAIStream([
			reasoningChunk({ reasoning: "Weighing it." }),
			reasoningChunk({ content: "Done." }),
			"[DONE]",
		]);
		const transformed = transformStreamingResponse(upstream);
		const events = parseSSEEvents(await readStream(transformed.body));
		const starts = events
			.filter((e) => e.event === "content_block_start")
			.map((e) => parseData(e).content_block?.type);
		expect(starts).toEqual(["thinking", "text"]);
		const thinking = events.find(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "thinking_delta",
		);
		expect(thinking && parseData(thinking).delta.thinking).toBe("Weighing it.");
	});

	it("emits a delta carrying both fields once, from reasoning_content", async () => {
		expect(
			await thinkingTexts([
				reasoningChunk({ reasoning_content: "A", reasoning: "A" }),
				reasoningChunk({ reasoning: "B" }),
				"[DONE]",
			]),
		).toEqual(["A", "B"]);
	});

	it("ignores a non-string delta.reasoning", async () => {
		expect(
			await thinkingTexts([
				reasoningChunk({ reasoning: { effort: "high" }, content: "x" }),
				"[DONE]",
			]),
		).toEqual([]);
	});
});

// ── transformStreamingResponse — mixed deltas and resumed blocks ─────────────

/**
 * The Anthropic stream invariants a client relies on: every delta targets a
 * block that is started and not yet stopped, every started block is stopped
 * exactly once, and all of it happens before message_delta. Returns the
 * started blocks as `index:type` in start order.
 */
function assertWellFormedBlocks(
	events: Array<{ event?: string; data?: string }>,
): string[] {
	const started: string[] = [];
	const open = new Set<number>();
	const stopped = new Set<number>();
	let ended = false;
	for (const e of events) {
		if (e.event === "message_delta") ended = true;
		if (
			e.event !== "content_block_start" &&
			e.event !== "content_block_delta" &&
			e.event !== "content_block_stop"
		)
			continue;
		expect(ended).toBe(false);
		const p = parseData(e);
		if (e.event === "content_block_start") {
			expect(open.has(p.index) || stopped.has(p.index)).toBe(false);
			open.add(p.index);
			started.push(`${p.index}:${p.content_block.type}`);
		} else if (e.event === "content_block_delta") {
			expect(open.has(p.index)).toBe(true);
		} else {
			expect(open.has(p.index)).toBe(true);
			open.delete(p.index);
			stopped.add(p.index);
		}
	}
	expect([...open]).toEqual([]);
	expect(ended).toBe(true);
	return started;
}

function mixedChunk(
	delta: Record<string, unknown>,
	finishReason: string | null = null,
) {
	return JSON.stringify({
		id: "c1",
		model: "glm-5",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	});
}

const readToolCall = (args: string) => ({
	tool_calls: [
		{ index: 0, id: "call_1", function: { name: "Read", arguments: args } },
	],
});

/** The text, thinking or tool JSON each block received, keyed by block index. */
function deltasByBlock(events: Array<{ event?: string; data?: string }>) {
	const out: Record<number, string> = {};
	for (const e of events) {
		if (e.event !== "content_block_delta") continue;
		const p = parseData(e);
		out[p.index] =
			(out[p.index] ?? "") +
			(p.delta.text ?? p.delta.thinking ?? p.delta.partial_json ?? "");
	}
	return out;
}

async function translate(chunks: string[]) {
	return parseSSEEvents(
		await readStream(transformStreamingResponse(makeOpenAIStream(chunks)).body),
	);
}

describe("transformStreamingResponse — mixed deltas and resumed blocks", () => {
	/** No id or name, so it opens no tool block. */
	const malformedTool = {
		tool_calls: [{ index: 0, function: { arguments: "{}" } }],
	};

	it("ignores everything after [DONE] in the same chunk", async () => {
		const events = await translate([
			mixedChunk(readToolCall("{}")),
			"[DONE]",
			"[DONE]",
			mixedChunk({ content: "late" }),
		]);
		expect(assertWellFormedBlocks(events)).toEqual(["0:tool_use"]);
		expect(events.filter((e) => e.event === "message_stop")).toHaveLength(1);
		expect(deltasByBlock(events)).toEqual({ 0: "{}" });
	});

	it("ends text followed by a malformed tool call at EOF with no finish_reason", async () => {
		const events = await translate([
			mixedChunk({ content: "Hi" }),
			mixedChunk(malformedTool),
		]);
		expect(assertWellFormedBlocks(events)).toEqual(["0:text"]);
		expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("end_turn");
	});

	// Every case below runs twice: ended by [DONE], and cut at EOF after a
	// finish_reason, which takes the flush path.
	for (const ending of ["[DONE]", "EOF"] as const) {
		const done = ending === "[DONE]" ? ["[DONE]"] : [];

		it(`ends a reply whose only tool call was malformed with end_turn (${ending})`, async () => {
			const events = await translate([
				mixedChunk(malformedTool),
				mixedChunk({}, "tool_calls"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual([]);
			expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("end_turn");
		});

		it(`keeps text that shares a delta with a malformed tool call (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ content: "Hi", ...malformedTool }),
				mixedChunk({}, "tool_calls"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual(["0:text"]);
			expect(deltasByBlock(events)).toEqual({ 0: "Hi" });
			expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("end_turn");
		});

		it(`opens a new thinking block when reasoning resumes after a tool call (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ reasoning_content: "a" }),
				mixedChunk(readToolCall("{}")),
				mixedChunk({ reasoning_content: "c" }),
				mixedChunk({}, "tool_calls"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual([
				"0:thinking",
				"1:tool_use",
				"2:thinking",
			]);
			expect(deltasByBlock(events)).toEqual({ 0: "a", 1: "{}", 2: "c" });
			expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("tool_use");
		});

		it(`keeps text that shares a delta with the first tool call (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ content: "Reading it.", ...readToolCall('{"path":"a"}') }),
				mixedChunk({}, "tool_calls"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual(["0:text", "1:tool_use"]);
			expect(deltasByBlock(events)).toEqual({
				0: "Reading it.",
				1: '{"path":"a"}',
			});
		});

		it(`keeps reasoning that shares a delta with the first tool call (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ reasoning_content: "Need it.", ...readToolCall("{}") }),
				mixedChunk({}, "tool_calls"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual([
				"0:thinking",
				"1:tool_use",
			]);
			expect(deltasByBlock(events)[0]).toBe("Need it.");
		});

		it(`keeps text sent with an empty tool_calls array (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ content: "Hi", tool_calls: [] }),
				mixedChunk({}, "stop"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual(["0:text"]);
			expect(deltasByBlock(events)).toEqual({ 0: "Hi" });
		});

		it(`opens a new block each time reasoning and text alternate (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ reasoning_content: "a" }),
				mixedChunk({ content: "b" }),
				mixedChunk({ reasoning_content: "c" }),
				mixedChunk({ content: "d" }),
				mixedChunk({}, "stop"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual([
				"0:thinking",
				"1:text",
				"2:thinking",
				"3:text",
			]);
			expect(deltasByBlock(events)).toEqual({ 0: "a", 1: "b", 2: "c", 3: "d" });
			expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("end_turn");
		});

		it(`opens a new text block when text follows a tool call (${ending})`, async () => {
			const events = await translate([
				mixedChunk({ content: "First." }),
				mixedChunk(readToolCall('{"path":"a"}')),
				mixedChunk({ content: "Then." }),
				mixedChunk({}, "tool_calls"),
				...done,
			]);
			expect(assertWellFormedBlocks(events)).toEqual([
				"0:text",
				"1:tool_use",
				"2:text",
			]);
			expect(deltasByBlock(events)).toEqual({
				0: "First.",
				1: '{"path":"a"}',
				2: "Then.",
			});
			expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("tool_use");
		});
	}
});

describe("transformStreamingResponse — tool-call argument cap", () => {
	// The cap is 1,000,000 characters of accumulated arguments per tool call.
	// Assertions stay boolean or small so a failure doesn't print a megabyte.
	const argsDelta = (args: string) => ({
		tool_calls: [{ index: 0, function: { arguments: args } }],
	});
	const overflowError = (events: Array<{ event?: string; data?: string }>) =>
		events.filter((e) => e.event === "error").map((e) => JSON.parse(dataOf(e)));
	const hasEvent = (
		events: Array<{ event?: string; data?: string }>,
		name: string,
	) => events.some((e) => e.event === name);

	it("fails the reply when accumulated arguments pass the cap", async () => {
		const events = await translate([
			mixedChunk(readToolCall('{"a":"')),
			mixedChunk(argsDelta("x".repeat(400_000))),
			mixedChunk(argsDelta("y".repeat(400_000))),
			mixedChunk(argsDelta("z".repeat(400_000))),
			mixedChunk(argsDelta('"}')),
			mixedChunk({}, "tool_calls"),
			"[DONE]",
		]);

		expect(overflowError(events)).toEqual([
			{
				type: "error",
				error: {
					type: "api_error",
					code: "tool_call_arguments_too_large",
					message: "Tool call arguments exceeded the 1000000-character limit",
				},
			},
		]);
		expect(events.at(-1)?.event).toBe("error");
		// No truncated input reaches the client, and nothing ends the message.
		const inputDeltas = events.filter(
			(e) =>
				e.event === "content_block_delta" &&
				parseData(e).delta?.type === "input_json_delta",
		);
		expect(inputDeltas.length).toBe(0);
		expect(hasEvent(events, "message_delta")).toBe(false);
		expect(hasEvent(events, "message_stop")).toBe(false);
	});

	it("fails the reply when a single chunk passes the cap", async () => {
		const events = await translate([
			mixedChunk(readToolCall(`{"a":"${"x".repeat(1_000_000)}"}`)),
			"[DONE]",
		]);

		expect(overflowError(events).length).toBe(1);
		expect(hasEvent(events, "message_stop")).toBe(false);
	});

	it("delivers arguments of exactly the cap", async () => {
		// {"a":" and "} are 8 of the 1,000,000 characters.
		const filler = "x".repeat(999_992);
		const events = await translate([
			mixedChunk(readToolCall('{"a":"')),
			mixedChunk(argsDelta(filler.slice(0, 500_000))),
			mixedChunk(argsDelta(`${filler.slice(500_000)}"}`)),
			"[DONE]",
		]);

		expect(overflowError(events).length).toBe(0);
		const input = JSON.parse(deltasByBlock(events)[0] ?? "") as { a: string };
		expect(input.a === filler).toBe(true);
		expect(parseData(events.at(-2) ?? {}).delta.stop_reason).toBe("tool_use");
	});

	it("ends the stream and stops reading upstream when the overflow arrives on an open stream", async () => {
		let upstreamReleased = false;
		const encoder = new TextEncoder();
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of [
					mixedChunk(readToolCall('{"a":"')),
					mixedChunk(argsDelta("x".repeat(1_000_001))),
				]) {
					controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
				}
				// Never closes: a provider still generating after the overflow.
			},
			cancel() {
				upstreamReleased = true;
			},
		});
		const transformed = transformStreamingResponse(
			new Response(upstream, {
				headers: { "content-type": "text/event-stream" },
			}),
		);

		const raw = await Promise.race([
			readStream(transformed.body),
			Bun.sleep(2000).then(() => "timed out"),
		]);

		expect(raw === "timed out").toBe(false);
		expect(overflowError(parseSSEEvents(raw)).length).toBe(1);
		await Bun.sleep(0);
		expect(upstreamReleased).toBe(true);
	});
});
