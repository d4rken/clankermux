/**
 * The whole library against a loopback GPT-Live: real HTTP and WebSocket
 * traffic to `MockGptLive`, a fake controller socket, and a fake clock for
 * every session timer. Upstream events are the recorded probe calls.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { GptLiveBackend } from "../backends/gpt-live/upstream";
import { FakeClock } from "../clock";
import type { VoiceTokenSource } from "../deps";
import { GATEWAY_BOUNDS } from "../protocol";
import { VoiceRegistry } from "../registry";
import {
	BASE_URL,
	candidates,
	createBody,
	FakeSocket,
	poolPicker,
	quietLog,
	recordingRecorder,
	settle,
} from "./helpers";
import { fixtureEvents, jwt, MockGptLive, waitFor } from "./mock-gpt-live";

/** The first probe call was created at expires_at - 2 h. */
const RUN1_CREATED_AT_S = 1797588230 - 7200;
const run1 = fixtureEvents("gpt-live-run1.jsonl") as Array<
	Record<string, unknown>
>;
const run2 = fixtureEvents("gpt-live-run2.jsonl") as Array<
	Record<string, unknown>
>;

function indexOf(
	events: Array<Record<string, unknown>>,
	pred: (e: Record<string, unknown>) => boolean,
	from = 0,
) {
	const i = events.findIndex((e, n) => n >= from && pred(e));
	if (i < 0) throw new Error("fixture event not found");
	return i;
}

class Tokens implements VoiceTokenSource {
	readonly current = new Map<string, string>([
		["a", jwt("ws-a", "1")],
		["b", jwt("ws-b", "1")],
	]);
	readonly onRefresh = new Map<string, string>();
	readonly refreshes: string[] = [];
	/** Token reads that never answer, by account. */
	readonly hang = new Set<string>();
	/** Token reads that never answer, by their 1-based position across accounts. */
	readonly hangRead = new Set<number>();
	private reads = 0;

	async getAccessToken(accountId: string): Promise<string> {
		if (this.hangRead.has(++this.reads)) return new Promise(() => {});
		if (this.hang.has(accountId)) return new Promise(() => {});
		const token = this.current.get(accountId);
		if (!token) throw new Error(`no token for ${accountId}`);
		return token;
	}

	async refreshAfter401(
		accountId: string,
		staleToken: string,
	): Promise<string | null> {
		this.refreshes.push(accountId);
		const next = this.onRefresh.get(accountId) ?? staleToken;
		this.current.set(accountId, next);
		return next;
	}
}

let mock: MockGptLive;
let clock: FakeClock;
let tokens: Tokens;
let quota: Array<{
	accountId: string;
	status: number;
	primary: string | null;
	error: { code: string | null; type: string | null } | null;
}>;
let registry: VoiceRegistry;
let recorder: ReturnType<typeof recordingRecorder>;

beforeEach(() => {
	mock = new MockGptLive();
	clock = new FakeClock(RUN1_CREATED_AT_S * 1000);
	tokens = new Tokens();
	quota = [];
	recorder = recordingRecorder();
	const backend = new GptLiveBackend({
		tokens,
		quota: {
			beginCallCreate: (accountId) => (response) =>
				quota.push({
					accountId,
					status: response.status,
					primary: response.headers.get("x-codex-primary-used-percent"),
					error: response.error,
				}),
		},
		callsBaseUrl: mock.callsBaseUrl,
		sidebandBaseUrl: mock.sidebandBaseUrl,
		clock,
		log: quietLog,
	});
	registry = new VoiceRegistry({
		backend,
		picker: poolPicker(candidates("a", "b")),
		recorder,
		clock,
		log: quietLog,
	});
});

afterEach(async () => {
	await registry.closeAll();
	mock.stop();
});

async function startCall(
	body: Record<string, unknown> = {},
	apiKeyId = "key-1",
) {
	const created = await registry.createSession({
		apiKeyId,
		body: createBody(body),
		baseUrl: BASE_URL,
	});
	if (!created.ok) throw new Error(created.error.message);
	const id = created.value.session_id;
	const socket = new FakeSocket();
	const attachment = registry.attachController(id, apiKeyId, socket);
	if (!attachment) throw new Error("attach failed");
	const answer = await registry.offer(
		id,
		{ kind: "device_secret", secret: created.value.device_secret },
		"v=0\r\noffer\r\n",
	);
	let n = 0;
	const send = (type: string, data: Record<string, unknown> = {}) =>
		attachment.message(
			JSON.stringify({ type, client_event_id: `c${++n}`, data }),
		);
	return { id, socket, attachment, answer, send, created: created.value };
}

