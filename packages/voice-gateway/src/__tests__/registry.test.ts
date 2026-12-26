import { describe, expect, it } from "bun:test";
import { FakeClock } from "../clock";
import type { VoiceAccountPicker } from "../deps";
import { selectVoiceAccount } from "../eligibility";
import { GPT_LIVE_CAPABILITIES, GPT_LIVE_LIMITS } from "../protocol";
import { VOICE_COOLDOWN_MS, VoiceRegistry } from "../registry";
import {
	BASE_URL,
	candidates,
	createBody,
	FakeBackend,
	FakeSocket,
	harness,
	liveSession,
	quietLog,
	settle,
} from "./helpers";

function create(
	h: ReturnType<typeof harness>,
	apiKeyId = "key-1",
	body = createBody(),
) {
	return h.registry.createSession({
		apiKeyId,
		apiKeyName: "cnc",
		body,
		baseUrl: BASE_URL,
	});
}

async function created(h: ReturnType<typeof harness>, apiKeyId = "key-1") {
	const result = await create(h, apiKeyId);
	if (!result.ok) throw new Error(result.error.message);
	return result.value;
}

const offerAs = (apiKeyId: string) => ({ kind: "api_key" as const, apiKeyId });
const SDP = "v=0\r\noffer";

describe("createSession", () => {
	it("returns the 201 body of the contract", async () => {
		const h = harness();
		const body = await created(h);
		expect(body.session_id).toMatch(/^vs_[0-9a-z]{26}$/);
		expect(body.device_secret).toMatch(/^vds_[A-Za-z0-9_-]{43}$/);
		expect(body.device_secret_expires_at).toBe(
			new Date(h.clock.now() + 60_000).toISOString(),
		);
		expect(body.control_url).toBe(
			`wss://gw.test/wire/voice/v1/sessions/${body.session_id}/control`,
		);
		expect(body.webrtc_url).toBe(
			`https://gw.test/wire/voice/v1/sessions/${body.session_id}/webrtc`,
		);
		expect(body.capabilities).toEqual({ ...GPT_LIVE_CAPABILITIES });
		expect(body.limits).toEqual({ ...GPT_LIVE_LIMITS });
		expect(body.warnings).toEqual([]);
		expect(body.data_policy).toEqual({
			training: "off",
			basis: "voice_pool_opt_in",
		});
		expect(h.recorder.log.created).toEqual([
			{
				id: body.session_id,
				apiKeyId: "key-1",
				apiKeyName: "cnc",
				accountId: "a",
				accountName: "acct-a",
				backend: "gpt-live",
				startedAt: h.clock.now(),
				metadataClientRef: null,
			},
		]);
	});

	it("builds ws:// control URLs for a plain-HTTP base", async () => {
		const h = harness();
		const result = await h.registry.createSession({
			apiKeyId: "k",
			body: createBody(),
			baseUrl: "http://127.0.0.1:8080/wire/voice/v1/",
		});
		expect(result.ok && result.value.control_url).toStartWith(
			"ws://127.0.0.1:8080/wire/voice/v1/sessions/vs_",
		);
	});

	it("holds one call per account and answers 429 no_capacity when all are taken", async () => {
		const h = harness(candidates("a", "b"));
		await created(h);
		await created(h, "key-2");
		const third = await create(h, "key-3");
		expect(third.ok).toBe(false);
		if (!third.ok) {
			expect(third.error.status).toBe(429);
			expect(third.error.body()).toEqual({
				type: "error",
				error: {
					type: "no_capacity",
					message: "every voice account is on a call",
					retry_after_s: 60,
				},
			});
		}
		expect([...h.registry.leasedAccountIds()].sort()).toEqual(["a", "b"]);
	});

	it("answers 503 backend_unavailable / no_voice_accounts with an empty pool", async () => {
		const result = await create(harness([]));
		expect(!result.ok && result.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_unavailable",
				code: "no_voice_accounts",
				message: "no account is enabled for voice",
			},
		});
	});

	it("passes validation errors through", async () => {
		const result = await create(harness(), "k", {
			protocol: "2.0",
			instructions: "x",
		});
		expect(!result.ok && result.error.type).toBe("unsupported_protocol");
	});

	it("closes with setup_timeout when no offer arrives and frees the account", async () => {
		const h = harness(candidates("a"));
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		h.clock.advance(30_000);
		await settle();
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
		expect(h.registry.leasedAccountIds().size).toBe(0);
		expect((await create(h)).ok).toBe(true);
		expect(h.recorder.log.closed[0]).toEqual([
			body.session_id,
			h.clock.now(),
			"setup_timeout",
			0,
			0,
		]);
	});
});

