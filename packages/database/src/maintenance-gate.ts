export type MaintenanceHolder = "retention" | "integrity";
export type MaintenanceRelease = () => void;

interface Waiter {
	holder: MaintenanceHolder;
	resolve: (release: MaintenanceRelease | null) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Lets one database maintenance operation run at a time: retention cleanup
 * (deletes plus the incremental vacuum after them) or an integrity check.
 * Waiters are served first-come, first-served, and `tryAcquire` never jumps
 * the queue.
 */
export class MaintenanceGate {
	private current: MaintenanceHolder | null = null;
	private readonly waiters: Waiter[] = [];

	holder(): MaintenanceHolder | null {
		return this.current;
	}

	/** The gate if it is free and nobody is queued; otherwise null. */
	tryAcquire(holder: MaintenanceHolder): MaintenanceRelease | null {
		if (this.current !== null || this.waiters.length > 0) return null;
		return this.grant(holder);
	}

	/** Wait up to `timeoutMs` for the gate; null when the wait runs out. */
	acquire(
		holder: MaintenanceHolder,
		options: { timeoutMs: number },
	): Promise<MaintenanceRelease | null> {
		const immediate = this.tryAcquire(holder);
		if (immediate) return Promise.resolve(immediate);
		return new Promise((resolve) => {
			const waiter: Waiter = {
				holder,
				resolve,
				timer: setTimeout(() => {
					const index = this.waiters.indexOf(waiter);
					if (index !== -1) this.waiters.splice(index, 1);
					resolve(null);
				}, options.timeoutMs),
			};
			this.waiters.push(waiter);
		});
	}

	private grant(holder: MaintenanceHolder): MaintenanceRelease {
		this.current = holder;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.current = null;
			const next = this.waiters.shift();
			if (!next) return;
			clearTimeout(next.timer);
			next.resolve(this.grant(next.holder));
		};
	}
}
