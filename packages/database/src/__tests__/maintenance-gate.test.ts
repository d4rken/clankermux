import { describe, expect, it } from "bun:test";
import { MaintenanceGate } from "../maintenance-gate";

describe("MaintenanceGate", () => {
	it("admits one holder at a time", () => {
		const gate = new MaintenanceGate();
		const release = gate.tryAcquire("retention");
		expect(release).not.toBeNull();
		expect(gate.holder()).toBe("retention");
		expect(gate.tryAcquire("integrity")).toBeNull();
		release?.();
		expect(gate.holder()).toBeNull();
		expect(gate.tryAcquire("integrity")).not.toBeNull();
	});

	it("hands the gate to a waiter when the holder releases", async () => {
		const gate = new MaintenanceGate();
		const release = gate.tryAcquire("retention");
		const waiting = gate.acquire("integrity", { timeoutMs: 5_000 });
		expect(gate.holder()).toBe("retention");
		release?.();
		const granted = await waiting;
		expect(granted).not.toBeNull();
		expect(gate.holder()).toBe("integrity");
	});

	it("never lets tryAcquire overtake a queued waiter", async () => {
		const gate = new MaintenanceGate();
		const release = gate.tryAcquire("retention");
		const waiting = gate.acquire("integrity", { timeoutMs: 5_000 });
		release?.();
		// The gate went straight to the waiter; the hourly tick finds it held.
		expect(gate.tryAcquire("retention")).toBeNull();
		expect(await waiting).not.toBeNull();
	});

	it("blocks tryAcquire while someone is queued behind the holder", () => {
		const gate = new MaintenanceGate();
		gate.tryAcquire("integrity");
		void gate.acquire("integrity", { timeoutMs: 5_000 });
		expect(gate.tryAcquire("retention")).toBeNull();
	});

	it("gives up after the timeout and leaves the queue", async () => {
		const gate = new MaintenanceGate();
		const release = gate.tryAcquire("retention");
		expect(await gate.acquire("integrity", { timeoutMs: 20 })).toBeNull();
		release?.();
		expect(gate.holder()).toBeNull();
		expect(gate.tryAcquire("retention")).not.toBeNull();
	});

	it("ignores a second release", () => {
		const gate = new MaintenanceGate();
		const first = gate.tryAcquire("retention");
		first?.();
		const second = gate.tryAcquire("integrity");
		first?.();
		expect(gate.holder()).toBe("integrity");
		second?.();
	});
});
