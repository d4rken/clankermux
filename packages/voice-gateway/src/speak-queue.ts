/**
 * Delivery of `context.append` with `mode: "speak"` (contract 9.2): one FIFO
 * per session, held while a user turn is open and released after that turn's
 * `turn.done`.
 */
import type { Clock, TimerHandle } from "./clock";

/**
 * The longest a held append waits for the user's turn to end. Transcript
 * events lag the audio and a turn's `turn.done` could be lost, so the queue
 * never holds forever.
 */
export const SPEAK_QUEUE_MAX_HOLD_MS = 15_000;

export class SpeakQueue {
	private readonly items: string[] = [];
	private userTurnOpen = false;
	private holdTimer: TimerHandle | null = null;

	constructor(
		private readonly deps: { clock: Clock; send(text: string): void },
	) {}

	get held(): boolean {
		return this.userTurnOpen;
	}

	get length(): number {
		return this.items.length;
	}

	enqueue(text: string): void {
		this.items.push(text);
		if (this.userTurnOpen) this.armHold();
		else this.flush();
	}

	setUserTurnOpen(open: boolean): void {
		this.userTurnOpen = open;
		if (!open) this.flush();
		else if (this.items.length > 0) this.armHold();
	}

	clear(): void {
		this.items.length = 0;
		this.disarm();
	}

	private armHold(): void {
		if (this.holdTimer) return;
		this.holdTimer = this.deps.clock.setTimeout(() => {
			this.holdTimer = null;
			this.flush();
		}, SPEAK_QUEUE_MAX_HOLD_MS);
	}

	private disarm(): void {
		if (this.holdTimer) this.deps.clock.clearTimeout(this.holdTimer);
		this.holdTimer = null;
	}

	private flush(): void {
		this.disarm();
		for (const text of this.items.splice(0)) this.deps.send(text);
	}
}
