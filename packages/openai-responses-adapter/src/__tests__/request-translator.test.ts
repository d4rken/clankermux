import { describe, expect, test } from "bun:test";
import { translateRequestToAnthropic } from "../request-translator";
import type {
	AnthropicToolResultContent,
	AnthropicToolUseContent,
	ResponseItem,
	ResponsesRequest,
} from "../types";

/**
 * What {@link translateRequestToAnthropic} accepts: a request whose `input` is
 * already the item array rather than the bare-string alternative the wire type
 * also allows. Every fixture here is one of those.
 */
type TranslatableRequest = ResponsesRequest & { input: ResponseItem[] };

describe("translateRequestToAnthropic", () => {
	test.each([
		{ role: "user" },
		{ role: "user", content: null },
		{ type: "message", role: "user", content: 42 },
		{ role: "tool", content: "Unsupported role" },
		{ type: "message", role: "tool", content: "Unsupported role" },
		null,
		42,
	])("rejects malformed message input %j", (invalid) => {
		expect(() =>
			translateRequestToAnthropic({
				model: "swe-1-6-slow",
				input: [
					invalid,
					{ role: "user", content: "Valid prompt" },
				] as unknown as ResponseItem[],
			}),
		).toThrow();
	});

	test("preserves Pi easy messages with omitted type and string system content", () => {
		const result = translateRequestToAnthropic({
			model: "swe-1-6-slow",
			input: [
				{ role: "system", content: "Use the supplied tools." },
				{
					role: "user",
					content: [{ type: "input_text", text: "Read total.cjs" }],
				},
				{ role: "assistant", content: "I will read it." },
				{
					type: "function_call",
					call_id: "call_read",
					name: "read",
					arguments: '{"path":"total.cjs"}',
				},
				{
					type: "function_call_output",
					call_id: "call_read",
					output: "source",
				},
			],
		});
		expect(result.system).toBe("Use the supplied tools.");
		expect(result.messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "Read total.cjs" }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I will read it." },
					{
						type: "tool_use",
						id: "call_read",
						name: "read",
						input: { path: "total.cjs" },
					},
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "call_read", content: "source" },
				],
			},
		]);
	});

	test("merges system and developer messages with top-level instructions", () => {
		const result = translateRequestToAnthropic({
			model: "swe-1-6-slow",
			instructions: "Final instruction",
			input: [
				{
					type: "message",
					role: "system",
					content: [{ type: "input_text", text: "System" }],
				},
				{ role: "developer", content: "Developer" },
				{ type: "message", role: "user", content: "Hello" },
			],
		});
		expect(result.system).toBe("System\n\nDeveloper\n\nFinal instruction");
		expect(result.messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "Hello" }] },
		]);
	});

	test("simple user message → single messages entry", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Hello" }],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0].role).toBe("user");
		expect(result.messages[0].content).toEqual([
			{ type: "text", text: "Hello" },
		]);
	});

	test("user + assistant exchange → two messages", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Hi" }],
				},
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Hello!" }],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages).toHaveLength(2);
		expect(result.messages[0].role).toBe("user");
		expect(result.messages[1].role).toBe("assistant");
		expect(result.messages[1].content).toEqual([
			{ type: "text", text: "Hello!" },
		]);
	});

	test("function_call item appended to assistant message", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Using tool..." }],
				},
				{
					type: "function_call",
					call_id: "call_123",
					name: "my_tool",
					arguments: '{"key":"value"}',
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0].role).toBe("assistant");
		expect(result.messages[0].content).toHaveLength(2);
		expect(result.messages[0].content[1]).toEqual({
			type: "tool_use",
			id: "call_123",
			name: "my_tool",
			input: { key: "value" },
		});
	});

	test("function_call_output → new user message with tool_result", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "function_call_output",
					call_id: "call_abc",
					output: "result data",
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0].role).toBe("user");
		expect(result.messages[0].content).toEqual([
			{ type: "tool_result", tool_use_id: "call_abc", content: "result data" },
		]);
	});

	test("array-shaped function_call_output → translated tool_result blocks", () => {
		// Codex CLI returns an image-bearing tool result as an array of Responses
		// content items, not the JSON string the type used to claim. Passing those
		// through verbatim left `input_image` blocks inside an Anthropic
		// tool_result, where nothing downstream recognises them as attachments.
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "function_call_output",
					call_id: "call_img",
					output: [
						{ type: "input_text", text: "Script completed" },
						{
							type: "input_image",
							image_url: "data:image/png;base64,QUJD",
						},
					],
				} as unknown as ResponseItem,
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "call_img",
				content: [
					{ type: "text", text: "Script completed" },
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data: "QUJD" },
					},
				],
			},
		]);
	});

	test("array-shaped output with a bare image URL keeps the url source", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "function_call_output",
					call_id: "call_url",
					output: [
						{ type: "input_image", image_url: "https://example.com/a.png" },
					],
				} as unknown as ResponseItem,
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "call_url",
				content: [
					{
						type: "image",
						source: { type: "url", url: "https://example.com/a.png" },
					},
				],
			},
		]);
	});

	test("an unrecognised nested block is preserved, not erased", () => {
		// Returning empty text for an unknown item would make the routing estimate
		// too SMALL: native passthrough still forwards the ORIGINAL body upstream,
		// so the content is really there and really costs context. Under-measuring
		// admits the request to an account it does not fit — the mirror image of
		// the over-measuring bug this branch exists to fix.
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "function_call_output",
					call_id: "call_file",
					output: [
						{ type: "input_file", file_data: "PAYLOAD", filename: "a.pdf" },
					],
				} as unknown as ResponseItem,
			],
		};
		const result = translateRequestToAnthropic(req);
		const block = (
			result.messages[0].content[0] as { content: { text: string }[] }
		).content[0];
		expect(block.text).toContain("PAYLOAD");
		expect(block.text).toContain("input_file");
	});

	test("empty array output stays an empty array", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "function_call_output",
					call_id: "call_empty",
					output: [],
				} as unknown as ResponseItem,
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content).toEqual([
			{ type: "tool_result", tool_use_id: "call_empty", content: [] },
		]);
	});

	test("mixed conversation: user, assistant+function_call, function_call_output, user", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Do the thing" }],
				},
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Calling tool..." }],
				},
				{
					type: "function_call",
					call_id: "call_1",
					name: "do_thing",
					arguments: "{}",
				},
				{
					type: "function_call_output",
					call_id: "call_1",
					output: "done",
				},
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Thanks" }],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		// Expected: [user, assistant(text+tool_use), user(tool_result+text)]
		expect(result.messages).toHaveLength(3);
		expect(result.messages[0].role).toBe("user");
		expect(result.messages[0].content).toHaveLength(1);
		expect(result.messages[1].role).toBe("assistant");
		expect(result.messages[1].content).toHaveLength(2);
		expect(result.messages[1].content[1]).toMatchObject({
			type: "tool_use",
			name: "do_thing",
		});
		expect(result.messages[2].role).toBe("user");
		expect(result.messages[2].content).toHaveLength(2);
		expect(result.messages[2].content[0]).toMatchObject({
			type: "tool_result",
			tool_use_id: "call_1",
		});
		expect(result.messages[2].content[1]).toEqual({
			type: "text",
			text: "Thanks",
		});
	});

	test("consecutive same-role messages get merged", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "First" }],
				},
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Second" }],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0].content).toHaveLength(2);
		expect(result.messages[0].content[0]).toEqual({
			type: "text",
			text: "First",
		});
		expect(result.messages[0].content[1]).toEqual({
			type: "text",
			text: "Second",
		});
	});

	test("instructions maps to system", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			instructions: "You are a helpful assistant.",
		};
		const result = translateRequestToAnthropic(req);
		expect(result.system).toBe("You are a helpful assistant.");
	});

	test("max_output_tokens=100 → max_tokens=100", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			max_output_tokens: 100,
		};
		const result = translateRequestToAnthropic(req);
		expect(result.max_tokens).toBe(100);
	});

	test("no max_output_tokens → max_tokens=4096", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.max_tokens).toBe(4096);
	});

	test('tool_choice "auto" → {type:"auto"}, "required" → {type:"any"}', () => {
		const fnTool = {
			type: "function" as const,
			name: "my_fn",
			description: "A function",
			parameters: {},
		};

		const req1: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tools: [fnTool],
			tool_choice: "auto",
		};
		expect(translateRequestToAnthropic(req1).tool_choice).toEqual({
			type: "auto",
		});

		const req2: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tools: [fnTool],
			tool_choice: "required",
		};
		expect(translateRequestToAnthropic(req2).tool_choice).toEqual({
			type: "any",
		});

		const req3: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tools: [fnTool],
			tool_choice: "none",
		};
		expect(translateRequestToAnthropic(req3).tool_choice).toEqual({
			type: "none",
		});

		const req4: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tools: [fnTool],
			tool_choice: { type: "function", name: "my_fn" },
		};
		expect(translateRequestToAnthropic(req4).tool_choice).toEqual({
			type: "tool",
			name: "my_fn",
		});

		const req5: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
		};
		expect(translateRequestToAnthropic(req5).tool_choice).toBeUndefined();

		// tool_choice without any function tools (only built-in) → suppressed to avoid Anthropic 400
		const req6: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tool_choice: "auto",
		};
		expect(translateRequestToAnthropic(req6).tool_choice).toBeUndefined();
	});

	test("tool schema: parameters field becomes input_schema", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tools: [
				{
					type: "function",
					name: "my_tool",
					description: "Does something",
					parameters: { type: "object", properties: { x: { type: "string" } } },
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.tools).toHaveLength(1);
		expect(result.tools?.[0]).toEqual({
			name: "my_tool",
			description: "Does something",
			input_schema: { type: "object", properties: { x: { type: "string" } } },
		});
	});

	test("tool with no parameters → input_schema is empty object", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			tools: [
				{
					type: "function",
					name: "simple_tool",
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.tools?.[0].input_schema).toEqual({});
	});

	test("a replayed refusal is dropped, and a refusal-only message with it", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{ type: "message", role: "user", content: "scan that host" },
				{
					type: "message",
					role: "assistant",
					content: [{ type: "refusal", refusal: "I cannot do that" }],
				},
				{ type: "message", role: "user", content: "then explain ports" },
				{
					type: "message",
					role: "assistant",
					content: [
						{ type: "output_text", text: "Ports are" },
						{ type: "refusal", refusal: "I cannot do that" },
					],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "scan that host" },
					{ type: "text", text: "then explain ports" },
				],
			},
			{ role: "assistant", content: [{ type: "text", text: "Ports are" }] },
		]);
		expect(JSON.stringify(result)).not.toContain("I cannot do that");
	});

	test("input_image URL maps to anthropic image url source", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_image",
							image_url: "https://example.com/image.png",
						},
					],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content[0]).toEqual({
			type: "image",
			source: { type: "url", url: "https://example.com/image.png" },
		});
	});

	test("input_image data URL maps to anthropic base64 source", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_image",
							image_url: "data:image/png;base64,abc123",
						},
					],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content[0]).toEqual({
			type: "image",
			source: {
				type: "base64",
				media_type: "image/png",
				data: "abc123",
			},
		});
	});

	test("input_image with only file_id maps to placeholder text", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_image",
							file_id: "file_123",
						},
					],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content[0]).toEqual({
			type: "text",
			text: "[image file_id: file_123]",
		});
	});

	test("mixed text + input_image preserves content order", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_text", text: "Before" },
						{ type: "input_image", image_url: "https://example.com/a.png" },
						{ type: "input_text", text: "After" },
					],
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content).toEqual([
			{ type: "text", text: "Before" },
			{
				type: "image",
				source: { type: "url", url: "https://example.com/a.png" },
			},
			{ type: "text", text: "After" },
		]);
	});

	test("function_call with invalid JSON arguments falls back to {}", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "function_call",
					call_id: "call_bad",
					name: "broken_tool",
					arguments: "not valid json",
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		const toolUse = result.messages[0].content[0] as {
			type: string;
			input: unknown;
		};
		expect(toolUse.input).toEqual({});
	});

	test("custom_tool_call preserves its raw input", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "custom_tool_call",
					call_id: "call_custom",
					name: "custom_fn",
					input: '{"a":1}',
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content[0]).toEqual({
			type: "tool_use",
			id: "call_custom",
			name: expect.stringMatching(/^cmux_tool_/),
			input: { input: '{"a":1}' },
		});
	});

	test("custom_tool_call_output → user message with tool_result", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [
				{
					type: "custom_tool_call_output",
					call_id: "call_custom",
					output: "custom result",
				},
			],
		};
		const result = translateRequestToAnthropic(req);
		expect(result.messages[0].content[0]).toEqual({
			type: "tool_result",
			tool_use_id: "call_custom",
			content: "custom result",
		});
	});

	test("model passthrough for non-gpt-5 names", () => {
		const req: TranslatableRequest = {
			model: "claude-opus-4-5",
			input: [],
		};
		expect(translateRequestToAnthropic(req).model).toBe("claude-opus-4-5");
	});

	test("gpt-* model names pass through unchanged (no Claude-family remap)", () => {
		// Previously these were reverse-mapped by tier (-pro→opus, -mini/-nano→
		// haiku, else→sonnet). That discarded the exact model the user asked for,
		// so it now forwards verbatim and the account's provider resolves it.
		for (const model of [
			"gpt-5.5-pro",
			"gpt-5.4-pro",
			"gpt-5.4-mini",
			"gpt-5.4-nano",
			"gpt-5.5",
			"gpt-5.4",
			"gpt-5.3-codex",
			"gpt-5",
			"gpt-4",
			"gpt-4o",
		]) {
			expect(translateRequestToAnthropic({ model, input: [] }).model).toBe(
				model,
			);
		}
	});

	test("model name casing is preserved (not lowercased) on the wire", () => {
		expect(
			translateRequestToAnthropic({ model: "GPT-5.5-PRO", input: [] }).model,
		).toBe("GPT-5.5-PRO");
	});

	test("non-gpt model names pass through unchanged", () => {
		expect(translateRequestToAnthropic({ model: "o3", input: [] }).model).toBe(
			"o3",
		);
	});

	test("stream passthrough", () => {
		const req: TranslatableRequest = {
			model: "claude-3-5-sonnet-20241022",
			input: [],
			stream: true,
		};
		expect(translateRequestToAnthropic(req).stream).toBe(true);
	});
});

