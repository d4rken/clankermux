import { markUpstreamReportedNoUsage } from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import type { TransformStreamContext } from "./types";
import { normalizeCacheInclusiveInput, readPromptTokensDetails } from "./usage";
import {
	mapOpenAIFinishReason,
	readReasoningText,
	repairTruncatedToolJson,
} from "./utils";

const log = new Logger("openai-formats");

/**
 * Sanitize headers by removing provider-specific headers
 */
export function sanitizeHeaders(headers: Headers): Headers {
	const sanitized = new Headers();

	for (const [key, value] of headers.entries()) {
		// Skip provider-specific headers
		if (
			!key.startsWith("x-ratelimit-") &&
			!key.startsWith("openai-") &&
			key !== "access-control-expose-headers"
		) {
			sanitized.set(key, value);
		}
	}

	// Add back important headers that should be preserved
	sanitized.set(
		"content-type",
		headers.get("content-type") || "application/json",
	);

	return sanitized;
}

/**
 * Emit a single content_block_delta event with the complete accumulated JSON.
 * Mirrors qwen-code's StreamingToolCallParser: buffer all chunks, emit at stream end.
 */
function emitToolCallJson(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
	accumulated: string,
) {
	const repair = repairTruncatedToolJson(accumulated);
	const finalJson = accumulated + repair;

	// Validate the result is parseable JSON
	try {
		JSON.parse(finalJson);
	} catch {
		log.warn(
			`Tool call JSON at index ${index} still invalid after repair: ${finalJson.slice(0, 200)}`,
		);
	}

	const contentBlockDelta = {
		type: "content_block_delta",
		index,
		delta: {
			type: "input_json_delta",
			partial_json: finalJson,
		},
	};
	controller.enqueue(encoder.encode(`event: content_block_delta\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(contentBlockDelta)}\n\n`),
	);
}

/**
 * A reply the output limit cut off says so, whatever block it was cut off in.
 */
function lengthStopReason(context: TransformStreamContext): string | undefined {
	return context.finishReason === "length"
		? mapOpenAIFinishReason(context.finishReason)
		: undefined;
}

function emitBlockStop(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	index: number,
) {
	const contentBlockStop = { type: "content_block_stop", index };
	controller.enqueue(encoder.encode(`event: content_block_stop\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(contentBlockStop)}\n\n`),
	);
}

function closeOpenContentBlock(
	context: TransformStreamContext,
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
) {
	if (!context.openContentBlock) return;
	emitBlockStop(controller, encoder, context.openContentBlock.index);
	context.openContentBlock = undefined;
}

/**
 * The index of an open block of `kind`, opening one at the next index when the
 * open block is of the other kind or there is none. Reasoning and text can
 * alternate any number of times, and text can follow a tool call, so a kind
 * that resumes gets a fresh block rather than its earlier, stopped one:
 *
 *   reasoning "a", content "b", reasoning "c"  →  0:thinking 1:text 2:thinking
 */
function contentBlockFor(
	kind: "text" | "thinking",
	context: TransformStreamContext,
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
): number {
	if (context.openContentBlock?.kind === kind) {
		return context.openContentBlock.index;
	}
	closeOpenContentBlock(context, controller, encoder);
	const index = context.nextBlockIndex++;
	const contentBlockStart = {
		type: "content_block_start",
		index,
		content_block:
			kind === "text"
				? { type: "text", text: "" }
				: { type: "thinking", thinking: "" },
	};
	controller.enqueue(encoder.encode(`event: content_block_start\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(contentBlockStart)}\n\n`),
	);
	context.openContentBlock = { index, kind };
	context.openedContentBlock = true;
	return index;
}

/**
 * Close every open block and end the message. Shared between the [DONE]
 * handler and the flush handler.
 *
 * Tool blocks stay open from their start until here because their arguments
 * are buffered; their JSON goes out now, after any text or thinking block
 * that opened later has been stopped.
 */
