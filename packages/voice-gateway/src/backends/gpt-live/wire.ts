/**
 * Request builders for a GPT-Live call on a ChatGPT subscription, the way
 * Codex's TUI places one (openai/codex @ 3acc776, codex-rs/tui/src/realtime_call.rs
 * and codex-api/src/endpoint/realtime_websocket/methods_frameless_bidi.rs).
 * Headers come from `codexRealtimeHeaders` in the Codex provider.
 */
import {
	type InitialItem,
	isRecord,
	type VoiceSessionConfig,
} from "../../protocol";

export const GPT_LIVE_CALLS_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const GPT_LIVE_SIDEBAND_BASE_URL = "wss://api.openai.com/v1/live";

/** Existing-call joins retry only on 404, after these delays (methods.rs:959-989). */
export const SIDEBAND_404_RETRY_DELAYS_MS: readonly number[] = [100, 300, 800];

function trimSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

export function callCreateUrl(callsBaseUrl: string): string {
	return `${trimSlash(callsBaseUrl)}/realtime/calls?intent=quicksilver&architecture=avas`;
}

export function sidebandUrl(sidebandBaseUrl: string, callId: string): string {
	return `${trimSlash(sidebandBaseUrl)}/${encodeURIComponent(callId)}`;
}

/** One `message` item per entry: user text is `input_text`, assistant text `output_text`. */
export function initialItemsJson(items: readonly InitialItem[]) {
	return items.map((item) => ({
		content: [
			{
				text: item.text,
				type: item.role === "assistant" ? "output_text" : "input_text",
			},
		],
		role: item.role,
		type: "message",
	}));
}

/**
 * `{sdp, session}`. Session keys in sorted order, as Codex's serde_json emits
 * them; `initial_items` only when there are any.
 */
export function callCreateBody(
	sdp: string,
	config: VoiceSessionConfig,
): { sdp: string; session: Record<string, unknown> } {
	const { ackFiller } = config.delegation;
	const delegation =
		ackFiller === null
			? { type: "client" }
			: { ack_filler: ackFiller, type: "client" };
	return {
		sdp,
		session: {
			delegation,
			...(config.initialItems.length > 0
				? { initial_items: initialItemsJson(config.initialItems) }
				: {}),
			instructions: config.instructions,
		},
	};
}

const UUID =
	/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The call id in `Location: /v1/realtime/calls/rtc_…` (codex-api realtime_call.rs:265-297). */
export function callIdFromLocation(location: string | null): string | null {
	if (!location) return null;
	const path = location.split("?")[0] ?? location;
	for (const segment of path.split("/").reverse()) {
		if (segment.startsWith("rtc_") && segment.length > 4) return segment;
		if (UUID.test(segment)) return segment;
	}
	return null;
}

const FAILURE_MESSAGE_MAX_CHARS = 200;

/**
 * A refusal body's code and a short message, for logs and the public code
 * allowlist: JSON `error.{code,message}`, `detail`, or the text.
 */
export function upstreamFailure(body: string): {
	code: string | null;
	message: string;
} {
	let code: string | null = null;
	let message = body.trim();
	try {
		const parsed: unknown = JSON.parse(body);
		if (isRecord(parsed)) {
			const error = isRecord(parsed.error) ? parsed.error : parsed;
			const detail = isRecord(parsed.detail) ? parsed.detail : null;
			const c = error.code ?? detail?.code;
			code = typeof c === "string" ? c : null;
			const m =
				error.message ??
				(typeof parsed.detail === "string" ? parsed.detail : detail?.message);
			if (typeof m === "string") message = m;
		}
	} catch {
		// Plain text, as GPT-Live's own 403 is.
	}
	if (message.length === 0) message = "no body";
	return { code, message: message.slice(0, FAILURE_MESSAGE_MAX_CHARS) };
}

/**
 * The `error.code` and `error.type` the quota sink classifies on, under the
 * agent path's conditions: a JSON content type and a nested `error` object.
 * Null for anything else, a top-level or `detail.code` included.
 */
export function errorEvidence(
	body: string,
	contentType: string | null,
): { code: string | null; type: string | null } | null {
	if (!contentType?.includes("application/json")) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || !isRecord(parsed.error)) return null;
	const { code, type } = parsed.error;
	const evidence = {
		code: typeof code === "string" ? code : null,
		type: typeof type === "string" ? type : null,
	};
	return evidence.code === null && evidence.type === null ? null : evidence;
}
