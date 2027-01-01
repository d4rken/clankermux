import { describe, expect, it } from "bun:test";
import { translateGptLiveEvent } from "../backends/gpt-live/translate";
import { GATEWAY_BOUNDS, type VoiceRole } from "../protocol";
import { SPEAK_HOLD_INACTIVITY_MS } from "../speak-queue";
import {
	BASE_URL,
	createBody,
	FakeSocket,
	harness,
	type LiveSession,
	liveSession,
	settle,
} from "./helpers";
import { fixtureEvents } from "./mock-gpt-live";

describe("control channel", () => {
	it("starts a fresh attach with session.state and numbers events from 1 without gaps", async () => {
		const s = await liveSession();
		const events = s.socket.events;
		expect(events[0]?.type).toBe("session.state");
		expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
		for (const e of events) {
			expect(e.session_id).toBe(s.id);
			expect(e.event_id).toStartWith("ev_");
			expect(new Date(e.ts).toISOString()).toBe(e.ts);
		}
		expect(new Set(events.map((e) => e.event_id)).size).toBe(events.length);
	});

	it("reports the backend's model in session.started and the snapshot", async () => {
		const h = harness();
		const created = await h.registry.createSession({
			apiKeyId: "key-1",
			body: createBody(),
			baseUrl: BASE_URL,
		});
		if (!created.ok) throw new Error("create failed");
		const id = created.value.session_id;
		const socket = new FakeSocket();
		h.registry.attachController(id, "key-1", socket);
		const snap = () => {
			const r = h.registry.getSnapshot(id, "key-1");
			if (!r.ok) throw new Error("snapshot failed");
			return r.value;
		};
		expect(snap().model).toBeNull();
		await h.registry.offer(id, { kind: "api_key", apiKeyId: "key-1" }, "v=0");
		await settle();
		h.backend.upstream.signal({
			kind: "started",
			expiresAt: null,
			model: "gpt-live-1",
		});
		expect(socket.of("session.started")[0]?.model).toBe("gpt-live-1");
		expect(snap().model).toBe("gpt-live-1");
	});

	it("announces session.started with the data policy and the earlier hard end", async () => {
		const s = await liveSession(harness(), { max_duration_s: 600 });
		const [started] = s.socket.of("session.started");
		expect(started).toMatchObject({
			backend: "gpt-live",
			model: null,
			data_policy: { training: "off", basis: "voice_pool_opt_in" },
			voice: null,
			expires_at: new Date(s.clock.now() + 600_000).toISOString(),
		});
		expect(started?.capabilities.max_open_delegations).toBe(2);
		expect(started?.limits.max_duration_s).toBe(600);
	});

	it("answers every controller message with exactly one ack", async () => {
		const s = await liveSession();
		s.send("session.keepalive", {}, "k1");
		s.send("session.keepalive", {}, "k1");
		s.attachment.message("not json");
		s.attachment.message(JSON.stringify({ type: "session.keepalive" }));
		s.send("speech.say", { speech_id: "s1", text: "hi" }, "say");
		s.send("response.cancel", {}, "cancel");
		s.send("session.update", { instructions: "x" }, "update");
		s.send("brand.new", {}, "new");
		expect(s.socket.of("ack")).toEqual([
			{ client_event_id: "k1", status: "accepted" },
			{ client_event_id: "k1", status: "duplicate" },
			{
				client_event_id: null,
				status: "rejected",
				error: { code: "invalid_request", message: "not valid JSON" },
			},
			{
				client_event_id: null,
				status: "rejected",
				error: {
					code: "invalid_request",
					message: "client_event_id must be a string of 1-200 characters",
				},
			},
			{
				client_event_id: "say",
				status: "rejected",
				error: {
					code: "capability_unavailable",
					message: "the backend lacks verbatim_speech",
				},
			},
			{
				client_event_id: "cancel",
				status: "rejected",
				error: {
					code: "capability_unavailable",
					message: "the backend lacks response_cancel",
				},
			},
			{
				client_event_id: "update",
				status: "rejected",
				error: {
					code: "capability_unavailable",
					message: "the backend lacks mutable_instructions",
				},
			},
			{
				client_event_id: "new",
				status: "rejected",
				error: {
					code: "unknown_command",
					message: "unknown command type brand.new",
				},
			},
		]);
	});

	it("rejects upstream commands before the call is live", async () => {
		const h = harness();
		const created = await h.registry.createSession({
			apiKeyId: "key-1",
			body: createBody(),
			baseUrl: BASE_URL,
		});
		if (!created.ok) throw new Error("create failed");
		const socket = new FakeSocket();
		const att = h.registry.attachController(
			created.value.session_id,
			"key-1",
			socket,
		);
		att?.message(JSON.stringify({ type: "input.mute", client_event_id: "m" }));
		expect(socket.of("ack")[0]).toMatchObject({
			status: "rejected",
			error: { code: "not_connected" },
		});
	});

	it("replays from resume_from_seq and closes 4010 when the events are gone", async () => {
		const s = await liveSession();
		s.attachment.closed();
		const lastSeen = s.socket.events.at(-1)?.seq ?? 0;
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "t1",
			role: "user",
			text: " Hi",
		});
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "t1",
			role: "user",
			text: " Hi",
		});

		const resumed = new FakeSocket();
		expect(
			s.registry.attachController(s.id, "key-1", resumed, lastSeen),
		).not.toBeNull();
		expect(resumed.types()).toEqual([
			"transcript.delta",
			"transcript.done",
			"turn.done",
		]);
		expect(resumed.events[0]?.seq).toBe(lastSeen + 1);

		s.clock.advance(121_000);
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "t2",
			role: "user",
			text: " Again",
		});
		const late = new FakeSocket();
		expect(
			s.registry.attachController(s.id, "key-1", late, lastSeen),
		).toBeNull();
		expect(late.closed).toEqual({ code: 4010, reason: "resume_gap" });
		// The live controller is untouched by a failed resume.
		expect(resumed.closed).toBeNull();
	});

	it("supersedes an older attach with 4001 and ignores its frames", async () => {
		const s = await liveSession();
		const newer = new FakeSocket();
		const att = s.registry.attachController(s.id, "key-1", newer);
		expect(s.socket.closed).toEqual({ code: 4001, reason: "superseded" });
		expect(newer.types()[0]).toBe("session.state");
		s.send("session.keepalive", {}, "old");
		expect(newer.of("ack")).toEqual([]);
		att?.message(
			JSON.stringify({ type: "session.keepalive", client_event_id: "new" }),
		);
		expect(newer.of("ack")).toEqual([
			{ client_event_id: "new", status: "accepted" },
		]);
		// The superseded socket's close no longer starts the grace timer.
		s.attachment.closed();
		s.clock.advance(31_000);
		expect(newer.of("session.closed")).toEqual([]);
	});

	it("gives a new session until setup_timeout_s for its first attach, even with no grace", async () => {
		const h = harness();
		const created = await h.registry.createSession({
			apiKeyId: "key-1",
			body: createBody({ controller_grace_s: 0 }),
			baseUrl: BASE_URL,
		});
		if (!created.ok) throw new Error("create failed");
		h.clock.advance(1_000);
		const socket = new FakeSocket();
		const att = h.registry.attachController(
			created.value.session_id,
			"key-1",
			socket,
		);
		expect(socket.types()).toEqual(["session.state"]);
		await h.registry.offer(
			created.value.session_id,
			{ kind: "api_key", apiKeyId: "key-1" },
			"v=0\r\noffer",
		);
		att?.closed();
		h.clock.advance(0);
		await settle();
		const again = new FakeSocket();
		h.registry.attachController(created.value.session_id, "key-1", again, 0);
		expect(again.of("session.closed")[0]?.reason).toBe("controller_lost");
	});

	it("closes with controller_lost after controller_grace_s, unless the controller returns", async () => {
		const s = await liveSession(harness(), { controller_grace_s: 10 });
		s.attachment.closed();
		s.clock.advance(9_000);
		const back = new FakeSocket();
		const att = s.registry.attachController(
			s.id,
			"key-1",
			back,
			s.socket.events.at(-1)?.seq,
		);
		s.clock.advance(60_000);
		expect(back.of("session.closed")).toEqual([]);

		att?.closed();
		s.clock.advance(10_000);
		await settle();
		const again = new FakeSocket();
		s.registry.attachController(s.id, "key-1", again, 0);
		expect(again.of("session.closed")[0]?.reason).toBe("controller_lost");
		expect(s.upstream.ops).toContainEqual({ op: "close" });
	});
});