describe("GPT-Live backend against a loopback upstream", () => {
	it("drives a whole call", async () => {
		const call = await startCall({
			initial_items: [{ role: "user", text: "My dog is Bruno." }],
			delegation: { ack_filler: true },
		});
		expect(call.answer).toEqual({
			ok: true,
			value: { sdp: "v=0\r\nanswer-sdp\r\n" },
		});

		// Call creation: Codex's query, body and codex-tui identity.
		const [request] = mock.calls;
		expect(request?.search).toBe("?intent=quicksilver&architecture=avas");
		expect(request?.body).toEqual({
			sdp: "v=0\r\noffer\r\n",
			session: {
				delegation: { ack_filler: true, type: "client" },
				initial_items: [
					{
						content: [{ text: "My dog is Bruno.", type: "input_text" }],
						role: "user",
						type: "message",
					},
				],
				instructions: "You are a voice.",
			},
		});
		expect(request?.headers.get("originator")).toBe("codex-tui");
		expect(request?.headers.get("openai-alpha")).toBe("quicksilver=v2");
		expect(request?.headers.get("chatgpt-account-id")).toBe("ws-a");
		expect(request?.headers.get("authorization")).toBe(
			`Bearer ${tokens.current.get("a")}`,
		);
		expect(quota).toEqual([
			{ accountId: "a", status: 201, primary: "12", error: null },
		]);

		// The control socket joins with the call id and sends nothing on join.
		await waitFor(() => mock.connected("rtc_test"), "sideband join");
		const [join] = mock.joins;
		expect(join?.headers.get("x-session-id")).toBe("rtc_test");
		expect(join?.headers.get("voice-session-id")).toBe(
			request?.headers.get("voice-session-id") ?? "",
		);
		expect(join?.headers.get("sec-websocket-extensions")).toBeNull();
		expect(mock.sent("rtc_test")).toEqual([]);

		// session.started, then the greeting turns (audio mirror included).
		const firstAssistantDone = indexOf(
			run1,
			(e) =>
				e.type === "turn.done" &&
				(e.turn as { role: string }).role === "assistant",
		);
		mock.play("rtc_test", run1.slice(0, firstAssistantDone + 1));
		await waitFor(
			() => call.socket.of("turn.done").length === 1,
			"greeting user turn",
		);
		const connectedAt = clock.now();
		// Nothing follows the greeting, so its turn.done waits out the barge-in check.
		await waitFor(() => {
			clock.advance(GATEWAY_BOUNDS.bargeInWaitMs);
			return call.socket.of("turn.done").length === 2;
		}, "greeting turns");
		const [started] = call.socket.of("session.started");
		expect(started?.expires_at).toBe(new Date(1797588230 * 1000).toISOString());
		expect(call.socket.of("turn.done").map((t) => t.text)).toEqual([
			" Hello, can you hear me? Please answer in one short sentence ",
			" I can hear you.",
		]);
		expect(call.socket.frames.some((f) => f.includes("audio"))).toBe(false);
		expect(recorder.log.connected).toEqual([
			[
				call.id,
				connectedAt,
				"rtc_test",
				{ accountId: "a", accountName: "acct-a" },
			],
		]);

		// The build-log request: delegation.created arrives before the user turn's turn.done.
		const delegationAt = indexOf(run1, (e) => e.type === "delegation.created");
		const userDoneAt = indexOf(
			run1,
			(e) => e.type === "turn.done",
			delegationAt,
		);
		mock.play("rtc_test", run1.slice(firstAssistantDone + 1, userDoneAt + 1));
		await waitFor(
			() => call.socket.of("delegation.requested").length === 1,
			"delegation",
		);
		const [requested] = call.socket.of("delegation.requested");
		expect(requested).toMatchObject({
			turn_id: "turn_EwNExGEtQwiqAoWlxyOLU",
			task: "Please check the build logs for Project Alpha and tell me whether the last build failed",
			transcript_complete: true,
		});
		expect(requested?.context.map((s) => s.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"user",
		]);

		call.send("delegation.result", {
			delegation_id: requested?.delegation_id,
			status: "ok",
			text: "The last build of project alpha passed at 10:42.",
			mode: "speak",
		});
		await waitFor(() => mock.sent("rtc_test").length === 1, "delegation reply");
		expect(mock.sent("rtc_test")).toEqual([
			{
				type: "delegation.context.append",
				delegation_item_id: "item_EwNF2A37w7adnPsToYspg",
				channel: "speakable",
				content: [
					{
						type: "input_text",
						text: "The last build of project alpha passed at 10:42.",
					},
				],
			},
		]);
		expect(call.socket.of("delegation.closed")).toEqual([
			{
				delegation_id: requested?.delegation_id as string,
				outcome: "completed",
			},
		]);

		// A spoken append is held while the user speaks.
		mock.play("rtc_test", [
			{
				type: "turn.created",
				turn: {
					id: "turn_hold",
					role: "user",
					start_ms: 1,
					end_ms: 2,
					transcript: " Wait",
				},
			},
		]);
		await waitFor(
			() =>
				call.socket
					.of("transcript.delta")
					.some((d) => d.turn_id === "turn_hold"),
			"held turn",
		);
		call.send("context.append", {
			text: "Your deploy finished.",
			mode: "speak",
		});
		await settle();
		expect(mock.sent("rtc_test")).toHaveLength(1);
		mock.play("rtc_test", [
			{
				type: "turn.done",
				turn: {
					id: "turn_hold",
					role: "user",
					start_ms: 1,
					end_ms: 3,
					transcript: " Wait",
				},
			},
		]);
		await waitFor(() => mock.sent("rtc_test").length === 2, "released append");
		expect(mock.sent("rtc_test")[1]).toEqual({
			type: "session.context.append",
			channel: "speakable",
			content: [{ type: "input_text", text: "Your deploy finished." }],
		});

		// Mute maps to input_audio.pause; the backend's ack shows in the snapshot.
		call.send("input.mute");
		await waitFor(() => mock.sent("rtc_test").length === 3, "pause");
		expect(mock.sent("rtc_test")[2]).toEqual({ type: "input_audio.pause" });
		mock.play(
			"rtc_test",
			run2.filter((e) => e.type === "input_audio.paused"),
		);
		await waitFor(() => {
			const snap = registry.getSnapshot(call.id, "key-1");
			return snap.ok && snap.value.input_muted;
		}, "paused");

		// A delegation nobody answers times out with a silent note.
		// Its user turn never arrives here, so it is announced after the 1.5 s wait.
		mock.play(
			"rtc_test",
			run2.filter((e) => e.type === "delegation.created").slice(0, 1),
		);
		await settle();
		clock.advance(1_500);
		await waitFor(
			() => call.socket.of("delegation.requested").length === 2,
			"second delegation",
		);
		expect(call.socket.of("delegation.requested")[1]?.transcript_complete).toBe(
			false,
		);
		clock.advance(10_000);
		await waitFor(() => mock.sent("rtc_test").length === 4, "timeout note");
		expect(mock.sent("rtc_test")[3]).toMatchObject({
			type: "delegation.context.append",
			delegation_item_id: "item_EwRWbOaoNnzNxPLdETdLj",
			channel: "commentary",
		});
		expect(call.socket.of("delegation.closed").at(-1)?.outcome).toBe(
			"timed_out",
		);

		// Backend errors are forwarded, not fatal.
		mock.play("rtc_test", run1.filter((e) => e.type === "error").slice(0, 1));
		await waitFor(() => call.socket.of("error").length === 1, "error event");
		expect(call.socket.of("error")[0]).toMatchObject({
			code: "backend_error",
			fatal: false,
		});

		// Close: session.close upstream, session.closed with the final usage, then 1000.
		call.send("session.close");
		await waitFor(() => call.socket.closed !== null, "controller close");
		expect(mock.sent("rtc_test").at(-1)).toEqual({ type: "session.close" });
		expect(call.socket.types().at(-1)).toBe("session.closed");
		expect(call.socket.of("session.closed")[0]).toMatchObject({
			reason: "controller_closed",
			usage: { seconds: { total: 61.5 }, measured: "backend" },
		});
		expect(call.socket.closed).toEqual({
			code: 1000,
			reason: "session closed",
		});
		expect(recorder.log.closed).toEqual([
			[call.id, clock.now(), "controller_closed", 61.5, 2],
		]);
		const seqs = call.socket.events.map((e) => e.seq);
		expect(seqs).toEqual(seqs.map((_, i) => i + 1));
	});

	it("moves a 403 to the next account and cools the refusing one down", async () => {
		mock.callStatus.set(tokens.current.get("a") as string, 403);
		const call = await startCall();
		expect(call.answer.ok).toBe(true);
		expect(mock.calls.map((c) => c.headers.get("chatgpt-account-id"))).toEqual([
			"ws-a",
			"ws-b",
		]);
		expect(quota.map((q) => [q.accountId, q.status])).toEqual([
			["a", 403],
			["b", 201],
		]);
		expect(registry.voiceCooldowns().has("a")).toBe(true);
		expect([...registry.leasedAccountIds()]).toEqual(["b"]);
		// One call per account: "a" is cooling down and "b" is busy.
		const second = await registry.createSession({
			apiKeyId: "key-2",
			body: createBody(),
			baseUrl: BASE_URL,
		});
		expect(!second.ok && [second.error.status, second.error.type]).toEqual([
			429,
			"no_capacity",
		]);
	});

	it("answers 502 backend_rejected with the upstream status, not the provider's text, when every account refuses", async () => {
		mock.callStatus.set(tokens.current.get("a") as string, 403);
		mock.callStatus.set(tokens.current.get("b") as string, 403);
		const call = await startCall();
		expect(!call.answer.ok && call.answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_rejected",
				message: "the provider refused the call",
				upstream_status: 403,
			},
		});
	});

	it("hangs up a 2xx whose body is not an SDP answer and moves on", async () => {
		mock.callReply.set(
			tokens.current.get("a") as string,
			() =>
				new Response("   ", {
					status: 201,
					headers: { location: "/v1/realtime/calls/rtc_blank" },
				}),
		);
		const call = await startCall();
		expect(call.answer.ok).toBe(true);
		expect(mock.calls).toHaveLength(2);
		await waitFor(
			() =>
				mock
					.sent("rtc_blank")
					.some((e) => (e as { type: string }).type === "session.close"),
			"orphan hang-up",
		);
		expect(registry.voiceCooldowns().size).toBe(0);
	});

	it("answers 400 to an offer the provider refused and tries no other account", async () => {
		mock.callReply.set(tokens.current.get("a") as string, () =>
			Response.json(
				{ error: { code: "invalid_sdp", message: "bad offer from 10.0.0.1" } },
				{ status: 400 },
			),
		);
		const call = await startCall();
		expect(!call.answer.ok && call.answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "invalid_request",
				message: "the provider refused the SDP offer",
				upstream_status: 400,
			},
		});
		expect(mock.calls).toHaveLength(1);
		expect(registry.voiceCooldowns().size).toBe(0);
	});

	for (const envelope of [
		{ error: { code: "usage_not_included" } },
		{ error: { type: "usage_not_included" } },
	]) {
		it(`hands a 429's error evidence (${JSON.stringify(envelope)}) to the quota sink and moves on without a voice cooldown`, async () => {
			mock.callReply.set(tokens.current.get("a") as string, () =>
				Response.json(envelope, { status: 429 }),
			);
			const call = await startCall();
			expect(call.answer.ok).toBe(true);
			expect(quota[0]).toEqual({
				accountId: "a",
				status: 429,
				primary: null,
				error: {
					code: envelope.error.code ?? null,
					type: envelope.error.type ?? null,
				},
			});
			expect(registry.voiceCooldowns().size).toBe(0);
		});
	}

	for (const [label, reply] of [
		[
			"a top-level code",
			() => Response.json({ code: "usage_not_included" }, { status: 429 }),
		],
		[
			"a detail.code",
			() =>
				Response.json(
					{ detail: { code: "usage_not_included" } },
					{ status: 429 },
				),
		],
		[
			"a nested code without a JSON content type",
			() =>
				new Response('{"error":{"code":"usage_not_included"}}', {
					status: 429,
					headers: { "content-type": "text/plain" },
				}),
		],
	] as const) {
		it(`hands the quota sink no error evidence for ${label}`, async () => {
			mock.callReply.set(tokens.current.get("a") as string, reply);
			const call = await startCall();
			expect(call.answer.ok).toBe(true);
			expect(quota[0]).toMatchObject({
				accountId: "a",
				status: 429,
				error: null,
			});
		});
	}

	it("treats a 404 as unavailable: the next account, no cooldown", async () => {
		mock.callReply.set(
			tokens.current.get("a") as string,
			() => new Response("not here", { status: 404 }),
		);
		const call = await startCall();
		expect(call.answer.ok).toBe(true);
		expect(registry.voiceCooldowns().size).toBe(0);
	});

	it("ends a setup stuck on a token read at the deadline, before any POST", async () => {
		tokens.hang.add("a");
		const created = await registry.createSession({
			apiKeyId: "key-1",
			body: createBody({ controller_grace_s: 120 }),
			baseUrl: BASE_URL,
		});
		if (!created.ok) throw new Error(created.error.message);
		const socket = new FakeSocket();
		registry.attachController(created.value.session_id, "key-1", socket);
		const pending = registry.offer(
			created.value.session_id,
			{ kind: "api_key", apiKeyId: "key-1" },
			"v=0\r\noffer\r\n",
		);
		await settle();
		clock.advance(30_000);
		const answer = await pending;
		expect(!answer.ok && answer.error.status).toBe(503);
		expect(mock.calls).toHaveLength(0);
		await waitFor(() => socket.closed !== null, "close");
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
	});

	it("sends no second POST after the deadline, even when the 401 refresh comes back", async () => {
		const stale = tokens.current.get("a") as string;
		mock.callStatus.set(stale, 401);
		let refreshed: (token: string | null) => void = () => {};
		tokens.refreshAfter401 = (accountId) => {
			tokens.refreshes.push(accountId);
			return new Promise((r) => {
				refreshed = r;
			});
		};
		const created = await registry.createSession({
			apiKeyId: "key-1",
			body: createBody(),
			baseUrl: BASE_URL,
		});
		if (!created.ok) throw new Error(created.error.message);
		registry.attachController(
			created.value.session_id,
			"key-1",
			new FakeSocket(),
		);
		const pending = registry.offer(
			created.value.session_id,
			{ kind: "api_key", apiKeyId: "key-1" },
			"v=0\r\noffer\r\n",
		);
		await waitFor(() => tokens.refreshes.length === 1, "refresh");
		clock.advance(30_000);
		refreshed(jwt("ws-a", "2"));
		const answer = await pending;
		expect(answer.ok).toBe(false);
		await settle();
		expect(mock.calls).toHaveLength(1);
	});

	it("refreshes once on a 401 and retries with the new token", async () => {
		const stale = tokens.current.get("a") as string;
		const fresh = jwt("ws-a", "2");
		mock.callStatus.set(stale, 401);
		tokens.onRefresh.set("a", fresh);
		const call = await startCall();
		expect(call.answer.ok).toBe(true);
		expect(tokens.refreshes).toEqual(["a"]);
		expect(mock.calls.map((c) => c.token)).toEqual([stale, fresh]);
		await waitFor(() => mock.connected("rtc_test"), "join");
		expect(mock.joins[0]?.headers.get("authorization")).toBe(`Bearer ${fresh}`);
	});

	it("treats a 401 whose refresh changes nothing as a refusal and moves on", async () => {
		mock.callStatus.set(tokens.current.get("a") as string, 401);
		const call = await startCall();
		expect(call.answer.ok).toBe(true);
		expect(tokens.refreshes).toEqual(["a"]);
		expect(mock.calls.map((c) => c.headers.get("chatgpt-account-id"))).toEqual([
			"ws-a",
			"ws-b",
		]);
		expect(registry.voiceCooldowns().has("a")).toBe(true);
	});

	it("maps a 5xx to the next account without a cooldown", async () => {
		mock.callStatus.set(tokens.current.get("a") as string, 500);
		const call = await startCall();
		expect(call.answer.ok).toBe(true);
		expect(registry.voiceCooldowns().size).toBe(0);
	});

	it("retries the control-socket join on 404 after 100 and 300 ms", async () => {
		mock.join404.set("rtc_test", 2);
		await startCall();
		await waitFor(() => mock.join404.get("rtc_test") === 1, "first refusal");
		clock.advance(100);
		await waitFor(() => mock.join404.get("rtc_test") === 0, "second refusal");
		clock.advance(300);
		await waitFor(() => mock.connected("rtc_test"), "join after retries");
	});

	for (const [phase, arrange] of [
		// Read 1 is the call-create's, read 2 the join's.
		["token read", () => tokens.hangRead.add(2)],
		["handshake", () => mock.joinHold.set("rtc_test", new Promise(() => {}))],
		["404 retry wait", () => mock.join404.set("rtc_test", 1)],
	] as const) {
		it(`hangs up a call whose session was deleted during the join's ${phase}`, async () => {
			arrange();
			const call = await startCall();
			expect(call.answer.ok).toBe(true);
			await settle();
			expect(mock.connected("rtc_test")).toBe(false);
			const closed = await registry.closeSession(call.id, "key-1");
			expect(closed.ok && closed.value.close_reason).toBe("controller_closed");
			await waitFor(
				() =>
					mock
						.sent("rtc_test")
						.some((e) => (e as { type: string }).type === "session.close"),
				"hang-up of the created call",
			);
		});
	}

	it("resumes, supersedes and loses the controller over a live upstream", async () => {
		const call = await startCall({ controller_grace_s: 5 });
		await waitFor(() => mock.connected("rtc_test"), "join");
		mock.play("rtc_test", run1.slice(0, 1));
		await waitFor(
			() => call.socket.of("session.started").length === 1,
			"started",
		);
		const seen = call.socket.events.at(-1)?.seq ?? 0;
		call.attachment.closed();
		mock.play(
			"rtc_test",
			run1.filter((e) => e.type === "turn.created").slice(0, 1),
		);
		await settle();

		const resumed = new FakeSocket();
		const att = registry.attachController(call.id, "key-1", resumed, seen);
		await waitFor(() => resumed.frames.length === 1, "replay");
		expect(resumed.types()).toEqual(["transcript.delta"]);

		const newer = new FakeSocket();
		registry.attachController(call.id, "key-1", newer);
		expect(resumed.closed?.code).toBe(4001);
		expect(newer.types()).toEqual(["session.state"]);
		// The superseded socket's own close changes nothing.
		att?.closed();

		clock.advance(121_000);
		expect(newer.closed).toBeNull();
		const tooOld = new FakeSocket();
		expect(registry.attachController(call.id, "key-1", tooOld, 1)).toBeNull();
		expect(tooOld.closed?.code).toBe(4010);
	});

	it("ends with controller_lost after the grace period and closes upstream", async () => {
		const call = await startCall({ controller_grace_s: 5 });
		await waitFor(() => mock.connected("rtc_test"), "join");
		mock.play("rtc_test", run1.slice(0, 1));
		await waitFor(
			() => call.socket.of("session.started").length === 1,
			"started",
		);
		call.attachment.closed();
		clock.advance(5_000);
		await waitFor(
			() =>
				mock
					.sent("rtc_test")
					.some((e) => (e as { type: string }).type === "session.close"),
			"upstream close",
		);
		await waitFor(() => recorder.log.closed.length === 1, "closed");
		expect((recorder.log.closed[0] as unknown[]).slice(0, 3)).toEqual([
			call.id,
			clock.now(),
			"controller_lost",
		]);
	});

	it("warns 60 s before the backend's expires_at", async () => {
		const call = await startCall();
		await waitFor(() => mock.connected("rtc_test"), "join");
		mock.play("rtc_test", [
			{
				type: "session.started",
				session: {
					id: "rtc_test",
					status: "active",
					expires_at: Math.floor(clock.now() / 1000) + 120,
				},
			},
		]);
		await waitFor(
			() => call.socket.of("session.started").length === 1,
			"started",
		);
		clock.advance(60_000);
		expect(call.socket.of("session.expiring")).toEqual([
			{ time_left_s: 60, reason: "backend_expired" },
		]);
	});

	it("ends a call the backend drops with backend_error", async () => {
		const call = await startCall();
		await waitFor(() => mock.connected("rtc_test"), "join");
		mock.play("rtc_test", run1.slice(0, 1));
		await waitFor(
			() => call.socket.of("session.started").length === 1,
			"started",
		);
		mock.drop("rtc_test");
		await waitFor(() => call.socket.closed !== null, "close");
		expect(call.socket.of("session.closed")[0]?.reason).toBe("backend_error");
	});

	it("closeAll sends session.close upstream and ends every controller with gateway_shutdown", async () => {
		const first = await startCall();
		const second = await startCall({}, "key-2");
		await waitFor(
			() => mock.connected("rtc_test") && mock.connected("rtc_test_2"),
			"joins",
		);
		mock.play("rtc_test", run1.slice(0, 1));
		mock.play("rtc_test_2", run1.slice(0, 1));
		await waitFor(
			() =>
				first.socket.of("session.started").length === 1 &&
				second.socket.of("session.started").length === 1,
			"started",
		);
		expect(await registry.closeAll("gateway_shutdown")).toBe(2);
		for (const [call, callId] of [
			[first, "rtc_test"],
			[second, "rtc_test_2"],
		] as const) {
			expect(mock.sent(callId).at(-1)).toEqual({ type: "session.close" });
			expect(call.socket.of("session.closed")[0]?.reason).toBe(
				"gateway_shutdown",
			);
			expect(call.socket.closed?.code).toBe(1000);
		}
		await waitFor(
			() => !mock.connected("rtc_test") && !mock.connected("rtc_test_2"),
			"sockets gone",
		);
	});
});
