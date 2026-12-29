/**
 * `/wire/voice` end to end: the real router, auth service, voice gateway and
 * `Bun.serve` WebSocket plumbing on loopback, a temp database with Codex
 * accounts, and the loopback GPT-Live mock for both upstream legs. Every
 * fetch to a non-loopback host throws.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncDbWriter, DatabaseOperations } from "@clankermux/database";
import {
	AuthService,
	generateApiKey,
	SessionAuthService,
} from "@clankermux/http-api";
import { type UsageData, usageCache } from "@clankermux/providers";
import type { ProxyContext } from "@clankermux/proxy";
import type { VoiceEnvelope } from "@clankermux/voice-gateway";
import type { Server } from "bun";
import {
	fixtureEvents,
	jwt,
	MockGptLive,
	waitFor,
} from "../../../../packages/voice-gateway/src/__tests__/mock-gpt-live";
import { type RequestRouterDeps, routeRequest } from "../request-router";
import { VoiceGateway, type VoiceSocketData } from "../voice-gateway-wiring";

// The gateway runs on the real clock here, so the recorded call's expiry
// moves to two hours from now.
const run1 = (
	fixtureEvents("gpt-live-run1.jsonl") as Array<Record<string, unknown>>
).map((e) =>
	e.type === "session.started"
		? {
				...e,
				session: {
					...(e.session as Record<string, unknown>),
					expires_at: Math.floor(Date.now() / 1000) + 7200,
				},
			}
		: e,
);
const run2 = fixtureEvents("gpt-live-run2.jsonl") as Array<
	Record<string, unknown>
>;

function indexOf(
	events: Array<Record<string, unknown>>,
	pred: (e: Record<string, unknown>) => boolean,
	from = 0,
): number {
	const i = events.findIndex((e, n) => n >= from && pred(e));
	if (i < 0) throw new Error("fixture event not found");
	return i;
}

/** Distinct from other suites: the usage cache is process-wide. */
const ACCOUNT = "voice-e2e-a";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const SDP = "v=0\r\noffer\r\n";

function guardEgress(blocked: string[]): () => void {
	const original = globalThis.fetch;
	const guarded = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			input instanceof Request ? input.url : input.toString(),
		);
		if (!LOOPBACK.has(url.hostname)) {
			blocked.push(url.host);
			return Promise.reject(new Error(`egress guard: refused ${url.host}`));
		}
		return original(input, init);
	}) as typeof fetch;
	globalThis.fetch = Object.assign(guarded, original);
	return () => {
		globalThis.fetch = original;
	};
}

type BunWebSocket = new (
	url: string,
	options: Bun.WebSocketOptions,
) => WebSocket;

/** A controller: the CNC side of the control socket. */
class Controller {
	readonly events: VoiceEnvelope[] = [];
	closed: { code: number; reason: string } | null = null;
	opened = false;
	private readonly ws: WebSocket;
	private n = 0;

	constructor(url: string, key: string) {
		const Socket = WebSocket as unknown as BunWebSocket;
		this.ws = new Socket(url, { headers: { Authorization: `Bearer ${key}` } });
		this.ws.addEventListener("open", () => {
			this.opened = true;
		});
		this.ws.addEventListener("message", (event) => {
			this.events.push(JSON.parse(String(event.data)) as VoiceEnvelope);
		});
		this.ws.addEventListener("close", (event) => {
			this.closed = { code: event.code, reason: event.reason };
		});
	}

	of(type: string): Array<Record<string, unknown>> {
		return this.events
			.filter((e) => e.type === type)
			.map((e) => e.data as unknown as Record<string, unknown>);
	}

	types(): string[] {
		return this.events.map((e) => e.type);
	}

	send(type: string, data: Record<string, unknown> = {}): string {
		const id = `c_${++this.n}`;
		this.ws.send(JSON.stringify({ type, client_event_id: id, data }));
		return id;
	}

	close(): void {
		this.ws.close(1000, "bye");
	}
}