describe("transcripts and delegations", () => {
	it("turns backend turns into transcript.delta, transcript.done and turn.done", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "t1",
			role: "user",
			text: " Hello",
		});
		s.upstream.signal({ kind: "turn.delta", turnId: "t1", text: ", there" });
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "t1",
			role: "user",
			text: " Hello, there",
		});
		expect(s.socket.events.slice(-4).map((e) => [e.type, e.data])).toEqual([
			[
				"transcript.delta",
				{ role: "user", turn_id: "t1", segment_id: "t1", text: " Hello" },
			],
			[
				"transcript.delta",
				{ role: "user", turn_id: "t1", segment_id: "t1", text: ", there" },
			],
			[
				"transcript.done",
				{
					role: "user",
					turn_id: "t1",
					segment_id: "t1",
					text: " Hello, there",
					heard: "unknown",
				},
			],
			[
				"turn.done",
				{
					turn_id: "t1",
					role: "user",
					text: " Hello, there",
					interrupted: false,
				},
			],
		]);
	});

	it("runs a delegation from request to result", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Please",
		});
		s.upstream.signal({
			kind: "delegation",
			backendId: "item_1",
			task: "Please check the build logs.",
			turnId: "u1",
		});
		s.clock.advance(600);
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Please check the build logs.",
		});
		const [requested] = s.socket.of("delegation.requested");
		expect(requested).toMatchObject({
			turn_id: "u1",
			task: "Please check the build logs.",
			transcript_complete: true,
			context: [
				{ role: "user", turn_id: "u1", text: " Please check the build logs." },
			],
		});
		const id = requested?.delegation_id as string;
		expect(s.snapshot().open_delegations).toHaveLength(1);

		s.send(
			"delegation.result",
			{ delegation_id: id, status: "ok", text: "It passed.", mode: "speak" },
			"r1",
		);
		expect(s.upstream.ops.at(-1)).toEqual({
			op: "delegation",
			id: "item_1",
			text: "It passed.",
			mode: "speak",
		});
		expect(s.socket.types().slice(-2)).toEqual(["ack", "delegation.closed"]);
		expect(s.socket.of("delegation.closed")).toEqual([
			{ delegation_id: id, outcome: "completed" },
		]);
		s.send(
			"delegation.result",
			{ delegation_id: id, status: "ok", text: "again", mode: "speak" },
			"r2",
		);
		expect(s.socket.of("ack").at(-1)).toMatchObject({
			client_event_id: "r2",
			status: "rejected",
			error: { code: "delegation_closed" },
		});
	});

	it("times out a delegation at its deadline with a silent note", async () => {
		const s = await liveSession(harness(), {
			delegation: { default_deadline_ms: 5_000 },
		});
		s.upstream.signal({
			kind: "delegation",
			backendId: "item_9",
			task: "x",
			turnId: null,
		});
		const [requested] = s.socket.of("delegation.requested");
		expect(requested?.transcript_complete).toBe(false);
		s.clock.advance(5_000);
		expect(s.socket.of("delegation.closed")).toEqual([
			{
				delegation_id: requested?.delegation_id as string,
				outcome: "timed_out",
			},
		]);
		expect(s.upstream.ops.at(-1)).toMatchObject({
			op: "delegation",
			id: "item_9",
			mode: "silent",
		});
	});

	it("a result after the deadline is rejected, then the delegation closes timed_out", async () => {
		const s = await liveSession(harness(), {
			delegation: { default_deadline_ms: 5_000 },
		});
		s.upstream.signal({
			kind: "delegation",
			backendId: "item_9",
			task: "x",
			turnId: null,
		});
		const id = s.socket.of("delegation.requested")[0]?.delegation_id as string;
		s.clock.jump(5_000);
		s.send(
			"delegation.result",
			{ delegation_id: id, status: "ok", text: "late", mode: "speak" },
			"r1",
		);
		expect(s.socket.types().slice(-2)).toEqual(["ack", "delegation.closed"]);
		expect(s.socket.of("ack").at(-1)).toMatchObject({
			client_event_id: "r1",
			status: "rejected",
			error: { code: "delegation_closed" },
		});
		expect(s.socket.of("delegation.closed")).toEqual([
			{ delegation_id: id, outcome: "timed_out" },
		]);
		const notes = () => s.upstream.ops.filter((op) => op.op === "delegation");
		expect(notes()).toEqual([
			expect.objectContaining({ id: "item_9", mode: "silent" }),
		]);
		s.clock.advance(1);
		expect(s.socket.of("delegation.closed")).toHaveLength(1);
		expect(notes()).toHaveLength(1);
	});

	it("closes open delegations with session_lost before session.closed", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "delegation",
			backendId: "item_1",
			task: "x",
			turnId: null,
		});
		await s.registry.closeSession(s.id, "key-1");
		expect(s.socket.types().slice(-2)).toEqual([
			"delegation.closed",
			"session.closed",
		]);
		expect(s.socket.of("delegation.closed")[0]?.outcome).toBe("session_lost");
	});
});

