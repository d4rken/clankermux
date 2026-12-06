import type { AliasReasoningEffort } from "@clankermux/types";

// ============================================================
// REQUEST TYPES (what codex sends to /v1/responses)
// ============================================================

export interface ResponsesRequest {
	model: string;
	input: string | ResponseItem[];
	instructions?: string;
	tools?: ResponsesTool[];
	tool_choice?: string | ResponsesToolChoice;
	parallel_tool_calls?: boolean;
	stream?: boolean;
	reasoning?: ResponsesReasoning;
	previous_response_id?: string | null;
	max_output_tokens?: number;
	store?: boolean;
	prompt_cache_key?: string;
}

// ResponseItem union — all item types codex can send
export type ResponseItem =
	| AdditionalToolsItem
	| ResponseMessageItem
	| FunctionCallItem
	| FunctionCallOutputItem
	| CustomToolCallItem
	| CustomToolCallOutputItem;

export interface AdditionalToolsItem {
	type: "additional_tools";
	role: "developer";
	id?: string;
	tools: ResponsesTool[];
}

export interface ResponseMessageItem {
	type?: "message";
	role: "user" | "assistant" | "system" | "developer";
	id?: string;
	content: string | ResponseContent[];
}

export type ResponseContent =
	| InputTextContent
	| OutputTextContent
	| RefusalContent
	| InputImageContent;

export interface InputTextContent {
	type: "input_text";
	text: string;
}

export interface OutputTextContent {
	type: "output_text";
	text: string;
}

export interface RefusalContent {
	type: "refusal";
	refusal: string;
}

export interface InputImageContent {
	type: "input_image";
	image_url?: string;
	file_id?: string;
}

export interface FunctionCallItem {
	type: "function_call";
	id?: string;
	call_id: string;
	name: string;
	namespace?: string;
	arguments: string; // JSON string
	status?: "in_progress" | "completed" | "incomplete";
}

/**
 * A tool result. `output` is usually a JSON string, but Codex CLI sends an
 * ARRAY of content items whenever the result carries an attachment — a
 * screenshot comes back as `[{input_text}, {input_image}]`. Declaring this
 * `string` is what let those items reach the Anthropic body untranslated.
 */
export interface FunctionCallOutputItem {
	type: "function_call_output";
	call_id: string;
	output: string | ResponseContent[];
}

export interface CustomToolCallItem {
	type: "custom_tool_call";
	id?: string;
	call_id: string;
	name: string;
	namespace?: string;
	input: string;
	status?: "in_progress" | "completed" | "incomplete";
}

export interface CustomToolCallOutputItem {
	type: "custom_tool_call_output";
	call_id: string;
	output: string | ResponseContent[];
}

// Tool definition
export type ResponsesTool =
	| ResponsesFunctionTool
	| ResponsesCustomTool
	| ResponsesNamespaceTool
	| ResponsesBuiltinTool;

export interface ResponsesCustomTool {
	type: "custom";
	name: string;
	description?: string;
	format?:
		| { type: "text" }
		| { type: "grammar"; syntax: "lark" | "regex"; definition: string };
}
export interface ResponsesNamespaceTool {
	type: "namespace";
	name: string;
	description?: string;
	tools: ResponsesTool[];
}

export interface ResponsesFunctionTool {
	type: "function";
	name: string;
	description?: string;
	parameters?: Record<string, unknown>; // JSON Schema
	strict?: boolean;
}

export interface ResponsesBuiltinTool {
	type: "web_search_preview" | "code_interpreter" | "file_search";
	[key: string]: unknown;
}

export interface ResponsesToolChoice {
	type: "function" | "custom";
	name: string;
	namespace?: string;
}

export interface ResponsesReasoning {
	/**
	 * Not narrowed to a union: the wire vocabulary is whatever the client sends,
	 * and this proxy publishes `minimal`/`xhigh`/`max` as well. Consumers check
	 * the value against {@link ALIAS_REASONING_EFFORTS} at their own boundary.
	 */
	effort?: string;
	summary?: string;
}

// ============================================================
// RESPONSE TYPES (what we send back to codex, non-streaming)
// ============================================================

export interface ResponsesResponse {
	id: string;
	object: "response";
	created_at: number;
	model: string;
	status: "completed" | "incomplete" | "failed" | "cancelled";
	incomplete_details?: ResponsesIncompleteDetails;
	metadata?: Record<string, string>;
	output: OutputItem[];
	usage?: ResponsesUsage;
	error?: ResponsesError;
}

export interface ResponsesIncompleteDetails {
	reason: "max_output_tokens";
}

export type OutputItem =
	| OutputMessageItem
	| OutputFunctionCallItem
	| OutputCustomToolCallItem
	| OutputWebSearchCallItem
	| OutputReasoningItem;

export interface OutputMessageItem {
	type: "message";
	id: string;
	role: "assistant";
	content: OutputContent[];
	status: "completed";
}

export type OutputContent = OutputTextOutputContent | OutputRefusalContent;

export interface OutputTextOutputContent {
	type: "output_text";
	text: string;
	annotations?: Array<Record<string, unknown>>;
}

export interface OutputRefusalContent {
	type: "refusal";
	refusal: string;
}