describe("offer", () => {
	it("accepts the device secret or the owning key, and nothing else", async () => {
		const h = harness();
		const body = await created(h);
		const id = body.session_id;
		const wrong = await h.registry.offer(
			id,
			{ kind: "device_secret", secret: "vds_nope" },
			SDP,
		);
		expect(!wrong.ok && wrong.error.status).toBe(401);
		const other = await h.registry.offer(id, offerAs("key-2"), SDP);
		expect(!other.ok && [other.error.status, other.error.type]).toEqual([
			403,
			"session_scope_mismatch",
		]);
		const unknown = await h.registry.offer("vs_missing", offerAs("key-1"), SDP);
		expect(!unknown.ok && unknown.error.status).toBe(404);
		expect(h.registry.sessionIdForDeviceSecret(body.device_secret)).toBe(id);
		const good = await h.registry.offer(
			id,
			{ kind: "device_secret", secret: body.device_secret },
			SDP,
		);
		expect(good).toEqual({ ok: true, value: { sdp: "v=0\r\nanswer" } });
		expect(h.backend.calls[0]).toMatchObject({ accountId: "a", sdp: SDP });
		const again = await h.registry.offer(id, offerAs("key-1"), SDP);
		expect(!again.ok && [again.error.status, again.error.type]).toEqual([
			409,
			"already_connected",
		]);
	});

	it("rejects an expired device secret and a closed session", async () => {
		const h = harness();
		const body = await created(h);
		h.clock.advance(60_001);
		const late = await h.registry.offer(
			body.session_id,
			{ kind: "device_secret", secret: body.device_secret },
			SDP,
		);
		expect(!late.ok && late.error.status).toBe(401);
		await h.registry.closeSession(body.session_id, "key-1");
		const closed = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!closed.ok && [closed.error.status, closed.error.type]).toEqual([
			410,
			"session_closed",
		]);
		expect(h.registry.sessionIdForDeviceSecret(body.device_secret)).toBeNull();
	});

	it("moves to the next account on a 403 and keeps the first in voice cooldown", async () => {
		const h = harness(candidates("a", "b", "c"));
		h.backend.steps.push({
			ok: false,
			kind: "rejected",
			status: 403,
			code: null,
			message: "Voice session access denied",
		});
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(answer.ok).toBe(true);
		expect(h.backend.calls.map((c) => c.accountId)).toEqual(["a", "b"]);
		expect([...h.registry.leasedAccountIds()]).toEqual(["b"]);
		expect(h.registry.voiceCooldowns().get("a")).toBe(
			h.clock.now() + VOICE_COOLDOWN_MS,
		);
		// The next session skips the cooled-down account.
		expect(await created(h, "key-2")).toBeTruthy();
		expect([...h.registry.leasedAccountIds()].sort()).toEqual(["b", "c"]);
		h.clock.advance(VOICE_COOLDOWN_MS);
		expect(h.registry.voiceCooldowns().size).toBe(0);
	});

	it("answers 502 backend_rejected when every account refuses, and ends the session", async () => {
		const h = harness(candidates("a", "b"));
		for (let i = 0; i < 2; i++) {
			h.backend.steps.push({
				ok: false,
				kind: "rejected",
				status: 403,
				code: "voice_denied",
				message: "Voice session access denied",
			});
		}
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_rejected",
				message: "the backend refused the call: Voice session access denied",
				upstream_status: 403,
				upstream_code: "voice_denied",
			},
		});
		expect(answer.ok || answer.error.status).toBe(502);
		expect(socket.of("session.closed")[0]?.reason).toBe("backend_error");
		expect(h.registry.leasedAccountIds().size).toBe(0);
	});

	it("tries the next account on a transient failure and answers 503 when none is left", async () => {
		const h = harness(candidates("a", "b"));
		h.backend.steps.push(
			{ ok: false, kind: "unavailable", status: 502, message: "HTTP 502" },
			{
				ok: false,
				kind: "unavailable",
				status: null,
				message: "connection reset",
			},
		);
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(h.backend.calls.map((c) => c.accountId)).toEqual(["a", "b"]);
		expect(!answer.ok && [answer.error.status, answer.error.type]).toEqual([
			503,
			"backend_unavailable",
		]);
		expect(h.registry.voiceCooldowns().size).toBe(0);
	});

	it("stops retrying once setup_timeout_s has passed", async () => {
		const h = harness(candidates("a", "b"));
		h.backend.steps.push(() => {
			h.clock.advance(30_000);
			return {
				ok: false,
				kind: "unavailable",
				status: 504,
				message: "timeout",
			};
		});
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(answer.ok).toBe(false);
		expect(h.backend.calls).toHaveLength(1);
	});

	it("moves off a reserved account that became ineligible, or answers 503 account_unavailable", async () => {
		// The pickers read these arrays live, so editing an entry changes eligibility.
		const h3Pool = candidates("a");
		const h3 = harness(h3Pool);
		const b3 = await created(h3);
		h3Pool[0] = { ...(h3Pool[0] as (typeof h3Pool)[number]), available: false };
		const answer = await h3.registry.offer(
			b3.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!answer.ok && [answer.error.status, answer.error.type]).toEqual([
			503,
			"account_unavailable",
		]);
		expect(h3.backend.calls).toHaveLength(0);

		const h4Pool = candidates("a", "b");
		const h4 = harness(h4Pool);
		const b4 = await created(h4);
		h4Pool[0] = {
			...(h4Pool[0] as (typeof h4Pool)[number]),
			ceilingHeld: true,
		};
		const moved = await h4.registry.offer(b4.session_id, offerAs("key-1"), SDP);
		expect(moved.ok).toBe(true);
		expect(h4.backend.calls.map((c) => c.accountId)).toEqual(["b"]);
	});

	it("hangs up a call answered after its session closed", async () => {
		const h = harness();
		const body = await created(h);
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const original = h.backend.createCall.bind(h.backend);
		h.backend.createCall = async (input) => {
			await gate;
			return original(input);
		};
		const pending = h.registry.offer(body.session_id, offerAs("key-1"), SDP);
		await h.registry.closeSession(body.session_id, "key-1");
		release();
		const answer = await pending;
		expect(!answer.ok && answer.error.status).toBe(410);
		await settle();
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(h.backend.upstream.disconnected).toBe(true);
	});
});