describe("speak queue and commands", () => {
	it("holds a spoken append while the user speaks and releases it after turn.done", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Wait",
		});
		s.send(
			"context.append",
			{ text: "Your build finished.", mode: "speak" },
			"a1",
		);
		s.send("context.append", { text: "And it passed.", mode: "speak" }, "a2");
		s.send(
			"context.append",
			{ text: "Background only.", mode: "silent" },
			"a3",
		);
		expect(s.upstream.ops).toEqual([
			{ op: "session", text: "Background only.", mode: "silent" },
		]);
		expect(s.socket.of("ack").map((a) => a.status)).toEqual([
			"accepted",
			"accepted",
			"accepted",
		]);
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Wait",
		});
		expect(s.upstream.ops.slice(1)).toEqual([
			{ op: "session", text: "Your build finished.", mode: "speak" },
			{ op: "session", text: "And it passed.", mode: "speak" },
		]);
	});

	it("releases a held append once the user's transcript goes quiet", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Wait",
		});
		s.send("context.append", { text: "Update.", mode: "speak" });
		s.clock.advance(SPEAK_HOLD_INACTIVITY_MS - 1);
		expect(s.upstream.ops).toEqual([]);
		s.clock.advance(1);
		expect(s.upstream.ops).toEqual([
			{ op: "session", text: "Update.", mode: "speak" },
		]);
	});

	it("keeps holding through a long user turn that is still producing text", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " So",
		});
		s.send("context.append", { text: "Update.", mode: "speak" });
		for (let i = 0; i < 10; i++) {
			s.clock.advance(2_000);
			s.upstream.signal({ kind: "turn.delta", turnId: "u1", text: " and" });
		}
		// 20 s into the turn: still held.
		expect(s.upstream.ops).toEqual([]);
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " So and",
		});
		expect(s.upstream.ops).toEqual([
			{ op: "session", text: "Update.", mode: "speak" },
		]);
	});

	it("a lost turn.done neither wedges the queue nor lets a late transcript re-hold it for good", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Hey",
		});
		s.send("context.append", { text: "One.", mode: "speak" });
		s.clock.advance(SPEAK_HOLD_INACTIVITY_MS);
		expect(s.upstream.ops).toEqual([
			{ op: "session", text: "One.", mode: "speak" },
		]);
		// The transcript was not final: delegations still see it as incomplete.
		s.upstream.signal({
			kind: "delegation",
			backendId: "item_1",
			task: "x",
			turnId: "u1",
		});
		s.clock.advance(1_500);
		expect(s.socket.of("delegation.requested")[0]?.transcript_complete).toBe(
			false,
		);
		// A late delta holds again, but only until it goes quiet.
		s.upstream.signal({ kind: "turn.delta", turnId: "u1", text: " there" });
		s.send("context.append", { text: "Two.", mode: "speak" });
		expect(s.upstream.ops).toHaveLength(1);
		s.clock.advance(SPEAK_HOLD_INACTIVITY_MS);
		expect(s.upstream.ops.at(-1)).toEqual({
			op: "session",
			text: "Two.",
			mode: "speak",
		});
		// A late turn.done for the stale turn changes nothing.
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Hey there",
		});
		s.send("context.append", { text: "Three.", mode: "speak" });
		expect(s.upstream.ops.at(-1)).toMatchObject({ text: "Three." });
	});

	it("a new user turn supersedes the hold of an earlier one", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " A",
		});
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u2",
			role: "user",
			text: " B",
		});
		s.send("context.append", { text: "Held.", mode: "speak" });
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " A",
		});
		expect(s.upstream.ops).toEqual([]);
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u2",
			role: "user",
			text: " B",
		});
		expect(s.upstream.ops).toEqual([
			{ op: "session", text: "Held.", mode: "speak" },
		]);
	});

	it("a late delta of a superseded user turn does not take the hold from the newer one", async () => {
		const s = await liveSession();
		for (const turnId of ["u1", "u2"]) {
			s.upstream.signal({
				kind: "turn.started",
				startMs: null,
				endMs: null,
				turnId,
				role: "user",
				text: " A",
			});
		}
		s.send("context.append", { text: "Held.", mode: "speak" });
		s.upstream.signal({ kind: "turn.delta", turnId: "u1", text: " late" });
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " A late",
		});
		// u2 is still the turn being spoken.
		expect(s.upstream.ops).toEqual([]);
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u2",
			role: "user",
			text: " A",
		});
		expect(s.upstream.ops).toEqual([
			{ op: "session", text: "Held.", mode: "speak" },
		]);
	});

	it("validates context.append", async () => {
		const s = await liveSession();
		s.send("context.append", { text: "x".repeat(1601), mode: "speak" }, "big");
		s.send("context.append", { text: "x", mode: "shout" }, "mode");
		expect(s.socket.of("ack").map((a) => a.error?.code)).toEqual([
			"context_too_large",
			"invalid_request",
		]);
	});

	it("maps mute and unmute to the backend and reports the confirmed state", async () => {
		const s = await liveSession();
		s.send("input.mute");
		expect(s.upstream.ops).toEqual([{ op: "mute", muted: true }]);
		expect(s.snapshot().input_muted).toBe(false);
		s.upstream.signal({ kind: "input.muted", muted: true });
		expect(s.snapshot().input_muted).toBe(true);
		s.send("input.unmute");
		expect(s.upstream.ops.at(-1)).toEqual({ op: "mute", muted: false });
	});

	it("session.close acks, asks the backend to close and ends with its final usage", async () => {
		const s = await liveSession();
		s.upstream.autoCloseSeconds = 42.5;
		s.send("session.close", { reason: "user hung up" }, "bye");
		await settle();
		expect(s.upstream.ops.at(-1)).toEqual({ op: "close" });
		const types = s.socket.types();
		expect(types.slice(-2)).toEqual(["ack", "session.closed"]);
		expect(s.socket.of("session.closed")[0]).toMatchObject({
			reason: "controller_closed",
			usage: { seconds: { total: 42.5 }, measured: "backend" },
		});
		expect(s.socket.closed).toEqual({ code: 1000, reason: "session closed" });
		expect(s.upstream.disconnected).toBe(true);
	});

	it("waits at most 5 s for the backend's final usage", async () => {
		const s = await liveSession();
		s.upstream.autoCloseSeconds = null;
		const closing = s.registry.closeSession(s.id, "key-1");
		await settle();
		expect(s.socket.of("session.closed")).toEqual([]);
		s.clock.advance(5_000);
		await closing;
		expect(s.socket.of("session.closed")[0]?.reason).toBe("controller_closed");
	});
});