interface Harness {
	url: string;
	server: Server<VoiceSocketData>;
	mock: MockGptLive;
	gateway: VoiceGateway;
	dbOps: DatabaseOperations;
	key: string;
	otherKey: string;
	blocked: string[];
	stop(): Promise<void>;
}

async function startHarness(accountIds: readonly string[]): Promise<Harness> {
	const blocked: string[] = [];
	const restoreFetch = guardEgress(blocked);
	const root = mkdtempSync(join(tmpdir(), "voice-e2e-"));
	const mock = new MockGptLive();
	const dbOps = new DatabaseOperations(join(root, "clankermux.db"));
	const asyncWriter = new AsyncDbWriter({});
	const adapter = dbOps.getAdapter();
	const now = Date.now();
	for (const id of accountIds)
		await adapter.run(
			`INSERT INTO accounts (id, name, provider, access_token, refresh_token, expires_at, created_at, voice_enabled)
			 VALUES (?, ?, 'codex', ?, ?, ?, ?, 1)`,
			[
				id,
				`acct-${id}`,
				jwt(`ws-${id}`, "1"),
				`fake-refresh-${id}`,
				now + 30 * 24 * 3600_000,
				now,
			],
		);
	// A row a crashed process left open, closed by start().
	await dbOps.voiceSessions.insert({
		id: "vs_abandoned",
		apiKeyId: "gone",
		apiKeyName: null,
		accountId: "x",
		accountName: "x",
		backend: "gpt-live",
		startedAt: now - 1000,
		metadataClientRef: null,
	});

	// The voice services read only these; the valid stored token means no
	// refresh ever runs.
	const proxyContext = {
		dbOps,
		asyncWriter,
		refreshInFlight: new Map(),
	} as unknown as ProxyContext;
	const gateway = await VoiceGateway.start({
		proxyContext,
		store: dbOps.voiceSessions,
		callsBaseUrl: mock.callsBaseUrl,
		sidebandBaseUrl: mock.sidebandBaseUrl,
	});
	const unpinned = {
		accountId: null,
		providers: null,
		excludedProviders: null,
	};
	const key = await generateApiKey(dbOps, "cnc", unpinned);
	const otherKey = await generateApiKey(dbOps, "other", unpinned);
	const authService = new AuthService(
		dbOps,
		undefined,
		new SessionAuthService(dbOps),
	);
	const unexpected = async (): Promise<never> => {
		throw new Error("voice traffic reached an agent handler");
	};
	const deps: RequestRouterDeps = {
		handleApiRequest: async () => null,
		handlePublicRequest: async () => null,
		handleClientRequest: async () => null,
		authenticate: (req, path, method, requirement, options) =>
			authService.authenticateRequest(req, path, method, requirement, options),
		dispatchProxy: unexpected,
		handleChatCompletions: unexpected,
		handleResponses: unexpected,
		handleModels: unexpected,
		handleVoice: (req, url, route, caller, upgrade) =>
			gateway.handle(req, url, route, caller, upgrade),
		withDashboard: false,
		dashboardManifest: null,
		serveDashboardFile: () => new Response(null, { status: 404 }),
	};
	const server = Bun.serve<VoiceSocketData>({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (req, srv) =>
			routeRequest(req, deps, (data) => srv.upgrade(req, { data })),
		websocket: gateway.websocket,
	});
	let stopped = false;
	return {
		url: `http://127.0.0.1:${server.port}`,
		server,
		mock,
		gateway,
		dbOps,
		key: key.apiKey,
		otherKey: otherKey.apiKey,
		blocked,
		async stop() {
			if (stopped) return;
			stopped = true;
			await gateway.shutdown();
			server.stop(true);
			mock.stop();
			await asyncWriter.dispose();
			await dbOps.close();
			restoreFetch();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

let h: Harness;

function voiceUrl(path: string): string {
	return `${h.url}/wire/voice/v1${path}`;
}

function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}` };
}

interface Created {
	session_id: string;
	device_secret: string;
	control_url: string;
	webrtc_url: string;
}

async function createSession(
	key = h.key,
	body: Record<string, unknown> = {},
): Promise<Response> {
	return fetch(voiceUrl("/sessions"), {
		method: "POST",
		headers: { ...bearer(key), "Content-Type": "application/json" },
		body: JSON.stringify({
			protocol: "1.0",
			instructions: "You are a voice.",
			...body,
		}),
	});
}

async function created(key = h.key): Promise<Created> {
	const res = await createSession(key);
	expect(res.status).toBe(201);
	return (await res.json()) as Created;
}

function postSdp(session: Created, token: string): Promise<Response> {
	return fetch(session.webrtc_url, {
		method: "POST",
		headers: { ...bearer(token), "Content-Type": "application/sdp" },
		body: SDP,
	});
}

async function attach(
	session: Created,
	query = "",
	key = h.key,
): Promise<Controller> {
	const controller = new Controller(`${session.control_url}${query}`, key);
	await waitFor(
		() => controller.opened || controller.closed !== null,
		"control socket",
	);
	return controller;
}

/** create, attach, offer, upstream started. */
async function liveCall(): Promise<{
	session: Created;
	controller: Controller;
}> {
	const session = await created();
	const controller = await attach(session);
	const answer = await postSdp(session, h.key);
	expect(answer.status).toBe(201);
	await waitFor(() => h.mock.connected("rtc_test"), "sideband join");
	const startedAt = indexOf(run1, (e) => e.type === "session.started");
	h.mock.play("rtc_test", run1.slice(0, startedAt + 1));
	await waitFor(
		() => controller.of("session.started").length === 1,
		"session.started",
	);
	return { session, controller };
}

afterEach(async () => {
	await h.stop();
	expect(h.blocked).toEqual([]);
});

describe("a voice call through the server", () => {
	beforeEach(async () => {
		h = await startHarness([ACCOUNT]);
	});

	it("drives the contract events over the control socket", async () => {
		const session = await created();
		expect(session.control_url).toBe(
			`ws://127.0.0.1:${h.server.port}/wire/voice/v1/sessions/${session.session_id}/control`,
		);
		expect(session.webrtc_url).toBe(
			`${h.url}/wire/voice/v1/sessions/${session.session_id}/webrtc`,
		);
		const controller = await attach(session);
		expect(controller.opened).toBe(true);
		h.mock.answerHeaders = {
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-secondary-reset-after-seconds": "86400",
		};

		const answer = await postSdp(session, h.key);
		expect(answer.status).toBe(201);
		expect(answer.headers.get("content-type")).toBe("application/sdp");
		expect(await answer.text()).toBe("v=0\r\nanswer-sdp\r\n");
		expect(h.mock.calls[0]?.headers.get("chatgpt-account-id")).toBe(
			`ws-${ACCOUNT}`,
		);
		// The call-create response went through the Codex quota pipeline.
		await waitFor(
			() =>
				(usageCache.peek(ACCOUNT) as UsageData | null)?.seven_day
					?.utilization === 3,
			"usage observed",
		);
		await waitFor(() => h.mock.connected("rtc_test"), "sideband join");

		const firstAssistantDone = indexOf(
			run1,
			(e) =>
				e.type === "turn.done" &&
				(e.turn as { role: string }).role === "assistant",
		);
		h.mock.play("rtc_test", run1.slice(0, firstAssistantDone + 1));
		await waitFor(
			() => controller.of("transcript.done").length >= 2,
			"greeting transcripts",
		);
		expect(controller.types()[0]).toBe("session.state");
		expect(controller.of("session.started")).toHaveLength(1);
		expect(controller.of("transcript.delta").length).toBeGreaterThan(0);

		// Delegation: requested, answered, closed exactly once.
		const delegationAt = indexOf(run1, (e) => e.type === "delegation.created");
		const userDoneAt = indexOf(
			run1,
			(e) => e.type === "turn.done",
			delegationAt,
		);
		h.mock.play("rtc_test", run1.slice(firstAssistantDone + 1, userDoneAt + 1));
		await waitFor(
			() => controller.of("delegation.requested").length === 1,
			"delegation.requested",
		);
		const [requested] = controller.of("delegation.requested");
		controller.send("delegation.result", {
			delegation_id: requested?.delegation_id,
			status: "ok",
			text: "The last build passed.",
			mode: "speak",
		});
		await waitFor(
			() => controller.of("delegation.closed").length === 1,
			"delegation.closed",
		);
		expect(controller.of("delegation.closed")[0]).toEqual({
			delegation_id: requested?.delegation_id,
			outcome: "completed",
		});
		expect(h.mock.sent("rtc_test")).toEqual([
			expect.objectContaining({
				type: "delegation.context.append",
				channel: "speakable",
			}),
		]);

		// A spoken append is held while the user speaks.
		const turn = {
			id: "turn_hold",
			role: "user",
			start_ms: 1,
			end_ms: 2,
			transcript: " Wait",
		};
		h.mock.play("rtc_test", [{ type: "turn.created", turn }]);
		await waitFor(
			() =>
				controller
					.of("transcript.delta")
					.some((d) => d.turn_id === "turn_hold"),
			"held turn",
		);
		const appendId = controller.send("context.append", {
			text: "Your deploy finished.",
			mode: "speak",
		});
		await waitFor(
			() => controller.of("ack").some((a) => a.client_event_id === appendId),
			"append ack",
		);
		expect(h.mock.sent("rtc_test")).toHaveLength(1);
		h.mock.play("rtc_test", [{ type: "turn.done", turn }]);
		await waitFor(() => h.mock.sent("rtc_test").length === 2, "release");
		expect(h.mock.sent("rtc_test")[1]).toEqual({
			type: "session.context.append",
			channel: "speakable",
			content: [{ type: "input_text", text: "Your deploy finished." }],
		});

		// Mute is input_audio.pause upstream.
		controller.send("input.mute");
		await waitFor(() => h.mock.sent("rtc_test").length === 3, "pause");
		expect(h.mock.sent("rtc_test")[2]).toEqual({ type: "input_audio.pause" });
		h.mock.play(
			"rtc_test",
			run2.filter((e) => e.type === "input_audio.paused"),
		);

		// The snapshot is a read for the owner and nobody else.
		const snapshot = await fetch(voiceUrl(`/sessions/${session.session_id}`), {
			headers: bearer(h.key),
		});
		expect(snapshot.status).toBe(200);
		expect(snapshot.headers.get("cache-control")).toBe("no-store");

		const seqs = controller.events.map((e) => e.seq);
		expect(seqs).toEqual(seqs.map((_, i) => i + 1));

		// DELETE closes it: session.closed, then 1000.
		const closed = await fetch(voiceUrl(`/sessions/${session.session_id}`), {
			method: "DELETE",
			headers: bearer(h.key),
		});
		expect(closed.status).toBe(200);
		await waitFor(() => controller.closed !== null, "controller close");
		expect(controller.types().at(-1)).toBe("session.closed");
		expect(controller.closed?.code).toBe(1000);
		await h.gateway.recorder.flush();
		const [row] = await h.dbOps
			.getAdapter()
			.query<{ close_reason: string; call_id: string }>(
				"SELECT close_reason, call_id FROM voice_sessions WHERE id = ?",
				[session.session_id],
			);
		expect(row).toEqual({
			close_reason: "controller_closed",
			call_id: "rtc_test",
		});
	});

	it("closed the rows a previous process left open at startup", async () => {
		const [row] = await h.dbOps
			.getAdapter()
			.query<{ close_reason: string }>(
				"SELECT close_reason FROM voice_sessions WHERE id = 'vs_abandoned'",
			);
		expect(row?.close_reason).toBe("gateway_shutdown");
	});

	it("accepts the device secret on /webrtc and nowhere else", async () => {
		const session = await created();
		const wrong = await postSdp(session, "vds_not-the-secret");
		expect(wrong.status).toBe(401);
		const control = new Controller(session.control_url, session.device_secret);
		await waitFor(() => control.closed !== null, "refused control socket");
		expect(control.opened).toBe(false);

		const answer = await postSdp(session, session.device_secret);
		expect(answer.status).toBe(201);
		expect(h.mock.calls).toHaveLength(1);
	});

	it("refuses a bad device secret without reading the offer body", async () => {
		const session = await created();
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (++pulls > 5) controller.close();
				else controller.enqueue(new TextEncoder().encode(SDP));
			},
		});
		const req = new Request(session.webrtc_url, {
			method: "POST",
			body,
			duplex: "half",
		} as RequestInit);
		const res = await h.gateway.handle(
			req,
			new URL(session.webrtc_url),
			{ kind: "webrtc", sessionId: session.session_id },
			{ kind: "device_secret", secret: "vds_wrong" },
		);
		expect(res?.status).toBe(401);
		// The stream's own start may pull once; nothing reads past that.
		expect(pulls).toBeLessThanOrEqual(1);
		expect(req.bodyUsed).toBe(false);
	});

	it("answers 413 to a chunked SDP offer over 64 KiB and leaves the session usable", async () => {
		const session = await created();
		const chunk = new TextEncoder().encode(`a=${"x".repeat(8_190)}\r\n`);
		let sent = 0;
		const big = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent++ < 12) controller.enqueue(chunk);
				else controller.close();
			},
		});
		const res = await fetch(session.webrtc_url, {
			method: "POST",
			headers: { ...bearer(h.key), "Content-Type": "application/sdp" },
			body: big,
			duplex: "half",
		} as RequestInit);
		expect(res.status).toBe(413);
		expect(await res.json()).toEqual({
			type: "error",
			error: {
				type: "payload_too_large",
				message: "the SDP offer exceeds 65536 bytes",
			},
		});
		expect(h.mock.calls).toHaveLength(0);
		const answer = await postSdp(session, h.key);
		expect(answer.status).toBe(201);
	});

	it("refuses another key with 403 session_scope_mismatch", async () => {
		const session = await created();
		for (const res of [
			await fetch(voiceUrl(`/sessions/${session.session_id}`), {
				headers: bearer(h.otherKey),
			}),
			await fetch(voiceUrl(`/sessions/${session.session_id}`), {
				method: "DELETE",
				headers: bearer(h.otherKey),
			}),
			await postSdp(session, h.otherKey),
		]) {
			expect(res.status).toBe(403);
			expect(await res.json()).toEqual({
				type: "error",
				error: {
					type: "session_scope_mismatch",
					message: "the session belongs to another client key",
				},
			});
		}
		const intruder = await attach(session, "", h.otherKey);
		await waitFor(() => intruder.closed !== null, "forbidden close");
		expect(intruder.closed?.code).toBe(4003);
		expect(h.mock.calls).toEqual([]);
	});

	it("refuses a request without a key", async () => {
		const res = await fetch(voiceUrl("/sessions"), {
			method: "POST",
			body: "{}",
		});
		expect(res.status).toBe(401);
		expect(((await res.json()) as { error: { type: string } }).error.type).toBe(
			"authentication_error",
		);
	});

	it("answers 426 to a control request that is not an upgrade", async () => {
		const session = await created();
		const res = await fetch(session.webrtc_url.replace(/webrtc$/, "control"), {
			headers: bearer(h.key),
		});
		expect(res.status).toBe(426);
		expect(res.headers.get("upgrade")).toBe("websocket");
	});

	it("still refuses a WebSocket on the OpenAI mount", async () => {
		const socket = new Controller(
			`${h.url.replace("http", "ws")}/wire/openai/v1/responses`,
			h.key,
		);
		await waitFor(() => socket.closed !== null, "refused upgrade");
		expect(socket.opened).toBe(false);
	});

	it("answers 429 no_capacity while the only voice account is on a call", async () => {
		await created();
		const refused = await createSession(h.otherKey);
		expect(refused.status).toBe(429);
		expect(refused.headers.get("retry-after")).toBe("60");
		expect(
			((await refused.json()) as { error: { type: string } }).error.type,
		).toBe("no_capacity");

		await h.dbOps
			.getAdapter()
			.run("UPDATE accounts SET voice_enabled = 0 WHERE id = ?", [ACCOUNT]);
		const none = await createSession(h.otherKey);
		expect(none.status).toBe(503);
		expect(await none.json()).toMatchObject({
			error: { type: "backend_unavailable", code: "no_voice_accounts" },
		});
	});

	it("replays from resume_from_seq after a reconnect", async () => {
		const { session, controller } = await liveCall();
		const seen = controller.events.length;
		controller.close();
		await waitFor(() => controller.closed !== null, "client close");

		const resumed = await attach(session, "?resume_from_seq=1");
		await waitFor(() => resumed.events.length >= seen - 1, "replayed events");
		expect(resumed.events.map((e) => e.seq)).toEqual(
			controller.events.slice(1).map((e) => e.seq),
		);
		expect(resumed.types()[0]).not.toBe("session.state");

		const bad = await fetch(
			`${session.control_url.replace("ws", "http")}?resume_from_seq=x`,
			{ headers: { ...bearer(h.key), Upgrade: "websocket" } },
		);
		expect(bad.status).toBe(400);
	});

	it("supersedes the previous controller with 4001", async () => {
		const { session, controller } = await liveCall();
		const second = await attach(session);
		await waitFor(() => controller.closed !== null, "superseded");
		expect(controller.closed?.code).toBe(4001);
		expect(second.closed).toBeNull();
		await waitFor(() => second.types().includes("session.state"), "state");
	});

	it("closes every call at shutdown so no WebSocket holds the drain", async () => {
		const { session, controller } = await liveCall();
		expect(h.server.pendingWebSockets).toBe(1);

		expect(await h.gateway.shutdown()).toBe(1);
		await waitFor(() => controller.closed !== null, "controller close");
		expect(controller.of("session.closed")[0]).toMatchObject({
			reason: "gateway_shutdown",
		});
		expect(controller.closed?.code).toBe(1000);
		expect(h.mock.sent("rtc_test").at(-1)).toEqual({ type: "session.close" });
		await waitFor(() => h.server.pendingWebSockets === 0, "drained sockets");
		await waitFor(() => !h.mock.connected("rtc_test"), "upstream hung up");

		const [row] = await h.dbOps
			.getAdapter()
			.query<{ close_reason: string }>(
				"SELECT close_reason FROM voice_sessions WHERE id = ?",
				[session.session_id],
			);
		expect(row?.close_reason).toBe("gateway_shutdown");

		const refused = await createSession();
		expect(refused.status).toBe(503);
	});
});

describe("voice account selection", () => {
	beforeEach(async () => {
		h = await startHarness([ACCOUNT, "voice-e2e-b"]);
	});

	it("places a pinned key's session on its own account", async () => {
		const pinned = await generateApiKey(h.dbOps, "pinned", {
			accountId: "voice-e2e-b",
			providers: null,
			excludedProviders: null,
		});
		const session = await created(pinned.apiKey);
		expect((await postSdp(session, pinned.apiKey)).status).toBe(201);
		expect(h.mock.calls[0]?.headers.get("chatgpt-account-id")).toBe(
			"ws-voice-e2e-b",
		);
		// The pin's account is busy now; the unpinned key gets the other one.
		const other = await created();
		expect((await postSdp(other, h.key)).status).toBe(201);
		expect(h.mock.calls[1]?.headers.get("chatgpt-account-id")).toBe(
			`ws-${ACCOUNT}`,
		);
		const refused = await createSession(pinned.apiKey);
		expect(refused.status).toBe(429);
	});
});
