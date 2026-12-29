import type {
	DatabaseOperations,
	VoiceSessionCursor,
} from "@clankermux/database";
import {
	BadRequest,
	errorResponse,
	jsonResponse,
} from "@clankermux/http-common";
import type {
	VoiceSessionRecord,
	VoiceSessionsResponse,
	VoiceSummaryResponse,
} from "@clankermux/types";

const SESSIONS_DEFAULT_LIMIT = 50;
const SESSIONS_MAX_LIMIT = 200;
const SUMMARY_DEFAULT_DAYS = 7;
const SUMMARY_MAX_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A positive integer, or null when the text is not one. */
function positiveInt(raw: string): number | null {
	if (!/^\d+$/.test(raw)) return null;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * `<startedAtMs>:<id>`, as `nextBefore` writes it, or a bare ms timestamp.
 * Session ids never contain a colon.
 */
function parseCursor(raw: string): VoiceSessionCursor | null {
	const colon = raw.indexOf(":");
	const ms = colon === -1 ? raw : raw.slice(0, colon);
	if (!/^\d+$/.test(ms)) return null;
	const startedAt = Number(ms);
	if (!Number.isSafeInteger(startedAt)) return null;
	if (colon === -1) return { startedAt, id: null };
	const id = raw.slice(colon + 1);
	return id ? { startedAt, id } : null;
}

function cursorOf(session: VoiceSessionRecord): string {
	return `${session.startedAt}:${session.id}`;
}

/** `GET /api/voice/sessions?limit=&before=`: newest first. */
export function createVoiceSessionsHandler(dbOps: DatabaseOperations) {
	return async (params: URLSearchParams): Promise<Response> => {
		const rawLimit = params.get("limit");
		let limit = SESSIONS_DEFAULT_LIMIT;
		if (rawLimit !== null) {
			const parsed = positiveInt(rawLimit);
			if (parsed === null)
				return errorResponse(BadRequest("limit must be a positive integer"));
			limit = Math.min(parsed, SESSIONS_MAX_LIMIT);
		}
		const rawBefore = params.get("before");
		let before: VoiceSessionCursor | null = null;
		if (rawBefore !== null) {
			before = parseCursor(rawBefore);
			if (before === null)
				return errorResponse(
					BadRequest("before must be a nextBefore cursor or a ms timestamp"),
				);
		}
		// One extra row says whether another page exists.
		const rows = await dbOps.voiceSessions.list({ limit: limit + 1, before });
		const sessions = rows.slice(0, limit);
		const last = sessions[sessions.length - 1];
		const body: VoiceSessionsResponse = {
			sessions,
			nextBefore: rows.length > limit && last ? cursorOf(last) : null,
		};
		return jsonResponse(body);
	};
}

/** `GET /api/voice/summary?days=`: per account over sessions started in the window. */
export function createVoiceSummaryHandler(
	dbOps: DatabaseOperations,
	now: () => number = Date.now,
) {
	return async (params: URLSearchParams): Promise<Response> => {
		const rawDays = params.get("days");
		let days = SUMMARY_DEFAULT_DAYS;
		if (rawDays !== null) {
			const parsed = positiveInt(rawDays);
			if (parsed === null || parsed > SUMMARY_MAX_DAYS)
				return errorResponse(
					BadRequest(`days must be an integer from 1 to ${SUMMARY_MAX_DAYS}`),
				);
			days = parsed;
		}
		const since = now() - days * DAY_MS;
		const accounts = await dbOps.voiceSessions.summary(since);
		const body: VoiceSummaryResponse = {
			days,
			since,
			accounts,
			totals: {
				sessionCount: accounts.reduce((n, a) => n + a.sessionCount, 0),
				connectedSessionCount: accounts.reduce(
					(n, a) => n + a.connectedSessionCount,
					0,
				),
				connectedSeconds: accounts.reduce((n, a) => n + a.connectedSeconds, 0),
			},
		};
		return jsonResponse(body);
	};
}
