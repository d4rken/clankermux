// OpenAI API Requests/Response Types

export interface OpenAIToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
}

export interface OpenAIContentPart {
	type: string;
	text?: string;
	image_url?: { url: string };
	cache_control?: { type: string };
}

export interface OpenAIMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null | OpenAIContentPart[];
	tool_calls?: OpenAIToolCall[];
	tool_call_id?: string;
	reasoning_content?: string;
}

export interface OpenAITool {
	type: "function";
	function: {
		name: string;
		description?: string;
		parameters?: Record<string, unknown>;
	};
}

export type OpenAIToolChoice =
	| "auto"
	| "none"
	| "required"
	| { type: "function"; function: { name: string } };

export interface OpenAIRequest {
	model: string;
	messages: OpenAIMessage[];
	max_tokens?: number;
	temperature?: number;
	top_p?: number;
	stop?: string | string[];
	stream?: boolean;
	stream_options?: { include_usage: boolean };
	tools?: OpenAITool[];
	tool_choice?: OpenAIToolChoice;
	reasoning?: { effort?: string };
}

export interface AnthropicTextContent {
	type: "text";
	text: string;
	cache_control?: { type: string };
}

export interface AnthropicThinkingContent {
	type: "thinking";
	thinking: string;
}

export interface AnthropicImageContent {
	type: "image";
	source: {
		type: "base64" | "url";
		media_type?: string;
		data?: string;
		url?: string;
	};
}

export interface AnthropicToolUse {
	type: "tool_use";
	id: string;
	name: string;
	input?: Record<string, unknown>;
}

export interface AnthropicToolResult {
	type: "tool_result";
	tool_use_id: string;
	content?: string | AnthropicContent[];
}

/**
 * Union of all Anthropic content block types that can appear in tool results
 * or message content arrays.
 */
export type AnthropicContent =
	| AnthropicTextContent
	| AnthropicImageContent
	| AnthropicThinkingContent
	| AnthropicToolUse
	| AnthropicToolResult;

export type AnthropicContentBlock =
	| AnthropicTextContent
	| AnthropicThinkingContent
	| AnthropicToolUse
	| AnthropicToolResult;

/** No chat-completions shape carries it; converters emit a marker instead. */
export interface AnthropicDocumentContent {
	type: "document";
	source?: { type?: string; media_type?: string; data?: string; url?: string };
}

export interface AnthropicMessage {
	role: "user" | "assistant";
	content:
		| string
		| Array<
				AnthropicContentBlock | AnthropicImageContent | AnthropicDocumentContent
		  >;
}

export interface AnthropicTool {
	/** Absent, null or "custom" for a client tool; see isAnthropicServerTool. */
	type?: string | null;
	name: string;
	description?: string;
	input_schema?: Record<string, unknown>;
}

export type AnthropicToolChoice =
	| { type: "auto" }
	| { type: "any" }
	| { type: "none" }
	| { type: "tool"; name: string };

export interface AnthropicRequest {
	model: string;
	max_tokens: number;
	messages: AnthropicMessage[];
	system?:
		| string
		| Array<{
				type: string;
				text?: string;
				cache_control?: { type: string };
		  }>;
	temperature?: number;
	top_p?: number;
	stop_sequences?: string[];
	stream?: boolean;
	tools?: AnthropicTool[];
	tool_choice?: AnthropicToolChoice;
	reasoning?: { effort?: string };
}

export interface OpenAIUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: Record<string, unknown>;
}

export interface TransformStreamContext {
	/**
	 * Whether upstream reported each cache counter. The counts themselves
	 * default to 0, so without these a class nobody mentioned is indistinguishable
	 * from one reported as zero, and the persisted row publishes the second.
	 */
	sawCacheRead?: boolean;
	sawCacheCreation?: boolean;
	/**
	 * Whether upstream sent a `usage` block at all. The Anthropic shape requires
	 * the input and output counts, so this translator emits them either way;
	 * without this nothing downstream could tell a placeholder from a report.
	 */
	sawUsage?: boolean;
	/** From `x-clankermux-request-id`, for reporting the line above. */
	requestId?: string | null;
	/**
	 * The last nonempty `choices[0].finish_reason` upstream sent. CodeBuddy
	 * sends `""` on every chunk to mean "still generating" (reported upstream
	 * in better-ccflare b9d68ce9, v3.6.0).
	 */
	finishReason?: string;
	buffer: string;
	hasStarted: boolean;
	extractedModel: string;
	hasSentStart: boolean;
	/**
	 * The text or thinking block currently open, if any. At most one is: a
	 * block of the other kind, or a tool call, closes it.
	 */
	openContentBlock?: { index: number; kind: "text" | "thinking" };
	/** Whether any text or thinking block was opened during the stream. */
	openedContentBlock: boolean;
	promptTokens: number;
	completionTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	toolCallAccumulators: Record<number, string>;
	/**
	 * Monotonic counter for Anthropic content_block indices.
	 * Each new content block (text, thinking, tool_use) gets the next value.
	 * OpenAI tool_calls[].index is used only to identify the accumulator slot,
	 * NOT as the Anthropic block index.
	 */
	nextBlockIndex: number;
	/** Maps OpenAI tool_call delta index → Anthropic content_block index. */
	toolCallBlockIndices: Record<number, number>;
	/** Tool calls whose accumulated arguments passed maxToolCallLength. */
	overflowedToolCalls: Set<number>;
	maxToolCallLength: number;
	maxToolCallIndex: number;
}

export interface OpenAIStreamDelta {
	content?: string;
	reasoning_content?: string;
	/** OpenRouter-shaped gateways' name for reasoning_content; see readReasoningText. */
	reasoning?: unknown;
	tool_calls?: Array<{
		index: number;
		id?: string;
		type?: "function";
		function?: {
			name?: string;
			arguments?: string;
		};
	}>;
}

export interface OpenAIResponse {
	id?: string;
	object?: string;
	model?: string;
	choices?: Array<{
		message?: {
			content?: string | null;
			role?: string;
			tool_calls?: OpenAIToolCall[];
			reasoning_content?: string;
			/** OpenRouter-shaped gateways' name for reasoning_content; see readReasoningText. */
			reasoning?: unknown;
		};
		delta?: OpenAIStreamDelta;
		finish_reason?: string;
	}>;
	usage?: OpenAIUsage;
	error?: {
		message?: string;
		type?: string;
		code?: string;
	};
}

export interface AnthropicResponse {
	type: "message" | "error";
	id?: string;
	role?: string;
	content?: AnthropicContentBlock[];
	model?: string;
	stop_reason?: string;
	stop_sequence?: string;
	usage?: {
		input_tokens: number;
		output_tokens: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
	};
	error?: {
		type: string;
		message: string;
	};
}