describe("sessions over time", () => {
	it("records connect and close, and prefers the key's previous account next time", async () => {
		const pool = candidates("a", "b");
		const s = await liveSession(harness(pool));
		expect(s.recorder.log.connected).toEqual([
			[s.id, s.clock.now(), "rtc_1", { accountId: "a", accountName: "acct-a" }],
		]);
		s.upstream.signal({
			kind: "delegation",
			backendId: "i1",
			task: "x",
			turnId: null,
		});
		s.upstream.autoCloseSeconds = 12.3;
		await s.registry.closeSession(s.id, "key-1");
		expect(s.recorder.log.closed).toEqual([
			[s.id, s.clock.now(), "controller_closed", 12.3, 1],
		]);

		// "b" is now the cheaper account; only the preference picks "a".
		pool[1] = { ...(pool[1] as (typeof pool)[number]), weeklyUsedPct: 1 };
		const next = await s.registry.createSession({
			apiKeyId: "key-1",
			body: createBody(),
			baseUrl: BASE_URL,
		});
		expect(next.ok).toBe(true);
		expect([...s.registry.leasedAccountIds()]).toEqual(["a"]);
	});

	it("GET and DELETE are owner-only, DELETE is idempotent, and closed sessions are evicted after the replay window", async () => {
		const s = await liveSession();
		const foreign = s.registry.getSnapshot(s.id, "key-2");
		expect(!foreign.ok && foreign.error.status).toBe(403);
		const first = await s.registry.closeSession(s.id, "key-1");
		const second = await s.registry.closeSession(s.id, "key-1");
		expect(first.ok && first.value.status).toBe("closed");
		expect(second.ok && second.value.close_reason).toBe("controller_closed");
		expect(s.socket.of("session.closed")).toHaveLength(1);
		s.clock.advance(120_000);
		const gone = s.registry.getSnapshot(s.id, "key-1");
		expect(!gone.ok && gone.error.status).toBe(404);
	});

	it("closes 4004 for an unknown session and 4003 for another key's", async () => {
		const s = await liveSession();
		const unknown = new FakeSocket();
		expect(s.registry.attachController("vs_nope", "key-1", unknown)).toBeNull();
		expect(unknown.closed?.code).toBe(4004);
		const foreign = new FakeSocket();
		expect(s.registry.attachController(s.id, "key-2", foreign)).toBeNull();
		expect(foreign.closed?.code).toBe(4003);
		expect(s.socket.closed).toBeNull();
	});

	it("closeAll ends every session with gateway_shutdown and refuses new ones", async () => {
		const h = harness(candidates("a", "b"));
		const live = await liveSession(h);
		const pendingSocket = new FakeSocket();
		const pending = await created(h, "key-2");
		h.registry.attachController(pending.session_id, "key-2", pendingSocket);
		expect(await h.registry.closeAll("gateway_shutdown")).toBe(2);
		for (const socket of [live.socket, pendingSocket]) {
			expect(socket.types().at(-1)).toBe("session.closed");
			expect(socket.of("session.closed")[0]?.reason).toBe("gateway_shutdown");
			expect(socket.closed?.code).toBe(1000);
		}
		expect(live.upstream.ops).toContainEqual({ op: "close" });
		expect(live.upstream.disconnected).toBe(true);
		expect(h.registry.liveCount).toBe(0);
		expect(h.clock.pending).toBe(0);
		const refused = await create(h, "key-3");
		expect(!refused.ok && refused.error.status).toBe(503);
	});
});

