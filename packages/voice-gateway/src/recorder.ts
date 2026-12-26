import type {
	VoiceAccountChoice,
	VoiceLog,
	VoiceSessionCreatedRow,
	VoiceSessionRecorder,
} from "./deps";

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

/** Where session rows are written. The server passes `dbOps.voiceSessions`. */
export interface VoiceSessionStore {
	insert(row: VoiceSessionCreatedRow): Promise<void>;
	markConnected(id: string, connect: VoiceSessionConnect): Promise<void>;
	markClosed(id: string, close: VoiceSessionClose): Promise<void>;
}

/**
 * Session rows, written in call order on one chain so a connect or close
 * never overtakes its insert. A failed write is logged, never thrown: a
 * database fault must not end a call.
 */
export class SerializedVoiceSessionRecorder implements VoiceSessionRecorder {
	private chain: Promise<void> = Promise.resolve();

	constructor(
		private readonly store: VoiceSessionStore,
		private readonly log: VoiceLog,
	) {}

	created(row: VoiceSessionCreatedRow): void {
		this.enqueue(row.id, "insert", () => this.store.insert(row));
	}

	connected(
		id: string,
		at: number,
		callId: string,
		account: VoiceAccountChoice,
	): void {
		this.enqueue(id, "connect", () =>
			this.store.markConnected(id, {
				connectedAt: at,
				callId,
				accountId: account.accountId,
				accountName: account.accountName,
			}),
		);
	}

	closed(
		id: string,
		at: number,
		reason: string,
		connectedSeconds: number,
		delegationCount: number,
	): void {
		this.enqueue(id, "close", () =>
			this.store.markClosed(id, {
				endedAt: at,
				closeReason: reason,
				connectedSeconds,
				delegationCount,
			}),
		);
	}

	/** Settles once every write queued so far has landed or failed. */
	flush(): Promise<void> {
		return this.chain;
	}

	private enqueue(id: string, what: string, write: () => Promise<void>): void {
		this.chain = this.chain.then(write).catch((error) => {
			this.log.warn(`voice session ${id}: ${what} failed`, error);
		});
	}
}
