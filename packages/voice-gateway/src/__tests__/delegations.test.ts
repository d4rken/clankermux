import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "../clock";
import { DelegationManager } from "../delegations";
import type { SpeakMode, VoiceEventMap } from "../protocol";
import { TranscriptWindow } from "../transcript";

type Emitted = { type: keyof VoiceEventMap; data: unknown };

let clock: FakeClock;
let transcripts: TranscriptWindow;
let emitted: Emitted[];
let notes: Array<{ backendId: string; text: string; mode: SpeakMode }>;
let ended: string[];
let manager: DelegationManager;
let ids: number;

function make(
	overrides: Partial<{ defaultDeadlineMs: number; maxOpen: number }> = {},
) {
	manager = new DelegationManager({
		clock,
		transcripts,
		emit: (type, data) => emitted.push({ type, data }),
		sendNote: ({ backendId, text, mode }) =>
			notes.push({ backendId, text, mode }),
		ended: (id) => ended.push(id),
		defaultDeadlineMs: overrides.defaultDeadlineMs ?? 10_000,
		maxDeadlineMs: 30_000,
		resultMaxChars: 1_600,
		maxOpen: overrides.maxOpen ?? 8,
		newId: () => `del_${++ids}`,
	});
}

beforeEach(() => {
	clock = new FakeClock();
	transcripts = new TranscriptWindow();
	emitted = [];
	notes = [];
	ended = [];
	ids = 0;
	make();
});

function requested() {
	return emitted
		.filter((e) => e.type === "delegation.requested")
		.map((e) => e.data as VoiceEventMap["delegation.requested"]);
}

function closed() {
	return emitted
		.filter((e) => e.type === "delegation.closed")
		.map((e) => e.data as VoiceEventMap["delegation.closed"]);
}

function userTurn(id: string, text: string) {
	transcripts.started(id, "user", text);
	transcripts.done(id, "user", text);
	manager.onTurnDone(id);
}

describe("TranscriptWindow", () => {
	it("tracks roles and completion", () => {
		transcripts.started("t1", "user", " Hello");
		expect(transcripts.delta("t1", ", there")).toBe("user");
		expect(transcripts.delta("unknown", "x")).toBeNull();
		expect(transcripts.isDone("t1")).toBe(false);
		transcripts.done("t1", "user", " Hello, there");
		expect(transcripts.isDone("t1")).toBe(true);
	});

	it("keeps the newest 8 segments within 2000 characters, oldest dropped first", () => {
		for (let i = 1; i <= 10; i++) {
			transcripts.done(`t${i}`, i % 2 ? "user" : "assistant", `segment ${i}`);
		}
		const context = transcripts.take();
		expect(context.map((s) => s.turn_id)).toEqual([
			"t3",
			"t4",
			"t5",
			"t6",
			"t7",
			"t8",
			"t9",
			"t10",
		]);
		expect(transcripts.take()).toEqual([]);

		transcripts.done("a", "user", "x".repeat(1500));
		transcripts.done("b", "assistant", "y".repeat(600));
		expect(transcripts.take().map((s) => s.turn_id)).toEqual(["b"]);

		transcripts.done("c", "user", "z".repeat(2500));
		const [only] = transcripts.take();
		expect(only?.text).toHaveLength(2000);
	});

	it("adds an open turn's partial text when asked to", () => {
		transcripts.done("a1", "assistant", "Hi.");
		transcripts.started("u1", "user", " Please check");
		transcripts.delta("u1", " the build");
		expect(transcripts.take("u1")).toEqual([
			{ role: "assistant", turn_id: "a1", text: "Hi." },
			{ role: "user", turn_id: "u1", text: " Please check the build" },
		]);
	});
});

