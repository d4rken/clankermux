import type { VoiceSessionInsert } from "@clankermux/types";

/**
 * What the server injects. Each is an interface rather than an import of a
 * proxy or server internal, so this package stays free of both and every
 * test can pass a plain object.
 */

/** The account's access token, read again before every connect and never cached. */
export interface VoiceTokenSource {
	getAccessToken(accountId: string): Promise<string>;
	/**
	 * One refresh after an upstream 401. Returns the token to retry with, or
	 * null when none is available. A returned token equal to `staleToken`
	 * means nothing changed, and the caller does not retry.
	 */
	refreshAfter401(
		accountId: string,
		staleToken: string,
	): Promise<string | null>;
}

/** Receives every call-create response, so voice traffic reaches the normal quota pipeline. */
export interface VoiceQuotaSink {
	/**
	 * Called as a call-create is sent, so the server can capture what has to
	 * predate the request; the returned function receives its response once
	 * the body has been read.
	 */
	beginCallCreate(accountId: string): VoiceCallCreateObserver;
}

/** What a call-create response says, without its body. */
export interface VoiceCallCreateResponse {
	status: number;
	headers: Headers;
	/** `error.code` / `error.type` of a JSON body's nested `error` object, or null for any other body. */
	error: { code: string | null; type: string | null } | null;
}

export type VoiceCallCreateObserver = (
	response: VoiceCallCreateResponse,
) => void;

export interface VoiceAccountChoice {
	accountId: string;
	accountName: string;
}

export type VoiceAccountPickResult =
	| VoiceAccountChoice
	| { error: "no_voice_accounts" | "no_capacity"; retryAfterS?: number };

export interface VoiceAccountPickContext {
	apiKeyId: string;
	/** Returned when it is eligible and not in `exclude`. */
	preferAccountId?: string;
	/** Accounts on a live call, in voice cooldown, or already tried for this setup. */
	exclude: ReadonlySet<string>;
}

export interface VoiceAccountPicker {
	pick(
		ctx: VoiceAccountPickContext,
	): VoiceAccountPickResult | Promise<VoiceAccountPickResult>;
}

export type VoiceSessionCreatedRow = VoiceSessionInsert;

/** Persistence of session metadata. No transcripts ever reach it. */
export interface VoiceSessionRecorder {
	created(row: VoiceSessionCreatedRow): void;
	/** `account` is the account the call finally connected on: setup may have moved it. */
	connected(
		id: string,
		at: number,
		callId: string,
		account: VoiceAccountChoice,
	): void;
	closed(
		id: string,
		at: number,
		reason: string,
		connectedSeconds: number,
		delegationCount: number,
	): void;
}

/** The controller's WebSocket. The server adapts Bun's ServerWebSocket to it. */
export interface ControllerSocket {
	send(text: string): void;
	close(code: number, reason: string): void;
}

export interface VoiceLog {
	debug(message: string, data?: unknown): void;
	info(message: string, data?: unknown): void;
	warn(message: string, data?: unknown): void;
	error(message: string, data?: unknown): void;
}
