import { describe, expect, test } from "bun:test";
import { translateAnthropicResponseToResponses } from "../response-translator";
import { ToolTranslation } from "../tool-translation";
import type { AnthropicResponse } from "../types";

function makeBaseResponse(
	overrides: Partial<AnthropicResponse> = {},
): AnthropicResponse {
	return {
		id: "msg_base",
		type: "message",
		role: "assistant",
		model: "claude-3-5-sonnet-20241022",
		content: [],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 20 },
		...overrides,
	};
}

describe("translateAnthropicResponseToResponses", () => {
	test("omits unknown nullable Anthropic cache counters", () => {
		const response = translateAnthropicResponseToResponses(
			makeBaseResponse({
				usage: {
					input_tokens: 5,
					output_tokens: 2,
					cache_creation_input_tokens: null,
					cache_read_input_tokens: null,
				},
			}),
			"resp_unknown",
			"model",
		);
		expect(response.usage).toEqual({
			input_tokens: 5,
			output_tokens: 2,
			total_tokens: 7,
		});
	});
	test("keeps missing cache reads distinct from explicit zero and ignores malformed evidence", () => {
		for (const reads of [
			undefined,
			null,
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			const response = translateAnthropicResponseToResponses(
				makeBaseResponse({
					usage: {
						input_tokens: 5,
						output_tokens: 2,
						cache_creation_input_tokens: 10,
						cache_read_input_tokens: reads,
					},
				}),
				"resp_write",
				"model",
			);
			expect(response.usage).toEqual({
				input_tokens: 15,
				output_tokens: 2,
				total_tokens: 17,
				input_tokens_details: {
					cache_write_tokens: 10,
					...(reads === 0 ? { cached_tokens: 0 } : {}),
				},
			});
		}
	});
	test("includes cache reads and writes in total input while identifying them separately", () => {
		const response = translateAnthropicResponseToResponses(
			makeBaseResponse({
				usage: {
					input_tokens: 12,
					output_tokens: 8,
					cache_read_input_tokens: 100,
					cache_creation_input_tokens: 30,
				},
			}),
			"resp_cache",
			"swe-2",
		);
		expect(response.usage).toEqual({
			input_tokens: 142,
			output_tokens: 8,
			total_tokens: 150,
			input_tokens_details: { cached_tokens: 100, cache_write_tokens: 30 },
		});
	});
	test("text-only response → single OutputMessageItem in output[]", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "Hello world" }],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_001",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(1);
		const item = result.output[0];
		expect(item.type).toBe("message");
		if (item.type === "message") {
			expect(item.id).toBe("resp_001_msg_0");
			expect(item.role).toBe("assistant");
			expect(item.status).toBe("completed");
			expect(item.content).toHaveLength(1);
			expect(item.content[0].type).toBe("output_text");
			if (item.content[0].type === "output_text") {
				expect(item.content[0].text).toBe("Hello world");
			}
		}
	});

	test("tool use response → single OutputFunctionCallItem, arguments is valid JSON string", () => {
		const resp = makeBaseResponse({
			content: [
				{
					type: "tool_use",
					id: "toolu_abc",
					name: "get_weather",
					input: { city: "London" },
				},
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_002",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(1);
		const item = result.output[0];
		expect(item.type).toBe("function_call");
		if (item.type === "function_call") {
			expect(item.id).toBe("resp_002_fc_0");
			expect(item.call_id).toBe("toolu_abc");
			expect(item.name).toBe("get_weather");
			expect(item.status).toBe("completed");
			expect(() => JSON.parse(item.arguments)).not.toThrow();
			expect(JSON.parse(item.arguments)).toEqual({ city: "London" });
		}
	});

	test("mixed response (text + tool) → two items, message first", () => {
		const resp = makeBaseResponse({
			content: [
				{ type: "text", text: "Sure, let me check." },
				{
					type: "tool_use",
					id: "toolu_xyz",
					name: "search",
					input: { query: "weather" },
				},
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_003",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(2);
		expect(result.output[0].type).toBe("message");
		expect(result.output[1].type).toBe("function_call");

		const msg = result.output[0];
		if (msg.type === "message") {
			expect(msg.content[0].type === "output_text" && msg.content[0].text).toBe(
				"Sure, let me check.",
			);
		}

		const fc = result.output[1];
		if (fc.type === "function_call") {
			expect(fc.call_id).toBe("toolu_xyz");
			expect(fc.name).toBe("search");
		}
	});

	test("multiple tool_use blocks → multiple OutputFunctionCallItem entries", () => {
		const resp = makeBaseResponse({
			content: [
				{
					type: "tool_use",
					id: "toolu_1",
					name: "tool_a",
					input: { x: 1 },
				},
				{
					type: "tool_use",
					id: "toolu_2",
					name: "tool_b",
					input: { y: 2 },
				},
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_004",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(2);
		expect(result.output[0].type).toBe("function_call");
		expect(result.output[1].type).toBe("function_call");

		const fc0 = result.output[0];
		const fc1 = result.output[1];
		if (fc0.type === "function_call") {
			expect(fc0.id).toBe("resp_004_fc_0");
			expect(fc0.call_id).toBe("toolu_1");
			expect(fc0.name).toBe("tool_a");
		}
		if (fc1.type === "function_call") {
			expect(fc1.id).toBe("resp_004_fc_1");
			expect(fc1.call_id).toBe("toolu_2");
			expect(fc1.name).toBe("tool_b");
		}
	});

	test("usage fields map correctly (input_tokens, output_tokens, total = sum)", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "hi" }],
			usage: { input_tokens: 42, output_tokens: 17 },
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_005",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.usage).toBeDefined();
		expect(result.usage?.input_tokens).toBe(42);
		expect(result.usage?.output_tokens).toBe(17);
		expect(result.usage?.total_tokens).toBe(59);
	});

	test("response id, object, status fields are present and correct", () => {
		const resp = makeBaseResponse({
			content: [{ type: "text", text: "ok" }],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_006",
			"my-model",
		);

		expect(result.id).toBe("resp_006");
		expect(result.object).toBe("response");
		expect(result.status).toBe("completed");
		expect(result.model).toBe(resp.model);
		expect(typeof result.created_at).toBe("number");
		expect(result.created_at).toBeGreaterThan(0);
	});

	describe("terminal status", () => {
		const toolReply: AnthropicResponse["content"] = [
			{ type: "text", text: "Reading it." },
			{ type: "tool_use", id: "toolu_1", name: "read", input: {} },
		];

		test("max_tokens under the client's own cap is incomplete for max_output_tokens", () => {
			const result = translateAnthropicResponseToResponses(
				makeBaseResponse({ content: toolReply, stop_reason: "max_tokens" }),
				"resp_t",
				"m",
				undefined,
				{ clientCappedOutput: true },
			);
			expect(result.status).toBe("incomplete");
			expect(result.incomplete_details).toEqual({
				reason: "max_output_tokens",
			});
			expect(result.output.map((item) => item.type)).toEqual([
				"message",
				"function_call",
			]);
			expect(result.usage).toMatchObject({ output_tokens: 20 });
		});

		test("max_tokens under the supplied cap stays completed", () => {
			const result = translateAnthropicResponseToResponses(
				makeBaseResponse({ content: toolReply, stop_reason: "max_tokens" }),
				"resp_t",
				"m",
			);
			expect(result.status).toBe("completed");
			expect(result).not.toHaveProperty("incomplete_details");
		});

		test("model_context_window_exceeded fails for context_length_exceeded", () => {
			const result = translateAnthropicResponseToResponses(
				makeBaseResponse({
					content: toolReply,
					stop_reason: "model_context_window_exceeded",
				}),
				"resp_t",
				"m",
				undefined,
				{ clientCappedOutput: true },
			);
			expect(result.status).toBe("failed");
			expect(result.error).toMatchObject({ code: "context_length_exceeded" });
			expect(result).not.toHaveProperty("incomplete_details");
		});

		for (const stopReason of [
			"tool_use",
			"end_turn",
			"stop_sequence",
			"pause_turn",
			null,
		])
			test(`${stopReason} stays completed`, () => {
				const result = translateAnthropicResponseToResponses(
					makeBaseResponse({ content: toolReply, stop_reason: stopReason }),
					"resp_t",
					"m",
					undefined,
					{ clientCappedOutput: true },
				);
				expect(result.status).toBe("completed");
				expect(result).not.toHaveProperty("incomplete_details");
				expect(result).not.toHaveProperty("metadata");
				expect(result.output.map((item) => item.type)).toEqual([
					"message",
					"function_call",
				]);
			});

		describe("refusal", () => {
			const CYBER = {
				type: "refusal",
				category: "cyber",
				fallback_credit_token: "credit-secret",
			};

			test("stays completed, its category in metadata and a refusal message last", () => {
				const result = translateAnthropicResponseToResponses(
					makeBaseResponse({
						content: toolReply,
						stop_reason: "refusal",
						stop_details: CYBER,
					}),
					"resp_t",
					"m",
					undefined,
					{ clientCappedOutput: true },
				);
				expect(result.status).toBe("completed");
				expect(result).not.toHaveProperty("incomplete_details");
				expect(result.metadata).toEqual({ refusal_category: "cyber" });
				expect(result.output).toHaveLength(3);
				expect(result.output[0]).toMatchObject({
					type: "message",
					content: [{ type: "output_text", text: "Reading it." }],
				});
				expect(result.output[1]).toMatchObject({ type: "function_call" });
				expect(result.output[2]).toEqual({
					type: "message",
					id: expect.any(String),
					role: "assistant",
					content: [
						{
							type: "refusal",
							refusal: "The model refused to answer (category cyber)",
						},
					],
					status: "completed",
				});
				const ids = result.output.map((item) => item.id);
				expect(new Set(ids).size).toBe(ids.length);
				expect(JSON.stringify(result)).not.toContain("credit-secret");
			});

			test("carries no metadata when it named no category", () => {
				const result = translateAnthropicResponseToResponses(
					makeBaseResponse({ stop_reason: "refusal", stop_details: null }),
					"resp_t",
					"m",
				);
				expect(result.status).toBe("completed");
				expect(result).not.toHaveProperty("metadata");
				expect(result.output).toEqual([
					expect.objectContaining({
						content: [
							{ type: "refusal", refusal: "The model refused to answer" },
						],
					}),
				]);
			});

			test("words itself with the upstream's explanation when it gave one", () => {
				const result = translateAnthropicResponseToResponses(
					makeBaseResponse({
						stop_reason: "refusal",
						stop_details: { ...CYBER, explanation: "Not with this." },
					}),
					"resp_t",
					"m",
				);
				expect(result.output.at(-1)).toMatchObject({
					content: [{ type: "refusal", refusal: "Not with this." }],
				});
			});

			test("withholds a custom tool call it cut off, still completed", () => {
				const tools = new ToolTranslation();
				tools.add([{ type: "custom", name: "apply_patch" }]);
				const name = tools.name({ type: "custom", name: "apply_patch" });
				const result = translateAnthropicResponseToResponses(
					makeBaseResponse({
						content: [
							{
								type: "tool_use",
								id: "toolu_c",
								name,
								input: {},
							},
						],
						stop_reason: "refusal",
						stop_details: CYBER,
					}),
					"resp_t",
					"m",
					tools,
				);
				expect(result.status).toBe("completed");
				expect(result).not.toHaveProperty("error");
				expect(result.output).toEqual([
					expect.objectContaining({
						id: "resp_t_msg_0",
						content: [expect.objectContaining({ type: "refusal" })],
					}),
				]);
			});
		});
	});

	test("multiple text blocks → one OutputMessageItem per block", () => {
		const resp = makeBaseResponse({
			content: [
				{ type: "text", text: "Hello " },
				{ type: "text", text: "world" },
			],
		});
		const result = translateAnthropicResponseToResponses(
			resp,
			"resp_007",
			"claude-3-5-sonnet-20241022",
		);

		expect(result.output).toHaveLength(2);
		const item0 = result.output[0];
		const item1 = result.output[1];
		expect(item0.type).toBe("message");
		expect(item1.type).toBe("message");
		if (item0.type === "message") {
			expect(item0.id).toBe("resp_007_msg_0");
			expect(
				item0.content[0].type === "output_text" && item0.content[0].text,
			).toBe("Hello ");
		}
		if (item1.type === "message") {
			expect(item1.id).toBe("resp_007_msg_1");
			expect(
				item1.content[0].type === "output_text" && item1.content[0].text,
			).toBe("world");
		}
	});

	test("thinking becomes a raw reasoning item, in block order, as the stream mints it", () => {
		const result = translateAnthropicResponseToResponses(
			makeBaseResponse({
				content: [
					{ type: "redacted_thinking", data: "opaque" },
					{ type: "thinking", thinking: "", signature: "sig" },
					{ type: "thinking", thinking: "Let me think.", signature: "sig" },
					{ type: "text", text: "Reading." },
					{ type: "thinking", thinking: "Then again.", signature: "sig" },
					{ type: "tool_use", id: "toolu_1", name: "read", input: {} },
				],
				stop_reason: "tool_use",
			}),
			"resp_rs",
			"model",
		);

		expect(result.output).toEqual([
			{
				type: "reasoning",
				id: "resp_rs_rs_0",
				summary: [],
				content: [{ type: "reasoning_text", text: "Let me think." }],
			},
			{
				type: "message",
				id: "resp_rs_msg_1",
				role: "assistant",
				content: [{ type: "output_text", text: "Reading." }],
				status: "completed",
			},
			{
				type: "reasoning",
				id: "resp_rs_rs_2",
				summary: [],
				content: [{ type: "reasoning_text", text: "Then again." }],
			},
			{
				type: "function_call",
				id: "resp_rs_fc_3",
				call_id: "toolu_1",
				name: "read",
				arguments: "{}",
				status: "completed",
			},
		]);
	});
});
