/**
 * Stopping one server generation, shared by the signal path and the
 * programmatic `stop()` that `startServer` returns: dashboard SSE streams,
 * live voice calls, new bridged turns, then the HTTP drain.
 */

/** The parts of the server a stop works through, read when the stop starts. */
export interface ServingStopSteps {
	/** Turns every dashboard SSE stream registered from now on away. */
	stopAdmittingSse(): void;
	/** Ends the dashboard SSE streams open now; returns how many. */
	closeSseStreams(): number;
	/** Ends every voice call, or null when the gateway is not running. */
	shutdownVoice(): Promise<unknown> | null;
	beginBridgeShutdown(): void;
	/** Stops accepting connections and waits out the requests in flight. */
	drainHttp(): Promise<void>;
	log: {
		info(message: string): void;
		warn(message: string, error: unknown): void;
	};
}

/**
 * Every step runs even when an earlier one throws, so the HTTP drain is
 * always attempted.
 */
export async function runServingStop(steps: ServingStopSteps): Promise<void> {
	const { log } = steps;
	// Endless dashboard SSE streams (requests/logs heartbeats) would hold the
	// drain until the watchdog. EventSource reconnects through the front
	// proxy, so new ones are refused first, or a reconnect during the voice
	// wait below would hold the drain instead.
	try {
		steps.stopAdmittingSse();
	} catch (err) {
		log.warn("⚠️ Refusing new dashboard SSE streams threw:", err);
	}
	closeSse(steps, "before drain");

	// Live voice calls end now: each controller gets `session.closed` and a
	// 1000 close, and each upstream call is hung up, so no WebSocket holds
	// the drain below. The session rows are written before it starts.
	try {
		await steps.shutdownVoice();
	} catch (err) {
		log.warn("⚠️ Voice gateway shutdown threw:", err);
	}

	// No new bridged turns from here on. Parked ones are released: their
	// sessions wait on disk and the client's tool results resume them after
	// the restart (one that cannot be released ends now). Turns still
	// running finish during the drain, and any that park then are released
	// too; their Claude Code model calls use the bridge's own loopback
	// listener.
	try {
		steps.beginBridgeShutdown();
	} catch (err) {
		log.warn("⚠️ SDK bridge beginShutdown threw:", err);
	}

	// One that slipped in anyway.
	closeSse(steps, "at drain start");
	await steps.drainHttp();
}

function closeSse(steps: ServingStopSteps, when: string): void {
	try {
		const closed = steps.closeSseStreams();
		if (closed > 0) {
			steps.log.info(`Closed ${closed} dashboard SSE stream(s) ${when}`);
		}
	} catch (err) {
		steps.log.warn("⚠️ Closing dashboard SSE streams threw:", err);
	}
}

/**
 * Generation-bound, idempotent stops: `begin()` numbers each `serve()`, a
 * stop runs once per generation, and a handle from an earlier server never
 * stops a later one.
 */
export function createServingStopper(steps: () => ServingStopSteps) {
	let generation = 0;
	let running: { generation: number; done: Promise<void> } | null = null;
	const stop = (target: number): Promise<void> => {
		if (running?.generation === target) return running.done;
		if (target !== generation) return Promise.resolve();
		const done = runServingStop(steps());
		running = { generation: target, done };
		return done;
	};
	return {
		/** A new server is serving; returns its generation. */
		begin(): number {
			return ++generation;
		},
		get generation(): number {
			return generation;
		},
		stop,
		/** The `stop()` handed out with the server of `target`. */
		handle(target: number): () => Promise<void> {
			return () => stop(target);
		},
	};
}