describe("an asynchronous picker", () => {
	function registryWith(picker: VoiceAccountPicker) {
		return new VoiceRegistry({
			backend: new FakeBackend(),
			picker,
			clock: new FakeClock(),
			log: quietLog,
		});
	}
	const createOn = (registry: VoiceRegistry, apiKeyId: string) =>
		registry.createSession({ apiKeyId, body: createBody(), baseUrl: BASE_URL });

	// Both creates are handed the same exclude set before either has leased,
	// so both pickers answer "a"; the second has to notice and move.
	it("re-picks when another create leased the account while it awaited", async () => {
		const pool = candidates("a", "b");
		const registry = registryWith({
			pick: async (ctx) => {
				await settle();
				return selectVoiceAccount(pool, { exclude: ctx.exclude });
			},
		});
		const [first, second] = await Promise.all([
			createOn(registry, "key-1"),
			createOn(registry, "key-2"),
		]);
		expect(first.ok && second.ok).toBe(true);
		expect([...registry.leasedAccountIds()].sort()).toEqual(["a", "b"]);
	});

	it("answers no_capacity when the picker ignores exclude, instead of looping", async () => {
		const registry = registryWith({
			pick: async () => ({ accountId: "a", accountName: "acct-a" }),
		});
		expect((await createOn(registry, "key-1")).ok).toBe(true);
		const refused = await createOn(registry, "key-2");
		expect(refused.ok).toBe(false);
		if (refused.ok) return;
		expect(refused.error.status).toBe(429);
		expect(refused.error.type).toBe("no_capacity");
	});
});