function finishStream(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	context: TransformStreamContext,
) {
	closeOpenContentBlock(context, controller, encoder);
	const toolBlocks = Object.entries(context.toolCallBlockIndices);
	for (const [openaiIdx, anthropicIdx] of toolBlocks) {
		const accumulated =
			context.toolCallAccumulators[Number.parseInt(openaiIdx, 10)] || "";
		emitToolCallJson(controller, encoder, anthropicIdx, accumulated);
	}
	for (const [, anthropicIdx] of toolBlocks) {
		emitBlockStop(controller, encoder, anthropicIdx);
	}
	emitStreamEnd(
		controller,
		encoder,
		toolBlocks.length > 0 ? "tool_use" : "end_turn",
		context,
	);
}

/**
 * Emit the message_delta and message_stop events.
 *
 * @param stopReason - The message_delta's stop_reason unless upstream stopped
 *   for length, which wins whatever block the reply was cut off in.
 */
function emitStreamEnd(
	controller: TransformStreamDefaultController,
	encoder: TextEncoder,
	stopReason: "tool_use" | "end_turn",
	context: TransformStreamContext,
) {
	const {
		promptTokens,
		completionTokens,
		cacheReadInputTokens,
		cacheCreationInputTokens,
		sawCacheRead,
		sawCacheCreation,
	} = context;
	const reportedStopReason = lengthStopReason(context) ?? stopReason;

	// Upstream said nothing about tokens, so the required counts below are this
	// translator's placeholders. Say so on the side rather than in the stream:
	// the client needs the fields, and the collector needs to know they are not
	// measurements.
	if (!context.sawUsage) markUpstreamReportedNoUsage(context.requestId ?? null);

	// `promptTokens` is the upstream total and the two cache counts are parts of
	// it, so the additive Anthropic shape needs them subtracted out.
	const input = normalizeCacheInclusiveInput(
		promptTokens,
		cacheReadInputTokens,
		cacheCreationInputTokens,
	);

	// Send message_delta with appropriate stop_reason
	const messageDelta = {
		type: "message_delta",
		delta: {
			stop_reason: reportedStopReason,
			stop_sequence: null,
		},
		// Each cache field is emitted only when upstream reported ITS counter.
		// They are optional in this shape, and a 0 nobody stated is published by
		// the row as a claim that none of that class was consumed. Counters that
		// do not fit their own total are dropped rather than cut down to fit: a
		// clamped figure is the proxy's arithmetic under the provider's name.
		usage: input.clamped
			? { input_tokens: promptTokens, output_tokens: completionTokens }
			: {
					input_tokens: input.inputTokens,
					output_tokens: completionTokens,
					...(sawCacheRead
						? { cache_read_input_tokens: input.cacheReadInputTokens }
						: {}),
					...(sawCacheCreation
						? { cache_creation_input_tokens: input.cacheCreationInputTokens }
						: {}),
				},
	};
	controller.enqueue(encoder.encode(`event: message_delta\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(messageDelta)}\n\n`),
	);

	// Send message_stop
	const messageStop = {
		type: "message_stop",
	};
	controller.enqueue(encoder.encode(`event: message_stop\n`));
	controller.enqueue(
		encoder.encode(`data: ${JSON.stringify(messageStop)}\n\n`),
	);
}

/**
 * Transform OpenAI Server-Sent Events (SSE) streaming response to Anthropic SSE format.
 *
 * Tool call handling mirrors qwen-code's StreamingToolCallParser:
 * ALL argument chunks are buffered (appended), no deltas are emitted during streaming.
 * The complete accumulated JSON is emitted as a single input_json_delta at [DONE] or flush.
 */