describe("DelegationManager", () => {
	it("emits at once when the triggering turn is already final", () => {
		transcripts.done("a0", "assistant", "Hello.");
		userTurn("u1", " Check the build.");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "Check the build.",
			turnId: "u1",
		});
		expect(requested()).toEqual([
			{
				delegation_id: "del_1",
				turn_id: "u1",
				task: "Check the build.",
				context: [
					{ role: "assistant", turn_id: "a0", text: "Hello." },
					{ role: "user", turn_id: "u1", text: " Check the build." },
				],
				transcript_complete: true,
				deadline_at: new Date(clock.now() + 10_000).toISOString(),
			},
		]);
	});

	it("waits up to 1.5 s for the turn's transcript.done", () => {
		transcripts.started("u1", "user", " Please");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "x",
			turnId: "u1",
		});
		clock.advance(600);
		expect(requested()).toEqual([]);
		transcripts.done("u1", "user", " Please check the build.");
		manager.onTurnDone("u1");
		expect(requested()[0]).toMatchObject({
			transcript_complete: true,
			context: [{ turn_id: "u1", text: " Please check the build." }],
		});
		clock.advance(5_000);
		expect(requested()).toHaveLength(1);
	});

	it("gives up after 1.5 s with transcript_complete false and the partial text", () => {
		transcripts.started("u1", "user", " Please");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "x",
			turnId: "u1",
		});
		clock.advance(1_499);
		expect(requested()).toEqual([]);
		clock.advance(1);
		expect(requested()[0]).toMatchObject({
			transcript_complete: false,
			context: [{ turn_id: "u1", text: " Please" }],
		});
	});

	it("starts each context window after the previous delegation", () => {
		userTurn("u1", "first");
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: "u1" });
		userTurn("u2", "second");
		manager.onBackendDelegation({ backendId: "i2", task: "b", turnId: "u2" });
		expect(requested().map((r) => r.context.map((s) => s.turn_id))).toEqual([
			["u1"],
			["u2"],
		]);
	});

	it("result: forwards the text on the mode's channel and closes completed", () => {
		userTurn("u1", "q");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		expect(
			manager.result({
				delegation_id: "del_1",
				status: "ok",
				text: "Build passed.",
				mode: "speak",
			}),
		).toEqual({ ok: true });
		expect(notes).toEqual([
			{ backendId: "item_1", text: "Build passed.", mode: "speak" },
		]);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "completed" },
		]);
		expect(
			manager.result({
				delegation_id: "del_1",
				status: "ok",
				text: "again",
				mode: "speak",
			}),
		).toMatchObject({ ok: false, code: "delegation_closed" });
		expect(
			manager.progress({ delegation_id: "del_1", text: "x", mode: "silent" }),
		).toMatchObject({ ok: false, code: "delegation_closed" });
		expect(closed()).toHaveLength(1);
	});

	it("result with status error tells the model the task failed", () => {
		userTurn("u1", "q");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		manager.result({
			delegation_id: "del_1",
			status: "error",
			text: "the CI server is down",
			mode: "speak",
		});
		expect(notes[0]?.text).toBe(
			"The delegated task failed: the CI server is down",
		);
	});

	it("rejects an oversized result and keeps the delegation open", () => {
		userTurn("u1", "q");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		expect(
			manager.result({
				delegation_id: "del_1",
				status: "ok",
				text: "x".repeat(1601),
				mode: "speak",
			}),
		).toMatchObject({ ok: false, code: "result_too_large" });
		expect(closed()).toEqual([]);
		expect(manager.openViews()).toHaveLength(1);
	});

	it("rejects unknown ids and malformed commands", () => {
		expect(
			manager.result({
				delegation_id: "nope",
				status: "ok",
				text: "x",
				mode: "speak",
			}),
		).toMatchObject({ ok: false, code: "unknown_delegation" });
		userTurn("u1", "q");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		expect(
			manager.result({
				delegation_id: "del_1",
				status: "maybe",
				text: "x",
				mode: "speak",
			}),
		).toMatchObject({ ok: false, code: "invalid_request" });
		expect(
			manager.result({ delegation_id: "del_1", status: "ok", text: "x" }),
		).toMatchObject({ ok: false, code: "invalid_request" });
		expect(
			manager.progress({ delegation_id: "del_1", text: "x" }),
		).toMatchObject({
			ok: false,
			code: "invalid_request",
		});
		expect(manager.cancel({})).toMatchObject({
			ok: false,
			code: "invalid_request",
		});
	});

	it("times out at the deadline with a silent note, exactly once", () => {
		userTurn("u1", "q");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		clock.advance(9_999);
		expect(closed()).toEqual([]);
		clock.advance(1);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "timed_out" },
		]);
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({ backendId: "item_1", mode: "silent" });
		expect(
			manager.result({
				delegation_id: "del_1",
				status: "ok",
				text: "late",
				mode: "speak",
			}),
		).toMatchObject({ ok: false, code: "delegation_closed" });
	});

	it("progress extends the deadline up to max_deadline_ms and forwards text", () => {
		userTurn("u1", "q");
		const t0 = clock.now();
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		expect(
			manager.progress({
				delegation_id: "del_1",
				text: "Still checking.",
				mode: "speak",
				extend_deadline_ms: 15_000,
			}),
		).toEqual({ ok: true, deadlineAt: t0 + 25_000 });
		expect(notes).toEqual([
			{ backendId: "item_1", text: "Still checking.", mode: "speak" },
		]);
		expect(
			manager.progress({ delegation_id: "del_1", extend_deadline_ms: 60_000 }),
		).toEqual({ ok: true, deadlineAt: t0 + 30_000 });
		clock.advance(29_999);
		expect(closed()).toEqual([]);
		clock.advance(1);
		expect(closed()[0]?.outcome).toBe("timed_out");
	});

	it("cancel sends a silent note and closes cancelled", () => {
		userTurn("u1", "q");
		manager.onBackendDelegation({
			backendId: "item_1",
			task: "q",
			turnId: "u1",
		});
		expect(
			manager.cancel({
				delegation_id: "del_1",
				reason: "user changed their mind",
			}),
		).toEqual({
			ok: true,
		});
		expect(notes[0]).toMatchObject({ backendId: "item_1", mode: "silent" });
		expect(notes[0]?.text).toContain("user changed their mind");
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "cancelled" },
		]);
		clock.advance(60_000);
		expect(closed()).toHaveLength(1);
	});

	it("closeAll ends every open delegation with session_lost and drops unannounced ones", () => {
		userTurn("u1", "a");
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: "u1" });
		userTurn("u2", "b");
		manager.onBackendDelegation({ backendId: "i2", task: "b", turnId: "u2" });
		manager.result({
			delegation_id: "del_2",
			status: "ok",
			text: "done",
			mode: "speak",
		});
		transcripts.started("u3", "user", "c");
		manager.onBackendDelegation({ backendId: "i3", task: "c", turnId: "u3" });
		manager.closeAll();
		expect(closed()).toEqual([
			{ delegation_id: "del_2", outcome: "completed" },
			{ delegation_id: "del_1", outcome: "session_lost" },
		]);
		clock.advance(60_000);
		expect(requested()).toHaveLength(2);
		expect(manager.requestedCount).toBe(2);
	});

	it("reports every outcome to ended() before its delegation.closed", () => {
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: null });
		manager.cancel({ delegation_id: "del_1" });
		expect(ended).toEqual(["del_1"]);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "cancelled" },
		]);
	});

	it("holds delegations beyond maxOpen and announces them as slots free", () => {
		make({ maxOpen: 1 });
		userTurn("u1", "first words");
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: "u1" });
		manager.onBackendDelegation({ backendId: "i2", task: "b", turnId: "u1" });
		expect(requested().map((r) => r.task)).toEqual(["a"]);
		// Commands for a held delegation find nothing: its id is not public yet.
		expect(manager.progress({ delegation_id: "del_2" })).toMatchObject({
			ok: false,
			code: "unknown_delegation",
		});
		manager.result({
			delegation_id: "del_1",
			status: "ok",
			text: "done",
			mode: "silent",
		});
		expect(requested().map((r) => r.task)).toEqual(["a", "b"]);
		expect(requested()[1]?.transcript_complete).toBe(true);
	});

	it("never announces a held delegation whose deadline passed in the same instant a slot freed", () => {
		make({ maxOpen: 2 });
		for (const backendId of ["i1", "i2", "i3"]) {
			manager.onBackendDelegation({ backendId, task: backendId, turnId: null });
		}
		expect(requested().map((r) => r.task)).toEqual(["i1", "i2"]);
		// All three expire at 10 s; del_1's timer runs first and frees a slot.
		clock.advance(10_000);
		expect(requested().map((r) => r.task)).toEqual(["i1", "i2"]);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "timed_out" },
			{ delegation_id: "del_3", outcome: "timed_out" },
			{ delegation_id: "del_2", outcome: "timed_out" },
		]);
		expect(notes.map((n) => n.backendId)).toEqual(["i1", "i3", "i2"]);
		expect(clock.pending).toBe(0);
	});

	it("runs a delegation's deadline and extension cap from when the model made it, not from its transcript", () => {
		transcripts.started("u1", "user", " Please");
		const madeAt = clock.now();
		manager.onBackendDelegation({ backendId: "i1", task: "x", turnId: "u1" });
		clock.advance(1_500);
		const [announced] = requested();
		expect(announced?.deadline_at).toBe(
			new Date(madeAt + 10_000).toISOString(),
		);
		const extended = manager.progress({
			delegation_id: "del_1",
			extend_deadline_ms: 60_000,
		});
		expect(extended).toEqual({ ok: true, deadlineAt: madeAt + 30_000 });
		clock.advance(30_000 - 1_500 - 1);
		expect(closed()).toEqual([]);
		clock.advance(1);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "timed_out" },
		]);
	});

	it("a held delegation whose transcript took the full wait times out from when the model made it", () => {
		make({ maxOpen: 1 });
		const madeAt = clock.now();
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: null });
		transcripts.started("u2", "user", " And");
		manager.onBackendDelegation({ backendId: "i2", task: "b", turnId: "u2" });
		clock.advance(1_500);
		expect(requested().map((r) => r.task)).toEqual(["a"]);
		manager.progress({ delegation_id: "del_1", extend_deadline_ms: 20_000 });
		// del_2 was made at madeAt, so it is out of time at madeAt + 10 s while still held.
		clock.advance(10_000 - 1_500);
		expect(closed()).toEqual([
			{ delegation_id: "del_2", outcome: "timed_out" },
		]);
		manager.result({
			delegation_id: "del_1",
			status: "ok",
			text: "done",
			mode: "silent",
		});
		expect(requested().map((r) => r.task)).toEqual(["a"]);
		expect(clock.now()).toBe(madeAt + 10_000);
	});

	it("a deadline shorter than the transcript wait times out at the deadline, unannounced", () => {
		make({ defaultDeadlineMs: 500 });
		transcripts.started("u1", "user", " Please");
		const madeAt = clock.now();
		manager.onBackendDelegation({ backendId: "i1", task: "x", turnId: "u1" });
		clock.advance(499);
		expect(closed()).toEqual([]);
		expect(notes).toEqual([]);
		clock.advance(1);
		expect(clock.now()).toBe(madeAt + 500);
		expect(requested()).toEqual([]);
		expect(notes).toEqual([
			expect.objectContaining({ backendId: "i1", mode: "silent" }),
		]);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "timed_out" },
		]);
		clock.advance(5_000);
		expect(requested()).toEqual([]);
		expect(notes).toHaveLength(1);
		expect(closed()).toHaveLength(1);
		expect(clock.pending).toBe(0);
	});

	describe("a command that arrives after the deadline, before its timer runs", () => {
		function announcedThenLate() {
			manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: null });
			expect(requested()).toHaveLength(1);
			clock.jump(10_000);
		}

		function expectTimedOutOnce() {
			expect(closed()).toEqual([
				{ delegation_id: "del_1", outcome: "timed_out" },
			]);
			expect(ended).toEqual(["del_1"]);
			expect(notes).toEqual([
				expect.objectContaining({ backendId: "i1", mode: "silent" }),
			]);
			clock.advance(60_000);
			expect(closed()).toHaveLength(1);
			expect(notes).toHaveLength(1);
			expect(clock.pending).toBe(0);
		}

		it("a result is refused and the delegation times out", () => {
			announcedThenLate();
			expect(
				manager.result({
					delegation_id: "del_1",
					status: "ok",
					text: "late",
					mode: "speak",
				}),
			).toMatchObject({ ok: false, code: "delegation_closed" });
			expectTimedOutOnce();
		});

		it("a cancel is refused and the delegation times out", () => {
			announcedThenLate();
			expect(manager.cancel({ delegation_id: "del_1" })).toMatchObject({
				ok: false,
				code: "delegation_closed",
			});
			expectTimedOutOnce();
		});

		it("a progress extension cannot revive it", () => {
			announcedThenLate();
			expect(
				manager.progress({
					delegation_id: "del_1",
					text: "Still going.",
					mode: "speak",
					extend_deadline_ms: 5_000,
				}),
			).toMatchObject({ ok: false, code: "delegation_closed" });
			expect(manager.openViews()).toEqual([]);
			expectTimedOutOnce();
		});
	});

	it("closeAll closes held delegations session_lost and announces none of them", () => {
		make({ maxOpen: 1 });
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: null });
		manager.onBackendDelegation({ backendId: "i2", task: "b", turnId: null });
		manager.closeAll();
		expect(requested()).toHaveLength(1);
		expect(closed()).toEqual([
			{ delegation_id: "del_1", outcome: "session_lost" },
			{ delegation_id: "del_2", outcome: "session_lost" },
		]);
		manager.onBackendDelegation({ backendId: "i3", task: "c", turnId: null });
		expect(requested()).toHaveLength(1);
	});

	it("lists open delegations for the snapshot", () => {
		userTurn("u1", "a");
		manager.onBackendDelegation({ backendId: "i1", task: "a", turnId: "u1" });
		expect(manager.openViews()).toEqual([
			{
				delegation_id: "del_1",
				turn_id: "u1",
				task: "a",
				deadline_at: new Date(clock.now() + 10_000).toISOString(),
			},
		]);
	});
});