describe("translateRequestToAnthropic — model passthrough", () => {
	const reqWithModel = (model: string): TranslatableRequest => ({
		model,
		input: [
			{
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "Hi" }],
			},
		],
	});

	// The adapter must forward the client's model name VERBATIM — no reverse-map
	// to a Claude family. The selected account's provider resolves it downstream
	// (the Codex provider passes unknown gpt-* names through to its backend).
	test.each([
		"gpt-5.5",
		"gpt-5-pro", // previously aliased to opus/claude-opus → now verbatim
		"gpt-5.4-mini", // previously aliased to haiku → now verbatim
		"gpt-5.3-codex",
		"gpt-4o", // non-gpt-5 also verbatim
		"o3",
		"claude-sonnet-4-6", // Claude Code names unaffected
		"some-unknown-model",
	])("forwards model %p unchanged", (model) => {
		expect(translateRequestToAnthropic(reqWithModel(model)).model).toBe(model);
	});

	test("does NOT rewrite gpt-5.5 to a Claude family (regression guard)", () => {
		const result = translateRequestToAnthropic(reqWithModel("gpt-5.5"));
		expect(result.model).toBe("gpt-5.5");
		expect(result.model).not.toContain("claude");
		expect(result.model).not.toContain("sonnet");
	});
});

