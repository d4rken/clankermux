import { afterEach, describe, expect, it } from "bun:test";
import {
	admitSseStreams,
	closeAllSseStreams,
	registerSseCloser,
	stopAdmittingSseStreams,
} from "../sse-registry";

afterEach(() => admitSseStreams());

describe("sse-registry", () => {
	it("invokes a registered closer and reports the count", () => {
		closeAllSseStreams(); // flush anything left over from other suites
		let calls = 0;
		registerSseCloser(() => {
			calls++;
		});
		expect(closeAllSseStreams()).toBe(1);
		expect(calls).toBe(1);
	});

	it("does not invoke a closer after unregister", () => {
		closeAllSseStreams();
		let calls = 0;
		const unregister = registerSseCloser(() => {
			calls++;
		});
		unregister();
		expect(closeAllSseStreams()).toBe(0);
		expect(calls).toBe(0);
	});

	it("returns 0 on a second closeAllSseStreams call", () => {
		closeAllSseStreams();
		registerSseCloser(() => {});
		expect(closeAllSseStreams()).toBe(1);
		expect(closeAllSseStreams()).toBe(0);
	});

	it("a throwing closer does not prevent the others from running", () => {
		closeAllSseStreams();
		let survivorCalls = 0;
		registerSseCloser(() => {
			throw new Error("boom");
		});
		registerSseCloser(() => {
			survivorCalls++;
		});
		expect(closeAllSseStreams()).toBe(2);
		expect(survivorCalls).toBe(1);
	});

	it("unregister after closeAllSseStreams does not throw", () => {
		closeAllSseStreams();
		const unregister = registerSseCloser(() => {});
		expect(closeAllSseStreams()).toBe(1);
		expect(() => unregister()).not.toThrow();
		// And it must not have resurrected anything.
		expect(closeAllSseStreams()).toBe(0);
	});

	it("closes a stream registered after admission stopped, once its registration returns", async () => {
		closeAllSseStreams();
		stopAdmittingSseStreams();
		let calls = 0;
		const unregister = registerSseCloser(() => {
			calls++;
		});
		expect(calls).toBe(0);
		await Promise.resolve();
		expect(calls).toBe(1);
		expect(closeAllSseStreams()).toBe(0);
		expect(() => unregister()).not.toThrow();
	});

	it("admits streams again after admitSseStreams", async () => {
		closeAllSseStreams();
		stopAdmittingSseStreams();
		admitSseStreams();
		let calls = 0;
		registerSseCloser(() => {
			calls++;
		});
		await Promise.resolve();
		expect(calls).toBe(0);
		expect(closeAllSseStreams()).toBe(1);
	});
});
