/** Time and timers, injected so every session timer is testable without real waits. */
export interface Clock {
	now(): number;
	setTimeout(fn: () => void, ms: number): TimerHandle;
	clearTimeout(handle: TimerHandle): void;
}

export type TimerHandle = { readonly __timer: unique symbol } | object;

export const systemClock: Clock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, ms)),
	clearTimeout: (handle) =>
		clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface FakeTimer {
	id: number;
	at: number;
	fn: () => void;
}

/**
 * A manual clock. `advance(ms)` runs every timer due within the window in
 * time order, including timers those timers schedule.
 */
export class FakeClock implements Clock {
	private current: number;
	private nextId = 1;
	private timers: FakeTimer[] = [];

	constructor(start = Date.UTC(2026, 11, 18, 12, 0, 0)) {
		this.current = start;
	}

	now(): number {
		return this.current;
	}

	setTimeout(fn: () => void, ms: number): TimerHandle {
		const timer = { id: this.nextId++, at: this.current + Math.max(0, ms), fn };
		this.timers.push(timer);
		return { id: timer.id };
	}

	clearTimeout(handle: TimerHandle): void {
		const id = (handle as { id?: number }).id;
		this.timers = this.timers.filter((timer) => timer.id !== id);
	}

	/** Timers still scheduled. */
	get pending(): number {
		return this.timers.length;
	}

	/**
	 * Moves the time on without running a timer, as a busy event loop delays
	 * them: a due timer fires only at the next `advance`.
	 */
	jump(ms: number): void {
		this.current += ms;
	}

	advance(ms: number): void {
		const target = this.current + ms;
		for (;;) {
			const due = this.timers
				.filter((timer) => timer.at <= target)
				.sort((a, b) => a.at - b.at || a.id - b.id)[0];
			if (!due) break;
			this.timers = this.timers.filter((timer) => timer.id !== due.id);
			this.current = Math.max(this.current, due.at);
			due.fn();
		}
		this.current = target;
	}
}
