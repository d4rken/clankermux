import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BackendSignal } from "../backend";
import {
	contextAppendChunks,
	delegationContextAppendEvents,
	inputAudioEvent,
	SESSION_CLOSE_EVENT,
	sessionContextAppendEvents,
	translateGptLiveEvent,
} from "../backends/gpt-live/translate";

function fixture(name: string): unknown[] {
	return readFileSync(join(import.meta.dir, "fixtures", name), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

const run1 = fixture("gpt-live-run1.jsonl");
const run2 = fixture("gpt-live-run2.jsonl");
const run3 = fixture("gpt-live-run3.jsonl");

function signals(events: unknown[]): BackendSignal[] {
	return events
		.map(translateGptLiveEvent)
		.filter((s): s is BackendSignal => s !== null);
}

describe("the recorded calls' turn ordering", () => {
	// A delta names only its turn; the role comes from the turn.created before it.
	for (const [name, events] of [
		["gpt-live-run1.jsonl", run1],
		["gpt-live-run2.jsonl", run2],
		["gpt-live-run3.jsonl", run3],
	] as const) {
		it(`${name}: every turn.delta follows the turn.created of its turn`, () => {
			const roles = new Map<string, string>();
			const orphans: string[] = [];
			let userDeltas = 0;
			for (const [line, event] of events.entries()) {
				const e = event as {
					type?: string;
					turn?: { id?: string; role?: string };
					turn_id?: string;
				};
				if (e.type === "turn.created" && e.turn?.id && e.turn.role) {
					roles.set(e.turn.id, e.turn.role);
				} else if (e.type === "turn.delta") {
					const role = e.turn_id ? roles.get(e.turn_id) : undefined;
					if (role === undefined) orphans.push(`line ${line + 1}`);
					if (role === "user") userDeltas++;
				}
			}
			expect(orphans).toEqual([]);
			expect([...roles.values()]).toContain("user");
			expect(userDeltas).toBeGreaterThan(0);
		});
	}
});

describe("translateGptLiveEvent on the recorded first call", () => {
	const out = signals(run1);

	it("reports session.started with expires_at in epoch ms and no model", () => {
		expect(out[0]).toEqual({
			kind: "started",
			expiresAt: 1797588230 * 1000,
			model: null,
		});
	});

	it("drops both audio mirrors", () => {
		const audio = run1.filter((e) =>
			String((e as { type: string }).type).includes("audio."),
		);
		expect(audio.length).toBeGreaterThan(0);
		for (const event of audio) {
			const s = translateGptLiveEvent(event);
			expect(s === null || s.kind === "input.muted").toBe(true);
		}
	});

	it("rebuilds every turn's final text from turn.created plus its deltas", () => {
		const texts = new Map<string, string>();
		for (const s of out) {
			if (s.kind === "turn.started") texts.set(s.turnId, s.text);
			if (s.kind === "turn.delta")
				texts.set(s.turnId, (texts.get(s.turnId) ?? "") + s.text);
			if (s.kind === "turn.done") expect(texts.get(s.turnId)).toBe(s.text);
		}
		const done = out.filter((s) => s.kind === "turn.done");
		expect(done.map((s) => s.kind === "turn.done" && s.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("places turns on the audio timeline, and leaves it null when absent", () => {
		const [created] = out.filter((s) => s.kind === "turn.started");
		expect(created).toEqual({
			kind: "turn.started",
			turnId: "turn_EwNEQcIQxmFHuUQDxZ5cD",
			role: "user",
			text: " Hello",
			startMs: 2800,
			endMs: 3000,
		});
		const done = out.find(
			(s) => s.kind === "turn.done" && s.turnId === created?.turnId,
		);
		expect(done).toMatchObject({ startMs: 2800, endMs: 7800 });
		expect(
			translateGptLiveEvent({
				type: "turn.done",
				turn: { id: "t", role: "assistant", transcript: "Hi", end_ms: "9" },
			}),
		).toMatchObject({ startMs: null, endMs: null });
	});

	it("turns the raw transcript mirrors into activity only", () => {
		expect(
			translateGptLiveEvent({
				type: "input_transcript.added",
				item: { id: "item_1", type: "input_transcript", text: " Hello" },
			}),
		).toEqual({ kind: "transcript.activity" });
	});

	it("carries the delegation's task text and triggering user turn", () => {
		const delegation = out.find((s) => s.kind === "delegation");
		expect(delegation).toEqual({
			kind: "delegation",
			backendId: "item_EwNF2A37w7adnPsToYspg",
			task: "Please check the build logs for Project Alpha and tell me whether the last build failed",
			turnId: "turn_EwNExGEtQwiqAoWlxyOLU",
		});
	});

	it("reports cumulative usage in seconds and drops an all-null usage_limit", () => {
		const usage = out.filter((s) => s.kind === "usage");
		expect(usage[0]).toEqual({
			kind: "usage",
			totalSeconds: 13.8,
			usageLimit: null,
		});
	});

	it("keeps a usage_limit that names a status", () => {
		expect(
			translateGptLiveEvent({
				type: "session.usage.updated",
				usage: { audio_duration_ms: 1500 },
				usage_limit: { status: "limited", reset_seconds: 600 },
			}),
		).toEqual({
			kind: "usage",
			totalSeconds: 1.5,
			usageLimit: { status: "limited", resetSeconds: 600 },
		});
	});

	it("maps the upstream error event", () => {
		const error = out.find((s) => s.kind === "error");
		expect(error?.kind).toBe("error");
		if (error?.kind === "error") {
			expect(error.code).toBe("invalid_value");
			expect(error.message).toStartWith("Invalid value:");
		}
	});

	it("maps session.closed client_request with its final usage", () => {
		expect(out.at(-1)).toEqual({
			kind: "closed",
			reason: "client_request",
			rawReason: "client_request",
			totalSeconds: 94.6,
		});
	});

	it("classifies expired and unknown close reasons", () => {
		const closed = (reason: unknown) =>
			translateGptLiveEvent({ type: "session.closed", reason });
		expect(closed("expired")).toMatchObject({ reason: "expired" });
		expect(closed("something_new")).toMatchObject({
			reason: "other",
			rawReason: "something_new",
			totalSeconds: null,
		});
	});

	it("names quota and preemption only for a reason that says so", () => {
		const reason = (raw: unknown) =>
			(
				translateGptLiveEvent({ type: "session.closed", reason: raw }) as {
					reason: string;
				}
			).reason;
		expect(reason("usage_limit_reached")).toBe("quota");
		expect(reason("USAGE_LIMIT")).toBe("quota");
		expect(reason("insufficient_quota")).toBe("quota");
		expect(reason("preempted")).toBe("preempted");
		expect(reason("limit_maybe")).toBe("other");
		expect(reason(null)).toBe("other");
	});

	it("ignores context acks and unknown types", () => {
		expect(
			translateGptLiveEvent({
				type: "session.context.appended",
				start_ms: 1,
				end_ms: 2,
			}),
		).toBeNull();
		expect(translateGptLiveEvent({ type: "brand.new.event" })).toBeNull();
		expect(translateGptLiveEvent("not an object")).toBeNull();
	});
});

describe("translateGptLiveEvent on the recorded second call", () => {
	const out = signals(run2);

	it("sees two delegations, the second created while the first was open", () => {
		const delegations = out.filter((s) => s.kind === "delegation");
		expect(delegations.map((d) => d.kind === "delegation" && d.task)).toEqual([
			"Please check the build logs for Project Alpha.",
			"Also check the open issues for Project Beta.",
		]);
	});

	it("maps input_audio.paused and resumed", () => {
		expect(out.filter((s) => s.kind === "input.muted")).toEqual([
			{ kind: "input.muted", muted: true },
			{ kind: "input.muted", muted: false },
		]);
	});
});

describe("translateGptLiveEvent on the recorded barge-in call", () => {
	const out = signals(run3);

	it("ends the cut-off assistant turn after the user's interruption began", () => {
		const turns = out.filter(
			(s) => s.kind === "turn.started" || s.kind === "turn.done",
		);
		const doneAt = turns.findIndex(
			(s) => s.kind === "turn.done" && s.role === "assistant",
		);
		expect(turns[doneAt]).toMatchObject({ startMs: 8800, endMs: 25000 });
		expect((turns[doneAt] as { text: string }).text).toEndWith("sailors—");
		expect(turns[doneAt + 1]).toMatchObject({
			kind: "turn.started",
			role: "user",
			startMs: 24800,
		});
	});
});

describe("commands to GPT-Live", () => {
	it("mute and unmute become input_audio.pause and resume", () => {
		expect(inputAudioEvent(true)).toEqual({ type: "input_audio.pause" });
		expect(inputAudioEvent(false)).toEqual({ type: "input_audio.resume" });
	});

	it("a delegation reply is a delegation.context.append on the matching channel", () => {
		expect(
			delegationContextAppendEvents("item_1", "Build passed.", "speak"),
		).toEqual([
			{
				type: "delegation.context.append",
				delegation_item_id: "item_1",
				channel: "speakable",
				content: [{ type: "input_text", text: "Build passed." }],
			},
		]);
		expect(
			delegationContextAppendEvents("item_1", "note", "silent")[0],
		).toMatchObject({ channel: "commentary" });
	});

	it("context.append becomes session.context.append", () => {
		expect(sessionContextAppendEvents("Stop speaking.", "silent")).toEqual([
			{
				type: "session.context.append",
				channel: "commentary",
				content: [{ type: "input_text", text: "Stop speaking." }],
			},
		]);
	});

	it("session.close passes through", () => {
		expect(SESSION_CLOSE_EVENT).toEqual({ type: "session.close" });
	});

	it("splits appends above 500 bytes on UTF-8 boundaries, like Codex", () => {
		expect(contextAppendChunks("short")).toEqual(["short"]);
		const text = "ä".repeat(400); // 800 bytes
		const chunks = contextAppendChunks(text);
		expect(chunks.join("")).toBe(text);
		for (const chunk of chunks) {
			expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(500);
		}
		expect(chunks.map((c) => Buffer.byteLength(c))).toEqual([500, 300]);
		expect(sessionContextAppendEvents("x".repeat(1200), "speak").length).toBe(
			3,
		);
	});
});
