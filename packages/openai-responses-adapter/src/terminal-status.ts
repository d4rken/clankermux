import { modelRefusalOf, modelRefusalText } from "@clankermux/types";
import type {
	OutputRefusalContent,
	ResponsesError,
	ResponsesIncompleteDetails,
} from "./types";

export type ResponsesTerminalStatus =
	| { status: "completed"; metadata?: Record<string, string> }
	| { status: "incomplete"; incomplete_details: ResponsesIncompleteDetails }
	| { status: "failed"; error: ResponsesError };

/** The response `metadata` key that names a refusal's category. */
const REFUSAL_CATEGORY_METADATA_KEY = "refusal_category";

export const CONTEXT_WINDOW_EXCEEDED: ResponsesError = {
	code: "context_length_exceeded",
	message:
		"Your input exceeds the context window of this model. Please adjust your input and try again.",
};

/** Whether a reply with this `stop_reason` may end inside a tool call's input. */
export function stoppedMidOutput(stopReason: string | null | undefined) {
	return (
		stopReason === "max_tokens" ||
		stopReason === "model_context_window_exceeded" ||
		stopReason === "refusal"
	);
}

/**
 * The content part that tells the client a reply ended on `refusal`, from
 * that reply's `stop_details`.
 */
export function refusalPart(stopDetails: unknown): OutputRefusalContent {
	return {
		type: "refusal",
		refusal: modelRefusalText(modelRefusalOf(stopDetails)),
	};
}

/**
 * The Responses status of a reply that ended with Anthropic's `stop_reason`.
 * `clientCappedOutput` says whether the client set `max_output_tokens`, as
 * opposed to running into the cap the translation supplied for it.
 *
 *   "max_tokens", client cap          -> { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }
 *   "max_tokens", supplied cap        -> { status: "completed" }
 *   "refusal", category "cyber"       -> { status: "completed", metadata: { refusal_category: "cyber" } }
 *   "model_context_window_exceeded"   -> { status: "failed", error: { code: "context_length_exceeded", ... } }
 *   (anything else, e.g. "tool_use")  -> { status: "completed" }
 *
 * A refusal is not `incomplete` for `content_filter`: Codex CLI resends a
 * turn that ends that way (openai/codex, codex-api/src/sse/responses.rs, as
 * of 2026-12), and the resend meets the same refusal.
 */
export function responsesTerminalStatus(
	stopReason: string | null | undefined,
	clientCappedOutput: boolean,
	stopDetails?: unknown,
): ResponsesTerminalStatus {
	if (stopReason === "refusal") {
		const { category } = modelRefusalOf(stopDetails);
		return {
			status: "completed",
			...(category
				? { metadata: { [REFUSAL_CATEGORY_METADATA_KEY]: category } }
				: {}),
		};
	}
	if (stopReason === "max_tokens" && clientCappedOutput)
		return {
			status: "incomplete",
			incomplete_details: { reason: "max_output_tokens" },
		};
	if (stopReason === "model_context_window_exceeded")
		return { status: "failed", error: CONTEXT_WINDOW_EXCEEDED };
	return { status: "completed" };
}

/**
 * {@link responsesTerminalStatus} for a reply that withheld a custom tool
 * call whose input did not parse. A reply that would otherwise complete
 * fails, so no client takes it as finished without the call; a refusal
 * already says why the call is missing.
 */
export function withheldToolCallTerminalStatus(
	stopReason: string | null | undefined,
	clientCappedOutput: boolean,
	stopDetails?: unknown,
): ResponsesTerminalStatus {
	const terminal = responsesTerminalStatus(
		stopReason,
		clientCappedOutput,
		stopDetails,
	);
	if (terminal.status !== "completed" || stopReason === "refusal")
		return terminal;
	return {
		status: "failed",
		error: {
			code: "invalid_tool_arguments",
			message:
				stopReason === "max_tokens"
					? "Upstream reached the output token limit inside a custom tool call's input"
					: "Upstream returned invalid custom tool arguments; expected an input string",
		},
	};
}