describe("timers, usage and close mapping", () => {
	it("warns 60 s before the backend's expiry and ends with backend_expired", async () => {
		const s = await liveSession(harness(), {}, 600_000);
		s.clock.advance(539_999);
		expect(s.socket.of("session.expiring")).toEqual([]);
		s.clock.advance(1);
		expect(s.socket.of("session.expiring")).toEqual([
			{ time_left_s: 60, reason: "backend_expired" },
		]);
		s.clock.advance(60_000);
		await settle();
		expect(s.socket.of("session.closed")[0]?.reason).toBe("backend_expired");
	});

	it("ends with max_duration when that cap comes first", async () => {
		const s = await liveSession(harness(), { max_duration_s: 120 });
		s.clock.advance(60_000);
		expect(s.socket.of("session.expiring")).toEqual([
			{ time_left_s: 60, reason: "max_duration" },
		]);
		s.clock.advance(60_000);
		await settle();
		expect(s.socket.of("session.closed")[0]?.reason).toBe("max_duration");
	});

	it("closes on idle_timeout, reset by transcripts and commands", async () => {
		const s = await liveSession(harness(), { idle_timeout_s: 30 });
		s.clock.advance(20_000);
		s.upstream.signal({ kind: "transcript.activity" });
		s.clock.advance(20_000);
		s.send("session.keepalive");
		s.clock.advance(29_000);
		expect(s.socket.of("session.closed")).toEqual([]);
		s.clock.advance(1_000);
		await settle();
		expect(s.socket.of("session.closed")[0]?.reason).toBe("idle_timeout");
	});

	it("never idles out with idle_timeout_s 0", async () => {
		const s = await liveSession();
		s.clock.advance(3_000_000);
		expect(s.socket.of("session.closed")).toEqual([]);
	});

	it("emits cumulative usage at most once per 15 s, coalescing early updates", async () => {
		const s = await liveSession();
		s.upstream.signal({ kind: "usage", totalSeconds: 14.4, usageLimit: null });
		s.clock.advance(14_900);
		s.upstream.signal({ kind: "usage", totalSeconds: 29.3, usageLimit: null });
		expect(s.socket.of("usage")).toEqual([
			{ seconds: { total: 14.4 }, measured: "backend" },
		]);
		s.clock.advance(100);
		expect(s.socket.of("usage").at(-1)).toEqual({
			seconds: { total: 29.3 },
			measured: "backend",
		});
	});

	it("warns on a usage limit once and maps a quota close to quota_exhausted", async () => {
		const s = await liveSession();
		const limit = { status: "limited", resetSeconds: 600 };
		s.upstream.signal({ kind: "usage", totalSeconds: 10, usageLimit: limit });
		s.clock.advance(15_000);
		s.upstream.signal({ kind: "usage", totalSeconds: 25, usageLimit: limit });
		expect(s.socket.of("warning")).toEqual([
			{
				code: "usage_limit",
				message: "the backend reports a usage limit on this account",
				status: "limited",
				reset_seconds: 600,
			},
		]);
		s.upstream.signal({
			kind: "closed",
			reason: "quota",
			rawReason: "usage_limit",
			totalSeconds: 26,
		});
		await settle();
		expect(s.socket.of("session.closed")[0]).toMatchObject({
			reason: "quota_exhausted",
			usage: { seconds: { total: 26 } },
		});
		expect(s.upstream.ops).not.toContainEqual({ op: "close" });
	});

	it("maps backend closes: expired, unknown, and a drop without session.closed", async () => {
		const expired = await liveSession();
		expired.upstream.signal({
			kind: "closed",
			reason: "expired",
			rawReason: "expired",
			totalSeconds: 7200,
		});
		const unknown = await liveSession();
		unknown.upstream.signal({
			kind: "closed",
			reason: "other",
			rawReason: "weird",
			totalSeconds: null,
		});
		const dropped = await liveSession();
		dropped.upstream.handlers.onDisconnect({ code: 1006, reason: "" });
		await settle();
		expect(expired.socket.of("session.closed")[0]?.reason).toBe(
			"backend_expired",
		);
		expect(unknown.socket.of("session.closed")[0]?.reason).toBe(
			"backend_error",
		);
		expect(dropped.socket.of("session.closed")[0]?.reason).toBe(
			"backend_error",
		);
	});

	it("treats a drop after session.closed as normal", async () => {
		const s = await liveSession();
		s.send("session.close");
		await settle();
		s.upstream.handlers.onDisconnect({ code: 1006, reason: "" });
		await settle();
		expect(s.socket.of("session.closed")).toHaveLength(1);
		expect(s.socket.of("session.closed")[0]?.reason).toBe("controller_closed");
	});

	it("forwards backend errors as non-fatal error events", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "error",
			code: "invalid_value",
			message: "Invalid value",
		});
		expect(s.socket.of("error")).toEqual([
			{
				code: "backend_error",
				message: "invalid_value: Invalid value",
				fatal: false,
			},
		]);
	});

	it("emits nothing after session.closed", async () => {
		const s = await liveSession();
		await s.registry.closeSession(s.id, "key-1");
		const count = s.socket.frames.length;
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "t",
			role: "user",
			text: "late",
		});
		s.send("session.keepalive");
		expect(s.socket.frames.length).toBe(count);
		expect(s.socket.types().at(-1)).toBe("session.closed");
	});

	it("a fresh attach after the close replays the final session.closed", async () => {
		const s = await liveSession();
		await s.registry.closeSession(s.id, "key-1");
		const late = new FakeSocket();
		expect(s.registry.attachController(s.id, "key-1", late)).toBeNull();
		expect(late.types()).toEqual(["session.closed"]);
		expect(late.closed?.code).toBe(1000);
	});
});

