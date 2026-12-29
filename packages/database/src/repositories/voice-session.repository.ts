import type {
	VoiceAccountSummary,
	VoiceSessionClose,
	VoiceSessionConnect,
	VoiceSessionInsert,
	VoiceSessionRecord,
} from "@clankermux/types";
import { BaseRepository } from "./base.repository";

interface VoiceSessionRow {
	id: string;
	api_key_id: string;
	api_key_name: string | null;
	account_id: string;
	account_name: string;
	backend: string;
	call_id: string | null;
	started_at: number;
	connected_at: number | null;
	ended_at: number | null;
	close_reason: string | null;
	connected_seconds: number | null;
	delegation_count: number;
	metadata_client_ref: string | null;
}

function toRecord(row: VoiceSessionRow): VoiceSessionRecord {
	return {
		id: row.id,
		apiKeyId: row.api_key_id,
		apiKeyName: row.api_key_name,
		accountId: row.account_id,
		accountName: row.account_name,
		backend: row.backend,
		callId: row.call_id,
		startedAt: Number(row.started_at),
		connectedAt: row.connected_at == null ? null : Number(row.connected_at),
		endedAt: row.ended_at == null ? null : Number(row.ended_at),
		closeReason: row.close_reason,
		connectedSeconds:
			row.connected_seconds == null ? null : Number(row.connected_seconds),
		delegationCount: Number(row.delegation_count),
		metadataClientRef: row.metadata_client_ref,
	};
}

/** Keyset position: rows strictly older than `(startedAt, id)`. A null id means every row at `startedAt` is excluded too. */
export interface VoiceSessionCursor {
	startedAt: number;
	id: string | null;
}

/**
 * Repository for `voice_sessions`. Retention is the cleanup worker's (request
 * cutoff by started_at), so there is no prune method here.
 */
export class VoiceSessionRepository extends BaseRepository<VoiceSessionRecord> {
	async insert(row: VoiceSessionInsert): Promise<void> {
		await this.run(
			`INSERT INTO voice_sessions (
				id, api_key_id, api_key_name, account_id, account_name, backend,
				started_at, metadata_client_ref, delegation_count
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
			[
				row.id,
				row.apiKeyId,
				row.apiKeyName,
				row.accountId,
				row.accountName,
				row.backend,
				row.startedAt,
				row.metadataClientRef,
			],
		);
	}

	async markConnected(id: string, connect: VoiceSessionConnect): Promise<void> {
		await this.run(
			`UPDATE voice_sessions
			 SET connected_at = ?, call_id = ?, account_id = ?, account_name = ?
			 WHERE id = ?`,
			[
				connect.connectedAt,
				connect.callId,
				connect.accountId,
				connect.accountName,
				id,
			],
		);
	}

	/** Written once: a session already closed keeps its first terminal facts. */
	async markClosed(id: string, close: VoiceSessionClose): Promise<void> {
		await this.run(
			`UPDATE voice_sessions
			 SET ended_at = ?, close_reason = ?, connected_seconds = ?, delegation_count = ?
			 WHERE id = ? AND ended_at IS NULL`,
			[
				close.endedAt,
				close.closeReason,
				close.connectedSeconds,
				close.delegationCount,
				id,
			],
		);
	}

	/**
	 * Close every row still open. Sessions live only in process memory, so at
	 * startup an open row belongs to a process that died without closing it.
	 * Its connected seconds stay unknown (NULL). Returns the rows closed.
	 */
	async closeAbandoned(at: number, reason: string): Promise<number> {
		return this.runWithChanges(
			"UPDATE voice_sessions SET ended_at = ?, close_reason = ? WHERE ended_at IS NULL",
			[at, reason],
		);
	}

	/** Newest first, by `(started_at, id)`. */
	async list(options: {
		limit: number;
		before?: VoiceSessionCursor | null;
	}): Promise<VoiceSessionRecord[]> {
		const before = options.before;
		const rows = before
			? await this.query<VoiceSessionRow>(
					`SELECT * FROM voice_sessions
					 WHERE started_at < ? OR (started_at = ? AND ? IS NOT NULL AND id < ?)
					 ORDER BY started_at DESC, id DESC
					 LIMIT ?`,
					[
						before.startedAt,
						before.startedAt,
						before.id,
						before.id,
						options.limit,
					],
				)
			: await this.query<VoiceSessionRow>(
					`SELECT * FROM voice_sessions
					 ORDER BY started_at DESC, id DESC
					 LIMIT ?`,
					[options.limit],
				);
		return rows.map(toRecord);
	}

	/**
	 * Per account over sessions started at or after `since`, most connected
	 * seconds first. A live session counts toward the totals but adds no
	 * seconds until it closes.
	 */
	async summary(since: number): Promise<VoiceAccountSummary[]> {
		const rows = await this.query<{
			account_id: string;
			account_name: string;
			session_count: number;
			connected_session_count: number;
			connected_seconds: number;
		}>(
			`SELECT
				account_id,
				(SELECT v2.account_name FROM voice_sessions v2
				 WHERE v2.account_id = v.account_id AND v2.started_at >= ?1
				 ORDER BY v2.started_at DESC, v2.id DESC LIMIT 1) AS account_name,
				COUNT(*) AS session_count,
				SUM(CASE WHEN connected_at IS NOT NULL THEN 1 ELSE 0 END) AS connected_session_count,
				COALESCE(SUM(connected_seconds), 0) AS connected_seconds
			 FROM voice_sessions v
			 WHERE started_at >= ?1
			 GROUP BY account_id
			 ORDER BY connected_seconds DESC, account_id ASC`,
			[since],
		);
		return rows.map((row) => ({
			accountId: row.account_id,
			accountName: row.account_name,
			sessionCount: Number(row.session_count),
			connectedSessionCount: Number(row.connected_session_count),
			connectedSeconds: Number(row.connected_seconds),
		}));
	}
}