export function transformStreamingResponse(response: Response): Response {
	if (!response.body) {
		return response;
	}

	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	// Use pipeThrough to transform the stream while preserving clonability
	const transformedBody = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			start(this: { context: TransformStreamContext | null }, _controller) {
				// Initialize context object for streaming state
				this.context = {
					buffer: "",
					hasStarted: false,
					extractedModel:
						response.headers.get("x-clankermux-resolved-model") ?? "unknown",
					requestId: response.headers.get("x-clankermux-request-id"),
					hasSentStart: false,
					openedContentBlock: false,
					promptTokens: 0,
					completionTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					toolCallAccumulators: {},
					nextBlockIndex: 0,
					toolCallBlockIndices: {},
					maxToolCallLength: 1_000_000,
					maxToolCallIndex: 100,
				} as TransformStreamContext;
			},
			transform(
				this: { context: TransformStreamContext | null },
				chunk,
				controller,
			) {
				try {
					const context = this.context;
					// start() always sets the context, so it is null only once the
					// reply has ended: after [DONE] or a tool-call overflow.
					if (!context) return;
					// Decode the chunk and add to buffer
					context.buffer += decoder.decode(chunk, { stream: true });
					const lines = context.buffer.split("\n");
					// Keep incomplete line in buffer
					context.buffer = lines.pop() || "";

					for (const line of lines) {
						const trimmed = line.trim();
						if (!trimmed?.startsWith("data:")) continue;

						const dataStr = trimmed.slice(5).trim();

						// Handle [DONE] marker
						if (dataStr === "[DONE]") {
							// A finished reply with no content still ends. A body of only
							// [DONE] never started a message, so there is nothing to end.
							if (context.hasSentStart) {
								finishStream(controller, encoder, context);
							}

							// The message is over; anything after [DONE] is ignored.
							this.context = null;
							return;
						}

						// Parse OpenAI chunk
						try {
							const data = JSON.parse(dataStr);

							// Extract model from first chunk
							if (!context.hasStarted && data.model) {
								context.extractedModel = data.model;
								context.hasStarted = true;
							}

							const finishReason = data.choices?.[0]?.finish_reason;
							if (typeof finishReason === "string" && finishReason !== "")
								context.finishReason = finishReason;

							// Extract usage data if present (typically in last chunk before [DONE])
							if (data.usage) {
								context.sawUsage = true;
								if (data.usage.prompt_tokens) {
									context.promptTokens = data.usage.prompt_tokens;
								}
								if (data.usage.completion_tokens) {
									context.completionTokens = data.usage.completion_tokens;
								}
								// Parts of `prompt_tokens`, not additions to it; the
								// subtraction happens once, where the delta is emitted.
								if (data.usage.prompt_tokens_details) {
									const details = readPromptTokensDetails(
										data.usage.prompt_tokens_details as Record<string, unknown>,
									);
									if (details.cacheCreationInputTokens !== undefined) {
										context.cacheCreationInputTokens =
											details.cacheCreationInputTokens;
										context.sawCacheCreation = true;
									}
									if (details.cacheReadInputTokens !== undefined) {
										context.cacheReadInputTokens = details.cacheReadInputTokens;
										context.sawCacheRead = true;
									}
								}
							}

							// Send message_start on first chunk
							if (!context.hasSentStart) {
								context.hasSentStart = true;
								const messageStart = {
									type: "message_start",
									message: {
										id: `msg_${Date.now()}`,
										type: "message",
										role: "assistant",
										content: [],
										model: context.extractedModel,
										stop_reason: null,
										stop_sequence: null,
										usage: {
											input_tokens: 0,
											output_tokens: 0,
										},
									},
								};
								controller.enqueue(encoder.encode(`event: message_start\n`));
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(messageStart)}\n\n`),
								);

								// Send ping
								const ping = { type: "ping" };
								controller.enqueue(encoder.encode(`event: ping\n`));
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(ping)}\n\n`),
								);
							}

							const delta = data.choices?.[0]?.delta;

							// One delta can carry reasoning, text and the start of a tool
							// call together. Handle them in that order, the order the
							// blocks take in a non-streamed reply.
							const reasoning = readReasoningText(delta);
							if (reasoning) {
								const thinkingDelta = {
									type: "content_block_delta",
									index: contentBlockFor(
										"thinking",
										context,
										controller,
										encoder,
									),
									delta: { type: "thinking_delta", thinking: reasoning },
								};
								controller.enqueue(
									encoder.encode(`event: content_block_delta\n`),
								);
								controller.enqueue(
									encoder.encode(`data: ${JSON.stringify(thinkingDelta)}\n\n`),
								);
							}
							if (delta?.content) {
								const contentBlockDelta = {
									type: "content_block_delta",
									index: contentBlockFor("text", context, controller, encoder),
									delta: { type: "text_delta", text: delta.content },
								};
								controller.enqueue(
									encoder.encode(`event: content_block_delta\n`),
								);
								controller.enqueue(
									encoder.encode(
										`data: ${JSON.stringify(contentBlockDelta)}\n\n`,
									),
								);
							}

							// Handle tool call deltas — always buffer, never emit
							if (delta?.tool_calls) {
								for (const toolCall of delta.tool_calls) {
									const idx = toolCall.index;

									// Validate tool call index bounds
									if (
										typeof idx !== "number" ||
										idx < 0 ||
										idx >= context.maxToolCallIndex
									) {
										log.warn(
											`Invalid tool call index: ${idx} (max: ${context.maxToolCallIndex})`,
										);
										continue;
									}

									// Send content_block_start on first tool call chunk.
									// Assign a monotonic Anthropic block index — do NOT reuse the
									// OpenAI tool_call delta index, which always starts at 0 and
									// would collide with a text content block also at index 0.
									if (context.toolCallAccumulators[idx] === undefined) {
										if (!toolCall.id || !toolCall.function?.name) {
											log.warn(
												`Missing tool call id or name for index: ${idx}`,
											);
											continue;
										}
										closeOpenContentBlock(context, controller, encoder);
										context.toolCallAccumulators[idx] = "";
										const anthropicBlockIdx = context.nextBlockIndex++;
										context.toolCallBlockIndices[idx] = anthropicBlockIdx;
										const contentBlockStart = {
											type: "content_block_start",
											index: anthropicBlockIdx,
											content_block: {
												type: "tool_use",
												id: toolCall.id,
												name: toolCall.function.name,
												input: {},
											},
										};
										controller.enqueue(
											encoder.encode(`event: content_block_start\n`),
										);
										controller.enqueue(
											encoder.encode(
												`data: ${JSON.stringify(contentBlockStart)}\n\n`,
											),
										);
									}

									// Buffer argument chunk (mirrors qwen-code's StreamingToolCallParser:
									// currentBuffer + chunk, emit complete JSON at stream end)
									const accumulated =
										(context.toolCallAccumulators[idx] || "") +
										(toolCall.function?.arguments || "");
									if (accumulated.length > context.maxToolCallLength) {
										// A call cut short would still parse once repaired and
										// run on truncated input, so the whole reply fails.
										log.warn(
											`Tool call arguments exceed max length for index ${idx} (${accumulated.length}/${context.maxToolCallLength}); failing the reply`,
										);
										const error = {
											type: "error",
											error: {
												type: "api_error",
												code: "tool_call_arguments_too_large",
												message: `Tool call arguments exceeded the ${context.maxToolCallLength}-character limit`,
											},
										};
										if (!context.sawUsage) {
											markUpstreamReportedNoUsage(context.requestId ?? null);
										}
										this.context = null;
										controller.enqueue(encoder.encode("event: error\n"));
										controller.enqueue(
											encoder.encode(`data: ${JSON.stringify(error)}\n\n`),
										);
										controller.terminate();
										return;
									}
									context.toolCallAccumulators[idx] = accumulated;
								}
							}
						} catch (_parseError) {
							// Ignore JSON parse errors for malformed chunks
						}
					}
				} catch (error) {
					log.error("Error in transform:", error);
				}
			},
			flush(this: { context: TransformStreamContext | null }, controller) {
				const context = this.context;
				if (!context) return;
				// Stream ended without [DONE] (e.g. timeout/truncation). A reply
				// that opened any block is ended so the client gets a valid
				// response. One that opened none is over only if upstream sent a
				// finish_reason: a role-only chunk followed by EOF is a dropped
				// connection and stays unfinished.
				if (
					Object.keys(context.toolCallBlockIndices).length > 0 ||
					context.openedContentBlock ||
					(context.hasSentStart && context.finishReason)
				) {
					log.warn("Stream terminated without [DONE] — ending the message");
					finishStream(controller, encoder, context);
				}

				this.context = null;
			},
		}),
	);

	// Return the single transformed stream as the client body. The proxy's
	// response-handler now uses a single-reader pass-through for analytics, so
	// there's no need to pre-tee an analytics branch here (that split buffered
	// the whole body off-heap — an unbounded RSS leak).
	return new Response(transformedBody, {
		status: response.status,
		statusText: response.statusText,
		headers: sanitizeHeaders(response.headers),
	});
}