describe("client_event_id idempotency", () => {
	it("still answers duplicate after more than 1024 intervening commands", async () => {
		const s = await liveSession();
		s.send("context.append", { text: "Once.", mode: "speak" }, "first");
		for (let i = 0; i < 1_500; i++) s.send("session.keepalive", {}, `k${i}`);
		s.send("context.append", { text: "Once.", mode: "speak" }, "first");
		expect(s.socket.of("ack").at(-1)).toEqual({
			client_event_id: "first",
			status: "duplicate",
		});
		expect(
			s.upstream.ops.filter((op) => op.op === "session" && op.text === "Once."),
		).toHaveLength(1);
	});

	it("a rejected command consumes its id: the corrected retry needs a fresh one", async () => {
		const s = await liveSession();
		s.send("context.append", { text: "x", mode: "shout" }, "c1");
		s.send("context.append", { text: "x", mode: "speak" }, "c1");
		s.send("context.append", { text: "x", mode: "speak" }, "c2");
		expect(
			s.socket.of("ack").map((a) => [a.client_event_id, a.status]),
		).toEqual([
			["c1", "rejected"],
			["c1", "duplicate"],
			["c2", "accepted"],
		]);
	});

	it("an envelope rejection consumes a usable id too", async () => {
		const s = await liveSession();
		s.attachment.message(
			JSON.stringify({
				type: "context.append",
				client_event_id: "e1",
				data: 7,
			}),
		);
		s.attachment.message(JSON.stringify({ client_event_id: "e2" }));
		s.send("context.append", { text: "x", mode: "speak" }, "e1");
		s.send("context.append", { text: "x", mode: "speak" }, "e2");
		s.send("context.append", { text: "x", mode: "speak" }, "e3");
		expect(
			s.socket.of("ack").map((a) => [a.client_event_id, a.status]),
		).toEqual([
			["e1", "rejected"],
			["e2", "rejected"],
			["e1", "duplicate"],
			["e2", "duplicate"],
			["e3", "accepted"],
		]);
		expect(s.upstream.ops).toHaveLength(1);
	});

	it("refuses new ids past the command budget but still accepts session.close", async () => {
		const s = await liveSession();
		for (let i = 0; i < GATEWAY_BOUNDS.commandBudget; i++) {
			s.send("session.keepalive", {}, `k${i}`);
		}
		s.send("session.keepalive", {}, "over");
		expect(s.socket.of("ack").at(-1)).toMatchObject({
			client_event_id: "over",
			status: "rejected",
			error: { code: "command_budget_exhausted" },
		});
		// A remembered id is still recognised.
		s.send("session.keepalive", {}, "k0");
		expect(s.socket.of("ack").at(-1)?.status).toBe("duplicate");
		s.send("session.close", {}, "bye");
		await settle();
		expect(s.socket.of("ack").at(-1)).toEqual({
			client_event_id: "bye",
			status: "accepted",
		});
		expect(s.socket.of("session.closed")[0]?.reason).toBe("controller_closed");
	});

	it("past the budget a malformed session.close is refused without using up its id", async () => {
		const s = await liveSession();
		for (let i = 0; i < GATEWAY_BOUNDS.commandBudget; i++) {
			s.send("session.keepalive", {}, `k${i}`);
		}
		s.attachment.message(
			JSON.stringify({
				type: "session.close",
				client_event_id: "bye",
				data: 7,
			}),
		);
		expect(s.socket.of("ack").at(-1)).toMatchObject({
			client_event_id: "bye",
			status: "rejected",
			error: { code: "command_budget_exhausted" },
		});
		expect(s.socket.of("session.closed")).toEqual([]);
		s.send("session.close", {}, "bye");
		await settle();
		expect(s.socket.of("ack").at(-1)).toEqual({
			client_event_id: "bye",
			status: "accepted",
		});
		expect(s.socket.of("session.closed")[0]?.reason).toBe("controller_closed");
	});
});