describe("Responses easy input messages used by Pi and Oh My Pi", () => {
	test("preserves omitted-type messages, string content, instruction roles and tool history", () => {
		const result = translateRequestToAnthropic({
			model: "gpt-6-astra",
			instructions: "request instructions",
			input: [
				{ role: "system", content: "system instructions" },
				{
					role: "developer",
					content: [{ type: "input_text", text: "developer instructions" }],
				},
				{
					role: "user",
					content: [{ type: "input_text", text: "Read fixture.txt" }],
				},
				{ type: "message", role: "assistant", content: "Reading now" },
				{
					type: "function_call",
					call_id: "call_read",
					name: "read",
					arguments: '{"path":"fixture.txt"}',
				},
				{ type: "function_call_output", call_id: "call_read", output: "nonce" },
				{ role: "user", content: "Recall the nonce" },
			],
		});
		expect(result.system).toBe(
			"system instructions\n\ndeveloper instructions\n\nrequest instructions",
		);
		expect(result.messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "Read fixture.txt" }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading now" },
					{
						type: "tool_use",
						id: "call_read",
						name: "read",
						input: { path: "fixture.txt" },
					},
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "call_read", content: "nonce" },
					{ type: "text", text: "Recall the nonce" },
				],
			},
		]);
	});
	test.each([
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	])("carries reasoning effort %s to Anthropic as an adaptive output_config", (effort) => {
		const result = translateRequestToAnthropic({
			model: "claude-fable-5-1",
			input: [{ role: "user", content: "Think about it" }],
			reasoning: { effort },
		} as TranslatableRequest);
		expect(result.thinking).toEqual({ type: "adaptive" });
		expect(result.output_config).toEqual({ effort });
	});

	test.each([
		["no reasoning at all", {}],
		["a summary but no effort", { reasoning: { summary: "auto" } }],
		// The wire vocabulary is not the narrow type: an unrecognised effort is
		// dropped rather than forwarded to the upstream verbatim.
		["an effort outside the vocabulary", { reasoning: { effort: "ultra" } }],
	])("sends no thinking controls for %s", (_label, extra) => {
		const result = translateRequestToAnthropic({
			model: "claude-fable-5-1",
			input: [{ role: "user", content: "Think about it" }],
			...extra,
		} as TranslatableRequest);
		expect(result).not.toHaveProperty("thinking");
		expect(result).not.toHaveProperty("output_config");
	});

	test("does not reinterpret explicitly typed non-message items", () => {
		const result = translateRequestToAnthropic({
			model: "gpt-6-astra",
			input: [
				{ type: "reasoning", role: "user", content: "not a message" },
				{ role: "user", content: "real message" },
			],
		} as never);
		expect(result.messages).toEqual([
			{ role: "user", content: [{ type: "text", text: "real message" }] },
		]);
	});

	test("translates pi 1.8's replayed tool calls carrying status the same as calls without it", () => {
		// pi 1.8 replays assistant tool calls with status "completed" (pi #12367).
		const withStatus = (status: boolean): TranslatableRequest => ({
			model: "gpt-6-astra",
			tools: [
				{ type: "function", name: "read", parameters: { type: "object" } },
				{ type: "custom", name: "apply_patch", description: "Patch files" },
			],
			input: [
				{ role: "user", content: "Read and patch fixture.txt" },
				{
					type: "function_call",
					call_id: "call_read",
					name: "read",
					arguments: '{"path":"fixture.txt"}',
					...(status ? { status: "completed" as const } : {}),
				},
				{ type: "function_call_output", call_id: "call_read", output: "nonce" },
				{
					type: "custom_tool_call",
					call_id: "call_patch",
					name: "apply_patch",
					input: "*** Begin Patch\n*** End Patch",
					...(status ? { status: "completed" as const } : {}),
				},
				{
					type: "custom_tool_call_output",
					call_id: "call_patch",
					output: "patched",
				},
			],
		});
		const result = translateRequestToAnthropic(withStatus(true));
		expect(result.messages).toEqual(
			translateRequestToAnthropic(withStatus(false)).messages,
		);
		const blocks = result.messages.flatMap((m) => m.content);
		const toolUses = blocks.filter(
			(b): b is AnthropicToolUseContent => b.type === "tool_use",
		);
		expect(toolUses.map((b) => b.id)).toEqual(["call_read", "call_patch"]);
		for (const block of toolUses) expect(block).not.toHaveProperty("status");
		expect(
			blocks
				.filter(
					(b): b is AnthropicToolResultContent => b.type === "tool_result",
				)
				.map((b) => b.tool_use_id),
		).toEqual(["call_read", "call_patch"]);
	});
});
