/**
 * `x-clankermux-voice-session`: the voice session (`voice_sessions.id`) a
 * request runs a delegation for, so its spend can be attributed to the call.
 *
 * Named inside the `x-clankermux-` prefix so it never travels upstream
 * (counterpart: `stripInternalControlHeaders`). Stored verbatim or not at all,
 * like the correlation tag.
 */
export const VOICE_SESSION_HEADER = "x-clankermux-voice-session";

/** Inclusive upper bound, prefix included. */
export const VOICE_SESSION_ID_MAX_CHARS = 64;

/** `vs_` then 1-61 url-safe characters. */
const VOICE_SESSION_ID_RE = /^vs_[A-Za-z0-9_-]{1,61}$/;

/** The input unchanged when it is a well-formed session id, else null. */
export function validateVoiceSessionId(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== "string") return null;
	return VOICE_SESSION_ID_RE.test(raw) ? raw : null;
}

/**
 * Read the session id off a captured request-header record, or null. Never
 * throws: a refused value costs the row its `voice_session_id` and nothing
 * else.
 */
export function extractVoiceSessionId(
	headers: Record<string, string>,
): string | null {
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() !== VOICE_SESSION_HEADER) continue;
		return validateVoiceSessionId(value);
	}
	return null;
}