type Live = Awaited<ReturnType<typeof liveSession>>;

describe("spoken delegation updates", () => {
	async function withDelegation() {
		const s = await liveSession();
		s.upstream.signal({
			kind: "delegation",
			backendId: "item_1",
			task: "x",
			turnId: null,
		});
		const id = s.socket.of("delegation.requested")[0]?.delegation_id as string;
		// The user is speaking from here on, so spoken items wait.
		s.upstream.signal({
			kind: "turn.started",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Hm",
		});
		return { s, id };
	}

	function endUserTurn(s: Live) {
		s.upstream.signal({
			kind: "turn.done",
			startMs: null,
			endMs: null,
			turnId: "u1",
			role: "user",
			text: " Hm",
		});
	}

	it("queues spoken progress behind the user's turn, in order with spoken appends", async () => {
		const { s, id } = await withDelegation();
		s.send("delegation.progress", {
			delegation_id: id,
			text: "Halfway.",
			mode: "speak",
		});
		s.send("context.append", { text: "Also this.", mode: "speak" });
		s.send("delegation.progress", {
			delegation_id: id,
			text: "Quietly.",
			mode: "silent",
		});
		expect(s.upstream.ops).toEqual([
			{ op: "delegation", id: "item_1", text: "Quietly.", mode: "silent" },
		]);
		endUserTurn(s);
		expect(s.upstream.ops.slice(1)).toEqual([
			{ op: "delegation", id: "item_1", text: "Halfway.", mode: "speak" },
			{ op: "session", text: "Also this.", mode: "speak" },
		]);
	});

	const endings: Array<[string, (s: Live, id: string) => void]> = [
		[
			"cancellation",
			(s, id) => s.send("delegation.cancel", { delegation_id: id }),
		],
		[
			"timeout",
			(s) => {
				// Speech keeps the hold alive across the deadline.
				for (let t = 0; t < 10_000; t += 2_000) {
					s.clock.advance(2_000);
					s.upstream.signal({ kind: "turn.delta", turnId: "u1", text: "." });
				}
			},
		],
		[
			"a silent result",
			(s, id) =>
				s.send("delegation.result", {
					delegation_id: id,
					status: "ok",
					text: "Done.",
					mode: "silent",
				}),
		],
	];
	for (const [how, end] of endings) {
		it(`drops queued spoken progress on ${how}`, async () => {
			const { s, id } = await withDelegation();
			s.send("delegation.progress", {
				delegation_id: id,
				text: "Still working.",
				mode: "speak",
			});
			end(s, id);
			expect(s.socket.of("delegation.closed")).toHaveLength(1);
			endUserTurn(s);
			expect(
				s.upstream.ops.some(
					(op) => "text" in op && op.text === "Still working.",
				),
			).toBe(false);
		});
	}

	it("keeps an accepted spoken result queued after its delegation.closed", async () => {
		const { s, id } = await withDelegation();
		s.send("delegation.progress", {
			delegation_id: id,
			text: "Almost.",
			mode: "speak",
		});
		s.send(
			"delegation.result",
			{ delegation_id: id, status: "ok", text: "It passed.", mode: "speak" },
			"r1",
		);
		expect(s.socket.of("ack").at(-1)).toEqual({
			client_event_id: "r1",
			status: "accepted",
		});
		expect(s.socket.of("delegation.closed")[0]?.outcome).toBe("completed");
		expect(s.upstream.ops).toEqual([]);
		endUserTurn(s);
		expect(s.upstream.ops).toEqual([
			{ op: "delegation", id: "item_1", text: "It passed.", mode: "speak" },
		]);
	});

	it("drops everything queued when the session closes", async () => {
		const { s, id } = await withDelegation();
		s.send("delegation.result", {
			delegation_id: id,
			status: "ok",
			text: "It passed.",
			mode: "speak",
		});
		await s.registry.closeSession(s.id, "key-1");
		expect(s.upstream.ops).toEqual([{ op: "close" }]);
	});
});

