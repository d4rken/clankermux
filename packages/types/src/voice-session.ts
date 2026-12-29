// Realtime voice sessions (`/wire/voice`): one `voice_sessions` row per
// session, inserted at create and updated at connect and at close. Metadata
// only; no transcript or audio is ever stored.

/** The row as the session is created, before any call exists. */
export interface VoiceSessionInsert {
	id: string;
	apiKeyId: string;
	apiKeyName: string | null;
	accountId: string;
	accountName: string;
	backend: string;
	startedAt: number;
	metadataClientRef: string | null;
}

/** The call connected. Setup may have moved the session to another account. */
export interface VoiceSessionConnect {
	connectedAt: number;
	callId: string;
	accountId: string;
	accountName: string;
}

export interface VoiceSessionClose {
	endedAt: number;
	closeReason: string;
	connectedSeconds: number;
	delegationCount: number;
}

/** One stored session; timestamps are ms epoch. */
export interface VoiceSessionRecord {
	id: string;
	apiKeyId: string;
	apiKeyName: string | null;
	accountId: string;
	accountName: string;
	backend: string;
	callId: string | null;
	startedAt: number;
	/** Null until the call connected, and on a session whose setup failed. */
	connectedAt: number | null;
	/** Null while the session is live. */
	endedAt: number | null;
	closeReason: string | null;
	/** Null while the session is live. */
	connectedSeconds: number | null;
	delegationCount: number;
	metadataClientRef: string | null;
}

/** `GET /api/voice/sessions`, newest first. */
export interface VoiceSessionsResponse {
	sessions: VoiceSessionRecord[];
	/** The `before` cursor for the next page, or null on the last one. */
	nextBefore: string | null;
}

export interface VoiceAccountSummary {
	accountId: string;
	/** The name on the account's most recent session in the window. */
	accountName: string;
	sessionCount: number;
	/** Sessions whose call connected. */
	connectedSessionCount: number;
	/** Summed over the window's closed sessions; live ones count from their close. */
	connectedSeconds: number;
}

/** `GET /api/voice/summary`: sessions started in the last `days` days. */
export interface VoiceSummaryResponse {
	days: number;
	/** Ms epoch: the window's start. */
	since: number;
	accounts: VoiceAccountSummary[];
	totals: {
		sessionCount: number;
		connectedSessionCount: number;
		connectedSeconds: number;
	};
}
