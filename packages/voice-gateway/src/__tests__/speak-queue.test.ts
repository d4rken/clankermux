import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "../clock";
import { ReplayBuffer } from "../replay-buffer";
import {
	SPEAK_HOLD_INACTIVITY_MS,
	type SpeakItem,
	SpeakQueue,
} from "../speak-queue";

let clock: FakeClock;
let sent: string[];
let queue: SpeakQueue;

beforeEach(() => {
	clock = new FakeClock();
	sent = [];
	queue = new SpeakQueue({ clock, send: (item) => sent.push(item.text) });
});

const context = (text: string): SpeakItem => ({ kind: "context", text });
const progress = (delegationId: string, text: string): SpeakItem => ({
	kind: "progress",
	delegationId,
	backendId: `item_${delegationId}`,
	text,
});
const result = (delegationId: string, text: string): SpeakItem => ({
	kind: "result",
	delegationId,
	backendId: `item_${delegationId}`,
	text,
});

describe("SpeakQueue", () => {
	it("sends at once when the user is not speaking", () => {
		queue.enqueue(context("one"));
		queue.enqueue(context("two"));
		expect(sent).toEqual(["one", "two"]);
		expect(queue.length).toBe(0);
	});

	it("holds while the user speaks and releases in order after that turn ends", () => {
		queue.userTurnStarted("u1");
		queue.enqueue(context("one"));
		queue.enqueue(progress("d1", "two"));
		expect(sent).toEqual([]);
		expect(queue.held).toBe(true);
		expect(queue.length).toBe(2);
		queue.userTurnDone("u0");
		expect(sent).toEqual([]);
		queue.userTurnDone("u1");
		expect(sent).toEqual(["one", "two"]);
		queue.enqueue(context("three"));
		expect(sent).toEqual(["one", "two", "three"]);
	});

	it("releases after the user's transcript is quiet, and a new speech event restarts that wait", () => {
		queue.userTurnStarted("u1");
		queue.enqueue(context("one"));
		clock.advance(SPEAK_HOLD_INACTIVITY_MS - 1);
		queue.userSpeaking("u1");
		clock.advance(SPEAK_HOLD_INACTIVITY_MS - 1);
		expect(sent).toEqual([]);
		clock.advance(1);
		expect(sent).toEqual(["one"]);
		expect(queue.held).toBe(false);
	});

	it("ignores speech in a turn that a newer user turn superseded", () => {
		queue.userTurnStarted("u1");
		queue.userTurnStarted("u2");
		queue.enqueue(context("one"));
		queue.userSpeaking("u1");
		queue.userTurnDone("u1");
		expect(sent).toEqual([]);
		// u1's late text did not restart the inactivity wait either.
		clock.advance(SPEAK_HOLD_INACTIVITY_MS);
		expect(sent).toEqual(["one"]);
		queue.userSpeaking("u1");
		queue.enqueue(context("two"));
		expect(sent).toEqual(["one", "two"]);
	});

	it("drops a delegation's queued progress but keeps its result", () => {
		queue.userTurnStarted("u1");
		queue.enqueue(progress("d1", "p1"));
		queue.enqueue(progress("d2", "p2"));
		queue.enqueue(result("d1", "r1"));
		queue.dropProgress("d1");
		queue.userTurnDone("u1");
		expect(sent).toEqual(["p2", "r1"]);
	});

	it("clear drops held items and their timer", () => {
		queue.userTurnStarted("u1");
		queue.enqueue(context("one"));
		queue.clear();
		clock.advance(60_000);
		expect(sent).toEqual([]);
		expect(clock.pending).toBe(0);
	});
});

describe("ReplayBuffer", () => {
	it("replays everything after N", () => {
		const buffer = new ReplayBuffer({
			clock,
			windowMs: 120_000,
			maxEvents: 100,
		});
		for (let seq = 1; seq <= 5; seq++) buffer.push(seq, `e${seq}`);
		expect(buffer.since(2)).toEqual(["e3", "e4", "e5"]);
		expect(buffer.since(0)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
		expect(buffer.since(5)).toEqual([]);
	});

	it("reports a gap for N older than the window or ahead of the stream", () => {
		const buffer = new ReplayBuffer({
			clock,
			windowMs: 120_000,
			maxEvents: 100,
		});
		buffer.push(1, "e1");
		clock.advance(60_000);
		buffer.push(2, "e2");
		clock.advance(60_001);
		expect(buffer.since(0)).toBeNull();
		expect(buffer.since(1)).toEqual(["e2"]);
		expect(buffer.since(3)).toBeNull();
	});

	it("drops the oldest beyond the event cap", () => {
		const buffer = new ReplayBuffer({ clock, windowMs: 120_000, maxEvents: 3 });
		for (let seq = 1; seq <= 5; seq++) buffer.push(seq, `e${seq}`);
		expect(buffer.since(1)).toBeNull();
		expect(buffer.since(2)).toEqual(["e3", "e4", "e5"]);
	});

	it("an empty buffer has nothing to replay at the current seq", () => {
		const buffer = new ReplayBuffer({ clock, windowMs: 120_000, maxEvents: 3 });
		expect(buffer.since(0)).toEqual([]);
		expect(buffer.since(1)).toBeNull();
	});
});