describe("max_open_delegations", () => {
	function delegate(s: Live, n: number) {
		s.upstream.signal({
			kind: "delegation",
			backendId: `item_${n}`,
			task: `task ${n}`,
			turnId: null,
		});
	}

	it("holds a third delegation unannounced until a slot frees", async () => {
		const s = await liveSession();
		delegate(s, 1);
		delegate(s, 2);
		s.clock.advance(1_000);
		delegate(s, 3);
		const announced = () => s.socket.of("delegation.requested");
		expect(announced().map((r) => r.task)).toEqual(["task 1", "task 2"]);
		expect(s.snapshot().open_delegations).toHaveLength(2);
		s.clock.advance(2_000);
		s.send("delegation.result", {
			delegation_id: announced()[0]?.delegation_id,
			status: "ok",
			text: "one",
			mode: "silent",
		});
		expect(announced().map((r) => r.task)).toEqual([
			"task 1",
			"task 2",
			"task 3",
		]);
		// Its deadline ran from when it arrived, not from the release.
		expect(announced()[2]?.deadline_at).toBe(
			new Date(s.clock.now() + 8_000).toISOString(),
		);
		expect(s.socket.types().slice(-3)).toEqual([
			"ack",
			"delegation.closed",
			"delegation.requested",
		]);
	});

	it("times a held delegation out without announcing it", async () => {
		const s = await liveSession();
		delegate(s, 1);
		delegate(s, 2);
		s.clock.advance(1_000);
		delegate(s, 3);
		for (const requested of s.socket.of("delegation.requested")) {
			s.send("delegation.progress", {
				delegation_id: requested.delegation_id,
				extend_deadline_ms: 20_000,
			});
		}
		s.clock.advance(10_000);
		expect(s.socket.of("delegation.requested")).toHaveLength(2);
		const closed = s.socket.of("delegation.closed");
		expect(closed).toHaveLength(1);
		expect(closed[0]?.outcome).toBe("timed_out");
		expect(s.upstream.ops.at(-1)).toMatchObject({
			op: "delegation",
			id: "item_3",
			mode: "silent",
		});
	});
});

