import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "../clock";
import { ReplayBuffer } from "../replay-buffer";
import { SPEAK_QUEUE_MAX_HOLD_MS, SpeakQueue } from "../speak-queue";

let clock: FakeClock;
let sent: string[];
let queue: SpeakQueue;

beforeEach(() => {
	clock = new FakeClock();
	sent = [];
	queue = new SpeakQueue({ clock, send: (text) => sent.push(text) });
});

describe("SpeakQueue", () => {
	it("sends at once when no user turn is open", () => {
		queue.enqueue("one");
		queue.enqueue("two");
		expect(sent).toEqual(["one", "two"]);
		expect(queue.length).toBe(0);
	});

	it("holds while a user turn is open and releases in order after it ends", () => {
		queue.setUserTurnOpen(true);
		queue.enqueue("one");
		queue.enqueue("two");
		expect(sent).toEqual([]);
		expect(queue.held).toBe(true);
		expect(queue.length).toBe(2);
		queue.setUserTurnOpen(false);
		expect(sent).toEqual(["one", "two"]);
		queue.enqueue("three");
		expect(sent).toEqual(["one", "two", "three"]);
	});

	it("releases anyway after the hold cap when a turn never ends", () => {
		queue.setUserTurnOpen(true);
		queue.enqueue("one");
		clock.advance(SPEAK_QUEUE_MAX_HOLD_MS - 1);
		expect(sent).toEqual([]);
		clock.advance(1);
		expect(sent).toEqual(["one"]);
		queue.enqueue("two");
		expect(sent).toEqual(["one"]);
		clock.advance(SPEAK_QUEUE_MAX_HOLD_MS);
		expect(sent).toEqual(["one", "two"]);
	});

	it("clear drops held items and their timer", () => {
		queue.setUserTurnOpen(true);
		queue.enqueue("one");
		queue.clear();
		queue.setUserTurnOpen(false);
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
