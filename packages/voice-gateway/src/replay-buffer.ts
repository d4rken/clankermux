/**
 * The control channel's replay buffer: serialized envelopes kept for
 * `replay_window_s` and at most `maxEvents`, for `resume_from_seq`.
 */
import type { Clock } from "./clock";

interface Entry {
	seq: number;
	text: string;
	at: number;
}

export class ReplayBuffer {
	private entries: Entry[] = [];
	private lastSeq = 0;

	constructor(
		private readonly opts: {
			clock: Clock;
			windowMs: number;
			maxEvents: number;
		},
	) {}

	push(seq: number, text: string): void {
		this.entries.push({ seq, text, at: this.opts.clock.now() });
		this.lastSeq = seq;
		this.prune();
	}

	/**
	 * Every event with `seq > n`, or null when some of them are no longer
	 * buffered (or `n` is ahead of the stream): the caller closes with 4010.
	 */
	since(n: number): string[] | null {
		this.prune();
		if (n > this.lastSeq) return null;
		if (n === this.lastSeq) return [];
		const first = this.entries[0];
		if (!first || first.seq > n + 1) return null;
		return this.entries.filter((e) => e.seq > n).map((e) => e.text);
	}

	private prune(): void {
		const cutoff = this.opts.clock.now() - this.opts.windowMs;
		let drop = 0;
		while (
			drop < this.entries.length &&
			(this.entries.length - drop > this.opts.maxEvents ||
				(this.entries[drop]?.at ?? 0) < cutoff)
		) {
			drop++;
		}
		if (drop > 0) this.entries = this.entries.slice(drop);
	}
}
