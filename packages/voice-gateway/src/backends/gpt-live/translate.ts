/**
 * Pure mapping between GPT-Live's frameless events and the neutral backend
 * signals a session consumes, and from controller commands to frameless
 * client events. Shapes are the ones the 2026-12-18 probe calls saw on the
 * wire (fixtures: `__tests__/fixtures/gpt-live-run*.jsonl`).
 */
import type { BackendSignal, UsageLimitSignal } from "../../backend";
import { isRecord, type SpeakMode, type VoiceRole } from "../../protocol";

function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function role(value: unknown): VoiceRole | null {
	return value === "user" || value === "assistant" ? value : null;
}

function seconds(ms: number | null): number | null {
	return ms === null ? null : Math.round(ms) / 1000;
}

function usageSeconds(usage: unknown): number | null {
	return isRecord(usage) ? seconds(num(usage.audio_duration_ms)) : null;
}

function usageLimit(value: unknown): UsageLimitSignal | null {
	if (!isRecord(value)) return null;
	const status = str(value.status);
	const resetSeconds = num(value.reset_seconds);
	return status === null && resetSeconds === null
		? null
		: { status, resetSeconds };
}

/**
 * Close reasons that name the account's allowance or a takeover. The probe
 * calls only ever saw `client_request`; these are Codex's usage-limit codes
 * and the literal names, and anything else stays `other`.
 */
const QUOTA_CLOSE_REASONS: ReadonlySet<string> = new Set([
	"usage_limit",
	"usage_limit_reached",
	"quota_exceeded",
	"insufficient_quota",
]);
const PREEMPTED_CLOSE_REASONS: ReadonlySet<string> = new Set([
	"preempted",
	"session_preempted",
]);

function closeReason(
	raw: string | null,
): Extract<BackendSignal, { kind: "closed" }>["reason"] {
	if (raw === "client_request" || raw === "expired") return raw;
	const lower = raw?.toLowerCase() ?? "";
	if (QUOTA_CLOSE_REASONS.has(lower)) return "quota";
	if (PREEMPTED_CLOSE_REASONS.has(lower)) return "preempted";
	return "other";
}

function turn(msg: Record<string, unknown>): {
	turnId: string;
	role: VoiceRole;
	text: string;
	startMs: number | null;
	endMs: number | null;
} | null {
	if (!isRecord(msg.turn)) return null;
	const id = str(msg.turn.id);
	const r = role(msg.turn.role);
	if (id === null || r === null) return null;
	return {
		turnId: id,
		role: r,
		text: str(msg.turn.transcript) ?? "",
		startMs: num(msg.turn.start_ms),
		endMs: num(msg.turn.end_ms),
	};
}

/**
 * `turn.*` is the authoritative transcript: `turn.created` carries the first
 * text, `turn.delta` the rest, `turn.done` the whole. The
 * `input_transcript.added` / `output_transcript.added` mirrors carry no turn
 * id and only count as activity. Audio is never returned.
 */
export function translateGptLiveEvent(msg: unknown): BackendSignal | null {
	if (!isRecord(msg)) return null;
	switch (msg.type) {
		case "session.started": {
			const session = isRecord(msg.session) ? msg.session : {};
			const expires = num(session.expires_at);
			return {
				kind: "started",
				expiresAt: expires === null ? null : expires * 1000,
				model: str(session.model),
			};
		}
		case "turn.created": {
			const t = turn(msg);
			return t ? { kind: "turn.started", ...t } : null;
		}
		case "turn.delta": {
			const turnId = str(msg.turn_id);
			const text = str(msg.delta);
			return turnId !== null && text !== null
				? { kind: "turn.delta", turnId, text }
				: null;
		}
		case "turn.done": {
			const t = turn(msg);
			return t ? { kind: "turn.done", ...t } : null;
		}
		case "input_transcript.added":
		case "output_transcript.added":
			return { kind: "transcript.activity" };
		case "delegation.created": {
			const item = isRecord(msg.item) ? msg.item : null;
			const backendId = item ? str(item.id) : null;
			if (!item || backendId === null) return null;
			if (item.target !== undefined && item.target !== "client") return null;
			const content = Array.isArray(item.content) ? item.content : [];
			const task = content
				.filter((c) => isRecord(c) && c.type === "input_text")
				.map((c) => str((c as Record<string, unknown>).text) ?? "")
				.join("");
			return {
				kind: "delegation",
				backendId,
				task: task.trim().length > 0 ? task : null,
				turnId: str(item.user_bidi_turn_id),
			};
		}
		case "session.usage.updated": {
			const total = usageSeconds(msg.usage);
			return total === null
				? null
				: {
						kind: "usage",
						totalSeconds: total,
						usageLimit: usageLimit(msg.usage_limit),
					};
		}
		case "input_audio.paused":
			return { kind: "input.muted", muted: true };
		case "input_audio.resumed":
			return { kind: "input.muted", muted: false };
		case "session.closed": {
			const raw = str(msg.reason);
			return {
				kind: "closed",
				reason: closeReason(raw),
				rawReason: raw,
				totalSeconds: usageSeconds(msg.usage),
			};
		}
		case "error": {
			const error = isRecord(msg.error) ? msg.error : {};
			return {
				kind: "error",
				code: str(error.code),
				message: (str(error.message) ?? "backend error").slice(0, 500),
			};
		}
		default:
			return null;
	}
}

/** Codex splits appends above this (methods_frameless_bidi.rs CONTEXT_APPEND_MAX_BYTES). */
export const CONTEXT_APPEND_MAX_BYTES = 500;

/** `text` cut into pieces of at most 500 UTF-8 bytes, never inside a code point. */
export function contextAppendChunks(text: string): string[] {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length <= CONTEXT_APPEND_MAX_BYTES) return [text];
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let start = 0;
	while (start < bytes.length) {
		let end = Math.min(start + CONTEXT_APPEND_MAX_BYTES, bytes.length);
		// A UTF-8 continuation byte is 0b10xxxxxx: back off to a lead byte.
		while (end < bytes.length && end > start && (bytes[end] & 0xc0) === 0x80) {
			end--;
		}
		chunks.push(decoder.decode(bytes.subarray(start, end)));
		start = end;
	}
	return chunks;
}

type Channel = "speakable" | "commentary";

function channel(mode: SpeakMode): Channel {
	return mode === "speak" ? "speakable" : "commentary";
}

function inputText(text: string) {
	return [{ type: "input_text" as const, text }];
}

export function sessionContextAppendEvents(text: string, mode: SpeakMode) {
	return contextAppendChunks(text).map((chunk) => ({
		type: "session.context.append" as const,
		channel: channel(mode),
		content: inputText(chunk),
	}));
}

export function delegationContextAppendEvents(
	delegationItemId: string,
	text: string,
	mode: SpeakMode,
) {
	return contextAppendChunks(text).map((chunk) => ({
		type: "delegation.context.append" as const,
		delegation_item_id: delegationItemId,
		channel: channel(mode),
		content: inputText(chunk),
	}));
}

export function inputAudioEvent(muted: boolean) {
	return { type: muted ? "input_audio.pause" : "input_audio.resume" } as const;
}

export const SESSION_CLOSE_EVENT = Object.freeze({
	type: "session.close" as const,
});