describe("barge-in", () => {
	const WAIT = GATEWAY_BOUNDS.bargeInWaitMs;

	function start(
		s: LiveSession,
		turnId: string,
		role: VoiceRole,
		startMs: number | null,
	) {
		s.upstream.signal({
			kind: "turn.started",
			turnId,
			role,
			text: ` ${turnId}`,
			startMs,
			endMs: startMs === null ? null : startMs + 200,
		});
	}

	function done(
		s: LiveSession,
		turnId: string,
		role: VoiceRole,
		startMs: number | null,
		endMs: number | null,
	) {
		s.upstream.signal({
			kind: "turn.done",
			turnId,
			role,
			text: ` ${turnId}`,
			startMs,
			endMs,
		});
	}

	const turnDone = (s: LiveSession) =>
		s.socket.of("turn.done").map((t) => [t.turn_id, t.interrupted]);

	/** Timers a session closed without a held turn leaves behind. */
	async function pendingAfterPlainClose(): Promise<number> {
		const twin = await liveSession();
		await twin.registry.closeSession(twin.id, "key-1");
		return twin.clock.pending;
	}

	it("marks the assistant turn interrupted when the user's next turn started before it ended", async () => {
		const s = await liveSession();
		start(s, "a1", "assistant", 8_800);
		done(s, "a1", "assistant", 8_800, 25_000);
		expect(s.socket.of("turn.done")).toEqual([]);
		expect(s.socket.of("transcript.done")).toEqual([]);
		start(s, "u1", "user", 24_800);
		expect(turnDone(s)).toEqual([["a1", true]]);
	});

	it("emits the held turn before any event of the next turn", async () => {
		const s = await liveSession();
		start(s, "a1", "assistant", 8_800);
		const before = s.socket.events.length;
		done(s, "a1", "assistant", 8_800, 25_000);
		start(s, "u1", "user", 24_800);
		expect(
			s.socket.events
				.slice(before)
				.map((e) => [e.type, (e.data as { turn_id?: string }).turn_id]),
		).toEqual([
			["transcript.done", "a1"],
			["turn.done", "a1"],
			["transcript.delta", "u1"],
		]);
	});

	it("emits a natural end, not interrupted, 300 ms after the assistant turn ended", async () => {
		const s = await liveSession();
		start(s, "a1", "assistant", 7_600);
		done(s, "a1", "assistant", 7_600, 10_000);
		s.clock.advance(WAIT - 1);
		expect(turnDone(s)).toEqual([]);
		s.clock.advance(1);
		expect(turnDone(s)).toEqual([["a1", false]]);
		expect(s.socket.of("transcript.done")).toHaveLength(1);
		start(s, "u1", "user", 9_000);
		expect(turnDone(s)).toEqual([["a1", false]]);
	});

	it("bounds the wait by elapsed time when the timer has not run yet", async () => {
		const late = await liveSession();
		done(late, "a1", "assistant", 8_800, 25_000);
		late.clock.jump(WAIT + 1);
		start(late, "u1", "user", 24_800);
		expect(turnDone(late)).toEqual([["a1", false]]);

		const inTime = await liveSession();
		done(inTime, "a1", "assistant", 8_800, 25_000);
		inTime.clock.jump(WAIT - 1);
		start(inTime, "u1", "user", 24_800);
		expect(turnDone(inTime)).toEqual([["a1", true]]);
	});

	for (const order of ["while detached", "after the resume"] as const) {
		it(`delivers a held turn once to a controller that resumed over it, the user turn arriving ${order}`, async () => {
			const s = await liveSession();
			done(s, "a1", "assistant", 8_800, 25_000);
			const lastSeen = s.socket.events.at(-1)?.seq ?? 0;
			s.attachment.closed();
			const resumed = new FakeSocket();
			if (order === "while detached") start(s, "u1", "user", 24_800);
			expect(
				s.registry.attachController(s.id, "key-1", resumed, lastSeen),
			).not.toBeNull();
			if (order === "after the resume") start(s, "u1", "user", 24_800);
			s.clock.advance(WAIT);
			const events = resumed.events.filter((e) => e.type !== "session.state");
			expect(
				events.map((e) => [e.type, (e.data as { turn_id?: string }).turn_id]),
			).toEqual([
				["transcript.done", "a1"],
				["turn.done", "a1"],
				["transcript.delta", "u1"],
			]);
			expect(resumed.of("turn.done")).toMatchObject([{ interrupted: true }]);
			expect(events.map((e) => e.seq)).toEqual(
				events.map((_, i) => lastSeen + 1 + i),
			);
		});
	}

	it("does not count a user turn that starts exactly when the assistant turn ended", async () => {
		const s = await liveSession();
		start(s, "a1", "assistant", 8_800);
		done(s, "a1", "assistant", 8_800, 25_000);
		start(s, "u1", "user", 25_000);
		expect(turnDone(s)).toEqual([["a1", false]]);
	});

	it("releases the held turn, not interrupted, when another assistant turn starts", async () => {
		const s = await liveSession();
		start(s, "a1", "assistant", 600_000);
		done(s, "a1", "assistant", 600_000, 756_600);
		start(s, "a2", "assistant", 756_000);
		expect(turnDone(s)).toEqual([["a1", false]]);
		expect(s.socket.types().slice(-3)).toEqual([
			"transcript.done",
			"turn.done",
			"transcript.delta",
		]);
	});

	it("holds one assistant turn at a time: a second turn.done releases the first", async () => {
		const s = await liveSession();
		done(s, "a1", "assistant", 1_000, 2_000);
		done(s, "a2", "assistant", 3_000, 4_000);
		expect(turnDone(s)).toEqual([["a1", false]]);
		start(s, "u1", "user", 3_800);
		expect(turnDone(s)).toEqual([
			["a1", false],
			["a2", true],
		]);
	});

	it("never holds a user turn.done", async () => {
		const s = await liveSession();
		start(s, "u1", "user", 2_800);
		done(s, "u1", "user", 2_800, 7_800);
		expect(turnDone(s)).toEqual([["u1", false]]);
	});

	it("does not hold a turn the backend put on no timeline", async () => {
		const s = await liveSession();
		start(s, "a1", "assistant", null);
		done(s, "a1", "assistant", null, null);
		expect(turnDone(s)).toEqual([["a1", false]]);
	});

	it("keeps the hold across usage and transcript activity", async () => {
		const s = await liveSession();
		done(s, "a1", "assistant", 8_800, 25_000);
		s.upstream.signal({ kind: "transcript.activity" });
		s.upstream.signal({ kind: "usage", totalSeconds: 14, usageLimit: null });
		expect(turnDone(s)).toEqual([]);
		start(s, "u1", "user", 24_800);
		expect(turnDone(s)).toEqual([["a1", true]]);
	});

	it("releases a held turn, not interrupted, before session.closed and leaves no timer", async () => {
		const s = await liveSession();
		done(s, "a1", "assistant", 28_400, 30_200);
		await s.registry.closeSession(s.id, "key-1");
		expect(turnDone(s)).toEqual([["a1", false]]);
		expect(s.socket.types().slice(-3)).toEqual([
			"transcript.done",
			"turn.done",
			"session.closed",
		]);
		expect(s.clock.pending).toBe(await pendingAfterPlainClose());
	});

	it("does not hold a turn that ends while the session is closing", async () => {
		const s = await liveSession();
		s.upstream.autoCloseSeconds = null;
		const closing = s.registry.closeSession(s.id, "key-1");
		await settle();
		done(s, "a1", "assistant", 28_400, 30_200);
		expect(turnDone(s)).toEqual([["a1", false]]);
		s.clock.advance(5_000);
		await closing;
		expect(s.socket.types().at(-1)).toBe("session.closed");
		expect(s.clock.pending).toBe(await pendingAfterPlainClose());
	});

	describe("on the recorded calls", () => {
		async function replay(name: string) {
			const s = await liveSession();
			for (const event of fixtureEvents(name)) {
				const signal = translateGptLiveEvent(event);
				if (signal && signal.kind !== "started") s.upstream.signal(signal);
			}
			await settle();
			expect(s.socket.types().at(-1)).toBe("session.closed");
			return s.socket.of("turn.done");
		}

		const marks = (turns: Array<{ role: string; interrupted: boolean }>) =>
			turns.map((t) => [t.role, t.interrupted]);

		it("gpt-live-run1.jsonl has only natural ends", async () => {
			expect(marks(await replay("gpt-live-run1.jsonl"))).toEqual([
				["user", false],
				["assistant", false],
				["assistant", false],
				["user", false],
				["assistant", false],
			]);
		});

		it("gpt-live-run2.jsonl marks both barge-ins", async () => {
			const turns = await replay("gpt-live-run2.jsonl");
			expect(marks(turns)).toEqual([
				["user", false],
				["assistant", true],
				["user", false],
				["assistant", true],
				["user", false],
			]);
			expect(turns[1]?.text).toBe(" All right,");
			expect(turns[3]?.text).toBe(" You’re welcome.");
		});

		it("gpt-live-run3.jsonl marks the story the user cut off, not the answer after it", async () => {
			const turns = await replay("gpt-live-run3.jsonl");
			expect(marks(turns)).toEqual([
				["user", false],
				["assistant", true],
				["user", false],
				["assistant", false],
			]);
			expect(turns[1]?.text).toEndWith("sailors—");
		});
	});
});
