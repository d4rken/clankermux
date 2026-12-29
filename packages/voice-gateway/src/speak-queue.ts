/**
 * Delivery of everything the model is asked to voice (contract 9.2): spoken
 * `context.append`, spoken delegation progress and spoken delegation results
 * share one FIFO per session. It is held while the user is speaking in the
 * latest user turn and released when that turn's `turn.done` arrives, or once
 * its transcript has been quiet for `SPEAK_HOLD_INACTIVITY_MS`. There is no
 * absolute bound: a user who keeps talking keeps the queue held.
 */
import type { Clock, TimerHandle } from "./clock";

/**
 * How long a hold outlives the user's last transcript event. A `turn.done`
 * can be lost, and a long turn that is still producing text stays held.
 */
export const SPEAK_HOLD_INACTIVITY_MS = 3_000;

export type SpeakItem =
	| { kind: "context"; text: string }
	| {
			kind: "progress" | "result";
			delegationId: string;
			backendId: string;
			text: string;
	  };

export class SpeakQueue {
	private items: SpeakItem[] = [];
	/** The user turn the queue is held for, or null. */
	private holdTurnId: string | null = null;
	/** The most recently started user turn; speech in any other is stale. */
	private latestTurnId: string | null = null;
	private holdTimer: TimerHandle | null = null;

	constructor(
		private readonly deps: { clock: Clock; send(item: SpeakItem): void },
	) {}

	get held(): boolean {
		return this.holdTurnId !== null;
	}

	get length(): number {
		return this.items.length;
	}

	enqueue(item: SpeakItem): void {
		this.items.push(item);
		if (!this.held) this.flush();
	}

	/** A user turn started: hold for it, superseding any earlier turn. */
	userTurnStarted(turnId: string): void {
		this.latestTurnId = turnId;
		this.hold(turnId);
	}

	/** New user text in `turnId`: holds again only while it is the latest turn. */
	userSpeaking(turnId: string): void {
		if (turnId === this.latestTurnId) this.hold(turnId);
	}

	private hold(turnId: string): void {
		this.holdTurnId = turnId;
		this.disarm();
		this.holdTimer = this.deps.clock.setTimeout(() => {
			this.holdTimer = null;
			this.release();
		}, SPEAK_HOLD_INACTIVITY_MS);
	}

	/** A user turn ended; releases the hold only when it is the one held for. */
	userTurnDone(turnId: string): void {
		if (this.holdTurnId === turnId) this.release();
	}

	/** Spoken progress of a delegation that just ended would be stale; its result stays. */
	dropProgress(delegationId: string): void {
		this.items = this.items.filter(
			(item) => item.kind !== "progress" || item.delegationId !== delegationId,
		);
	}

	clear(): void {
		this.items = [];
		this.holdTurnId = null;
		this.disarm();
	}

	private release(): void {
		this.holdTurnId = null;
		this.disarm();
		this.flush();
	}

	private disarm(): void {
		if (this.holdTimer) this.deps.clock.clearTimeout(this.holdTimer);
		this.holdTimer = null;
	}

	private flush(): void {
		const items = this.items;
		this.items = [];
		for (const item of items) this.deps.send(item);
	}
}
