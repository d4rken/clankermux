import { describe, expect, it } from "bun:test";
import type { VoiceLog, VoiceSessionCreatedRow } from "../deps";
import {
	SerializedVoiceSessionRecorder,
	type VoiceSessionClose,
	type VoiceSessionConnect,
	type VoiceSessionStore,
} from "../recorder";

const ROW: VoiceSessionCreatedRow = {
	id: "vs_one",
	apiKeyId: "key-1",
	apiKeyName: "cnc",
	accountId: "acc-a",
	accountName: "alpha",
	backend: "gpt-live",
	startedAt: 1_000,
	metadataClientRef: null,
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function capturingLog(): VoiceLog & { warnings: string[] } {
	const warnings: string[] = [];
	return {
		warnings,
		debug() {},
		info() {},
		warn(message) {
			warnings.push(message);
		},
		error(message) {
			warnings.push(message);
		},
	};
}

class FakeStore implements VoiceSessionStore {
	readonly calls: string[] = [];
	insertGate: Promise<void> | null = null;
	failInsert: "reject" | "throw" | null = null;
	connects: Array<[string, VoiceSessionConnect]> = [];
	closes: Array<[string, VoiceSessionClose]> = [];

	async insert(row: VoiceSessionCreatedRow): Promise<void> {
		this.calls.push(`insert:start:${row.id}`);
		if (this.insertGate) await this.insertGate;
		if (this.failInsert === "reject") throw new Error("disk full");
		this.calls.push(`insert:done:${row.id}`);
	}

	markConnected(id: string, connect: VoiceSessionConnect): Promise<void> {
		if (this.failInsert === "throw" && this.calls.length === 0) {
			throw new Error("sync failure");
		}
		this.calls.push(`connected:${id}`);
		this.connects.push([id, connect]);
		return Promise.resolve();
	}

	async markClosed(id: string, close: VoiceSessionClose): Promise<void> {
		this.calls.push(`closed:${id}`);
		this.closes.push([id, close]);
	}
}

describe("SerializedVoiceSessionRecorder", () => {
	it("never lets a connect or close overtake the insert", async () => {
		const store = new FakeStore();
		const gate = deferred();
		store.insertGate = gate.promise;
		const recorder = new SerializedVoiceSessionRecorder(store, capturingLog());

		recorder.created(ROW);
		recorder.connected("vs_one", 2_000, "rtc_1", {
			accountId: "acc-b",
			accountName: "beta",
		});
		recorder.closed("vs_one", 9_000, "controller_closed", 7, 2);
		await Promise.resolve();
		expect(store.calls).toEqual(["insert:start:vs_one"]);

		gate.resolve();
		await recorder.flush();
		expect(store.calls).toEqual([
			"insert:start:vs_one",
			"insert:done:vs_one",
			"connected:vs_one",
			"closed:vs_one",
		]);
		expect(store.connects).toEqual([
			[
				"vs_one",
				{
					connectedAt: 2_000,
					callId: "rtc_1",
					accountId: "acc-b",
					accountName: "beta",
				},
			],
		]);
		expect(store.closes).toEqual([
			[
				"vs_one",
				{
					endedAt: 9_000,
					closeReason: "controller_closed",
					connectedSeconds: 7,
					delegationCount: 2,
				},
			],
		]);
	});

	it("logs a failed write, never throws, and keeps writing after it", async () => {
		const store = new FakeStore();
		store.failInsert = "reject";
		const log = capturingLog();
		const recorder = new SerializedVoiceSessionRecorder(store, log);

		expect(() => recorder.created(ROW)).not.toThrow();
		recorder.closed("vs_one", 9_000, "setup_timeout", 0, 0);
		await recorder.flush();

		expect(log.warnings).toHaveLength(1);
		expect(log.warnings[0]).toContain("vs_one");
		expect(store.calls).toEqual(["insert:start:vs_one", "closed:vs_one"]);
	});

	it("swallows a store that throws synchronously", async () => {
		const store = new FakeStore();
		store.failInsert = "throw";
		const log = capturingLog();
		const recorder = new SerializedVoiceSessionRecorder(store, log);

		expect(() =>
			recorder.connected("vs_one", 2_000, "rtc_1", {
				accountId: "acc-a",
				accountName: "alpha",
			}),
		).not.toThrow();
		await recorder.flush();
		expect(log.warnings).toHaveLength(1);
	});
});