export interface OutputFunctionCallItem {
	type: "function_call";
	id: string;
	call_id: string;
	name: string;
	namespace?: string;
	arguments: string; // JSON string
	status: "completed";
}

export interface OutputCustomToolCallItem {
	type: "custom_tool_call";
	id: string;
	call_id: string;
	name: string;
	namespace?: string;
	input: string;
	status: "completed";
}

export interface OutputWebSearchCallItem {
	type: "web_search_call";
	id: string;
	status: "completed" | "failed";
	action: {
		type: "search";
		query?: string;
		sources?: Array<{ type: "url"; url: string; title?: string }>;
	};
}

/** Raw reasoning text; no summary and no `encrypted_content`. */
export interface OutputReasoningItem {
	type: "reasoning";
	id: string;
	summary: [];
	content: Array<{ type: "reasoning_text"; text: string }>;
}

export interface ResponsesUsage {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	input_tokens_details?: {
		cached_tokens?: number;
		cache_write_tokens?: number;
	};
}

export interface ResponsesError {
	code: string;
	message: string;
}

// ============================================================
// ANTHROPIC MESSAGE TYPES (what we translate TO)
// ============================================================

export interface AnthropicRequest {
	model: string;
	messages: AnthropicMessage[];
	system?: string;
	tools?: AnthropicTool[];
	tool_choice?: AnthropicToolChoice;
	max_tokens: number;
	stream?: boolean;
	/**
	 * Adaptive thinking only. A `budget_tokens` form exists for older models and
	 * is deliberately not produced here: `max_tokens` above defaults to 4096 when
	 * the client sets no ceiling, and a budget has to fit under it.
	 */
	thinking?: { type: "adaptive" };
	output_config?: { effort: AliasReasoningEffort };
}

export interface AnthropicMessage {
	role: "user" | "assistant";
	content: AnthropicContent[];
}

export type AnthropicContent =
	| AnthropicTextContent
	| AnthropicToolUseContent
	| AnthropicToolResultContent
	| AnthropicImageContent;

export interface AnthropicTextContent {
	type: "text";
	text: string;
}

export interface AnthropicImageContent {
	type: "image";
	source:
		| { type: "url"; url: string }
		| { type: "base64"; media_type?: string; data: string };
}

export interface AnthropicToolUseContent {
	type: "tool_use";
	id: string;
	name: string;
	input: unknown; // parsed JSON object
}

export interface AnthropicToolResultContent {
	type: "tool_result";
	tool_use_id: string;
	/**
	 * Blocks, not just text: a tool result can carry an image (Codex CLI
	 * screenshots, Claude Code's own tool_result attachments). Anything nested
	 * here has to be a real Anthropic block so `measureContentBlock` can strip
	 * the base64 payload out of the token estimate.
	 */
	content: string | (AnthropicTextContent | AnthropicImageContent)[];
}

export interface AnthropicTool {
	name: string;
	description?: string;
	input_schema: Record<string, unknown>;
}

export type AnthropicToolChoice =
	| { type: "auto" }
	| { type: "any" }
	| { type: "none" }
	| { type: "tool"; name: string };

// ============================================================
// ANTHROPIC RESPONSE TYPES (non-streaming, what we receive)
// ============================================================

export interface AnthropicResponse {
	id: string;
	type: "message";
	role: "assistant";
	model: string;
	content: AnthropicResponseContent[];
	stop_reason: string | null;
	stop_sequence: string | null;
	/** Present on a refusal; see `modelRefusalOf`. */
	stop_details?: unknown;
	usage: AnthropicUsage;
}

export type AnthropicResponseContent =
	| AnthropicTextResponseContent
	| AnthropicToolUseResponseContent
	| AnthropicServerToolUseResponseContent
	| AnthropicWebSearchToolResultContent
	| AnthropicThinkingResponseContent
	| AnthropicRedactedThinkingResponseContent;

export interface AnthropicTextResponseContent {
	type: "text";
	text: string;
	citations?: unknown;
}

export interface AnthropicThinkingResponseContent {
	type: "thinking";
	thinking: string;
	signature?: string;
}

export interface AnthropicRedactedThinkingResponseContent {
	type: "redacted_thinking";
	data: string;
}

/** A server tool's invocation; the adapter maps `web_search` only. */
export interface AnthropicServerToolUseResponseContent {
	type: "server_tool_use";
	id: string;
	name: string;
	input: unknown;
}

export interface AnthropicWebSearchToolResultContent {
	type: "web_search_tool_result";
	tool_use_id: string;
	/** The results, or `{type: "web_search_tool_result_error", error_code}`. */
	content: unknown;
}

export interface AnthropicToolUseResponseContent {
	type: "tool_use";
	id: string;
	name: string;
	input: Record<string, unknown>;
}

export interface AnthropicUsage {
	input_tokens: number;
	output_tokens: number;
	cache_creation_input_tokens?: number | null;
	cache_read_input_tokens?: number | null;
}

// ============================================================
// HANDLER TYPE (for dependency injection in tests)
// ============================================================

export type HandleProxyFn = (
	req: Request,
	url: URL,
	ctx: unknown,
	apiKeyId?: string | null,
	apiKeyName?: string | null,
) => Promise<Response>;
