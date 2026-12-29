import { afterEach, describe, expect, it } from "bun:test";
import {
	admitSseStreams,
	closeAllSseStreams,
	registerSseCloser,
	stopAdmittingSseStreams,
} from "@clankermux/http-api";
import { createServingStopper, type ServingStopSteps } from "./serving-stop";

afterEach(() => {
	admitSseStreams();
	closeAllSseStreams();
});

function gate() {
	let release: () => void = () => {};
	const promise = new Promise<void>((r) => {
		release = r;
	});
	return { promise, release };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function recordingSteps(voice: Promise<void> | null = Promise.resolve()) {
	const order: string[] = [];
	const steps: ServingStopSteps = {
		stopAdmittingSse: () => {
			order.push("stop-admitting-sse");
			stopAdmittingSseStreams();
		},
		closeSseStreams: () => {
			const n = closeAllSseStreams();
			order.push(`close-sse:${n}`);
			return n;
		},
		shutdownVoice: () => {
			if (voice === null) return null;
			order.push("voice");
			return voice;
		},
		beginBridgeShutdown: () => order.push("bridge"),
		drainHttp: async () => {
			order.push("drain");
		},
		log: { info() {}, warn() {} },
	};
	return { steps, order };
}

describe("serving stop", () => {
	it("a programmatic stop handle runs the whole routine, voice shutdown included", async () => {
		const { steps, order } = recordingSteps();
		const stopper = createServingStopper(() => steps);
		const stop = stopper.handle(stopper.begin());
		await stop();
		expect(order).toEqual([
			"stop-admitting-sse",
			"close-sse:0",
			"voice",
			"bridge",
			"close-sse:0",
			"drain",
		]);
	});

	it("runs once per generation, and a stale handle never stops a later server", async () => {
		const { steps, order } = recordingSteps();
		const stopper = createServingStopper(() => steps);
		const first = stopper.handle(stopper.begin());
		const second = stopper.handle(stopper.begin());
		await first();
		expect(order).toEqual([]);
		await Promise.all([second(), stopper.stop(stopper.generation)]);
		expect(order.filter((step) => step === "drain")).toHaveLength(1);
		await first();
		expect(order.filter((step) => step === "drain")).toHaveLength(1);
	});

	it("keeps going when a step throws, so the HTTP drain is always attempted", async () => {
		const { steps, order } = recordingSteps(Promise.reject(new Error("boom")));
		steps.beginBridgeShutdown = () => {
			throw new Error("bridge");
		};
		const stopper = createServingStopper(() => steps);
		await stopper.handle(stopper.begin())();
		expect(order.at(-1)).toBe("drain");
	});

	it("a dashboard stream that reconnects while voice shutdown is held open is closed before the drain", async () => {
		const voice = gate();
		const { steps, order } = recordingSteps(voice.promise);
		let firstClosed = 0;
		registerSseCloser(() => firstClosed++);
		const stopper = createServingStopper(() => steps);
		const stopping = stopper.handle(stopper.begin())();
		await flush();
		expect(firstClosed).toBe(1);
		// The browser's EventSource reconnects during the voice wait.
		let reconnectClosed = 0;
		registerSseCloser(() => reconnectClosed++);
		await flush();
		expect(reconnectClosed).toBe(1);
		expect(order).not.toContain("drain");
		voice.release();
		await stopping;
		expect(closeAllSseStreams()).toBe(0);
		expect(order.slice(-2)).toEqual(["close-sse:0", "drain"]);
	});
});
