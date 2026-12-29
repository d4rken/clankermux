import { describe, expect, it } from "bun:test";
import { FakeClock } from "../clock";
import type { VoiceAccountPicker } from "../deps";
import { selectVoiceAccount } from "../eligibility";
import { GPT_LIVE_CAPABILITIES, GPT_LIVE_LIMITS } from "../protocol";
import {
	VOICE_COOLDOWN_MS,
	VOICE_PREEMPTED_COOLDOWN_MS,
	VoiceRegistry,
} from "../registry";
import {
	BASE_URL,
	candidates,
	createBody,
	FakeBackend,
	FakeSocket,
	FakeUpstream,
	gate,
	harness,
	liveSession,
	quietLog,
	settle,
	whenAborted,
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

async function createdOn(registry: VoiceRegistry, apiKeyId = "key-1") {
	const result = await registry.createSession({
		apiKeyId,
		body: createBody(),
		baseUrl: BASE_URL,
	});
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
		// Neither the provider's text nor an unlisted code reaches the client.
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_rejected",
				message: "the provider refused the call",
				upstream_status: 403,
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

	it("passes an allow-listed upstream code on and keeps the provider's text out", async () => {
		const h = harness(candidates("a"));
		h.backend.steps.push({
			ok: false,
			kind: "rejected",
			status: 401,
			code: "token_expired",
			message: "Bearer eyJabc.def.ghi expired for owner@example.com",
		});
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_rejected",
				message: "the provider refused the call",
				upstream_status: 401,
				upstream_code: "token_expired",
			},
		});
	});

	it("answers 400 to an offer the provider refused, without a retry or a cooldown, and ends the session", async () => {
		const h = harness(candidates("a", "b"));
		h.backend.steps.push({
			ok: false,
			kind: "invalid_offer",
			status: 400,
			code: null,
			message: "bad sdp",
		});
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
				type: "invalid_request",
				message: "the provider refused the SDP offer",
				upstream_status: 400,
			},
		});
		expect(h.backend.calls).toHaveLength(1);
		expect(h.registry.voiceCooldowns().size).toBe(0);
		expect(socket.of("session.closed")[0]?.reason).toBe("backend_error");
	});

	it("leaves the session usable after a locally malformed offer", async () => {
		const h = harness();
		const body = await created(h);
		const bad = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			"not sdp",
		);
		expect(!bad.ok && bad.error.status).toBe(400);
		const good = await h.registry.offer(body.session_id, offerAs("key-1"), SDP);
		expect(good.ok).toBe(true);
	});

	it("moves past quota 429s without a voice cooldown and answers 503 account_unavailable when every account is out", async () => {
		const h = harness(candidates("a", "b"));
		for (let i = 0; i < 2; i++) {
			h.backend.steps.push({
				ok: false,
				kind: "quota",
				status: 429,
				code: "usage_limit_reached",
				message: "limit",
			});
		}
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(h.backend.calls.map((c) => c.accountId)).toEqual(["a", "b"]);
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "account_unavailable",
				message: "no voice account with remaining quota is free",
			},
		});
		expect(h.registry.voiceCooldowns().size).toBe(0);
	});

	it("treats a 404 as unavailable: next account, no cooldown, the provider status reported", async () => {
		const h = harness(candidates("a", "b"));
		h.backend.steps.push(
			{ ok: false, kind: "unavailable", status: 404, message: "HTTP 404" },
			{ ok: false, kind: "unavailable", status: null, message: "reset" },
		);
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(h.backend.calls).toHaveLength(2);
		expect(h.registry.voiceCooldowns().size).toBe(0);
		// The last failure was local: no upstream_status.
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_unavailable",
				message: "the provider could not set up the call",
			},
		});
	});

	it("hangs up the call of an unusable 2xx answer and keeps that account out until it is hung up", async () => {
		const h = harness(candidates("a", "b"));
		h.backend.steps.push({
			ok: false,
			kind: "unavailable",
			status: 201,
			message: "the answer is not an SDP answer",
			orphanCallId: "rtc_orphan",
		});
		const hangUp = gate<void>();
		let hungUp: FakeUpstream | null = null;
		h.backend.attachSteps.push(async (input, handlers) => {
			expect(input).toMatchObject({ accountId: "a", callId: "rtc_orphan" });
			await hangUp.promise;
			hungUp = new FakeUpstream(handlers);
			return { ok: true, upstream: hungUp };
		});
		const body = await created(h);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(answer.ok).toBe(true);
		expect(h.backend.calls.map((c) => c.accountId)).toEqual(["a", "b"]);
		// "a" has no lease but still has a call to end: not offered yet.
		const blocked = await create(h, "key-2");
		expect(!blocked.ok && blocked.error.status).toBe(429);
		hangUp.release();
		await settle();
		expect((hungUp as FakeUpstream | null)?.ops).toEqual([{ op: "close" }]);
		expect((hungUp as FakeUpstream | null)?.disconnected).toBe(true);
		expect((await create(h, "key-2")).ok).toBe(true);
	});

	it("ends the session and answers 503 when setup throws", async () => {
		const h = harness(candidates("a"));
		h.backend.steps.push(() => {
			throw new Error("boom");
		});
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!answer.ok && [answer.error.status, answer.error.type]).toEqual([
			503,
			"backend_unavailable",
		]);
		expect(socket.of("session.closed")).toHaveLength(1);
		expect(h.registry.leasedAccountIds().size).toBe(0);
	});
});

describe("offer cancellation", () => {
	it("a close during the initial pick ends the offer with 410 and leases nothing", async () => {
		const pool = candidates("a", "b");
		const pick = gate<void>();
		let picks = 0;
		const h = harness(pool);
		const registry = new VoiceRegistry({
			backend: h.backend,
			picker: {
				pick: async (ctx) => {
					// The create's pick answers at once; the offer's waits.
					if (++picks > 1) await pick.promise;
					return selectVoiceAccount(pool, {
						exclude: ctx.exclude,
						preferAccountId: ctx.preferAccountId,
					});
				},
			},
			clock: h.clock,
			log: quietLog,
		});
		const body = await createdOn(registry);
		const pending = registry.offer(body.session_id, offerAs("key-1"), SDP);
		await settle();
		await registry.closeSession(body.session_id, "key-1");
		const answer = await pending;
		expect(!answer.ok && [answer.error.status, answer.error.type]).toEqual([
			410,
			"session_closed",
		]);
		pick.release();
		await settle();
		expect(h.backend.calls).toHaveLength(0);
		expect(registry.leasedAccountIds().size).toBe(0);
	});

	it("a close during a retry pick keeps the refusal's cooldown and moves no lease", async () => {
		const pool = candidates("a", "b");
		const pick = gate<void>();
		let picks = 0;
		const h = harness(pool);
		h.backend.steps.push({
			ok: false,
			kind: "rejected",
			status: 403,
			code: null,
			message: "denied",
		});
		const registry = new VoiceRegistry({
			backend: h.backend,
			picker: {
				pick: async (ctx) => {
					if (++picks > 2) await pick.promise;
					return selectVoiceAccount(pool, {
						exclude: ctx.exclude,
						preferAccountId: ctx.preferAccountId,
					});
				},
			},
			clock: h.clock,
			log: quietLog,
		});
		const body = await createdOn(registry);
		const pending = registry.offer(body.session_id, offerAs("key-1"), SDP);
		await settle();
		expect(h.backend.calls).toHaveLength(1);
		await registry.closeSession(body.session_id, "key-1");
		pick.release();
		const answer = await pending;
		expect(!answer.ok && answer.error.status).toBe(410);
		expect(h.backend.calls).toHaveLength(1);
		expect(registry.leasedAccountIds().size).toBe(0);
		expect(registry.voiceCooldowns().has("a")).toBe(true);
	});

	it("a close while the POST is pending aborts it: no cooldown, no lease, one call", async () => {
		const h = harness(candidates("a", "b"));
		const entered = gate<void>();
		h.backend.steps.push(async (input) => {
			entered.release();
			await whenAborted(input.signal);
			return {
				ok: false,
				kind: "rejected",
				status: 403,
				code: null,
				message: "late refusal",
			};
		});
		const body = await created(h);
		const pending = h.registry.offer(body.session_id, offerAs("key-1"), SDP);
		await entered.promise;
		await h.registry.closeSession(body.session_id, "key-1");
		const answer = await pending;
		expect(!answer.ok && answer.error.status).toBe(410);
		expect(h.backend.calls).toHaveLength(1);
		expect(h.registry.voiceCooldowns().size).toBe(0);
		expect(h.registry.leasedAccountIds().size).toBe(0);
	});

	it("hangs up a call answered after its session closed", async () => {
		const h = harness();
		const body = await created(h);
		const entered = gate<void>();
		const answered = gate<void>();
		h.backend.steps.push(async () => {
			entered.release();
			await answered.promise;
			return { ok: true, answerSdp: "v=0\r\nlate", callId: "rtc_late" };
		});
		const pending = h.registry.offer(body.session_id, offerAs("key-1"), SDP);
		await entered.promise;
		await h.registry.closeSession(body.session_id, "key-1");
		answered.release();
		const answer = await pending;
		expect(!answer.ok && answer.error.status).toBe(410);
		await settle();
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_late"]);
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(h.backend.upstream.disconnected).toBe(true);
		expect(h.registry.leasedAccountIds().size).toBe(0);
	});

	it("a close while the join is pending cancels it and waits for it", async () => {
		const h = harness();
		const joinEntered = gate<void>();
		h.backend.attachSteps.push(async (input) => {
			joinEntered.release();
			await whenAborted(input.signal);
			return { ok: false, message: "join cancelled" };
		});
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		await joinEntered.promise;
		await h.registry.closeSession(body.session_id, "key-1");
		expect(h.backend.attaches[0]?.signal?.aborted).toBe(true);
		expect(socket.of("session.closed")[0]?.reason).toBe("controller_closed");
		expect(h.registry.leasedAccountIds().size).toBe(0);
	});

	it("a call whose join was cancelled is hung up on its own, and its account waits for that", async () => {
		const h = harness(candidates("a"));
		const joinEntered = gate<void>();
		h.backend.attachSteps.push(async (input) => {
			joinEntered.release();
			await whenAborted(input.signal);
			return { ok: false, message: "join cancelled" };
		});
		const hangUp = gate<void>();
		h.backend.attachSteps.push(async (_input, handlers) => {
			await hangUp.promise;
			return h.backend.newUpstream(handlers);
		});
		const body = await created(h);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		await joinEntered.promise;
		await h.registry.closeSession(body.session_id, "key-1");
		await settle();
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_1", "rtc_1"]);
		expect(h.backend.attaches[1]?.signal?.aborted).toBe(false);
		// No lease, but the call is not known to be over: "a" is not offered.
		expect(h.registry.leasedAccountIds().size).toBe(0);
		const blocked = await create(h, "key-2");
		expect(!blocked.ok && blocked.error.status).toBe(429);
		hangUp.release();
		await settle();
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(h.backend.upstream.disconnected).toBe(true);
		expect((await create(h, "key-2")).ok).toBe(true);
	});

	it("a call whose join failed is hung up on its own", async () => {
		const h = harness(candidates("a"));
		h.backend.attachSteps.push(async () => ({
			ok: false,
			message: "handshake timed out",
		}));
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		await settle();
		expect(socket.of("session.closed")[0]?.reason).toBe("backend_error");
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_1", "rtc_1"]);
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect((await create(h, "key-2")).ok).toBe(true);
	});

	it("frees the account of a join that never ends after the hang-up bound", async () => {
		const h = harness(candidates("a"));
		h.backend.attachSteps.push(() => new Promise(() => {}));
		const body = await created(h);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		const closing = h.registry.closeSession(body.session_id, "key-1");
		await settle();
		// The close waits out its own 5 s bound on the join.
		h.clock.advance(5_000);
		await closing;
		await settle();
		expect(h.registry.leasedAccountIds().size).toBe(0);
		expect(!(await create(h, "key-2")).ok).toBe(true);
		h.clock.advance(5_000);
		await settle();
		expect((await create(h, "key-2")).ok).toBe(true);
		expect(h.backend.attaches).toHaveLength(1);
	});

	it("frees the account after the hang-up bound when the hang-up's own join ignores its abort, and still closes it if it lands", async () => {
		const h = harness(candidates("a"));
		const joinEntered = gate<void>();
		h.backend.attachSteps.push(async (input) => {
			joinEntered.release();
			await whenAborted(input.signal);
			return { ok: false, message: "join cancelled" };
		});
		const lands = gate<void>();
		h.backend.attachSteps.push(async (_input, handlers) => {
			await lands.promise;
			return h.backend.newUpstream(handlers);
		});
		const body = await created(h);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		await joinEntered.promise;
		await h.registry.closeSession(body.session_id, "key-1");
		await settle();
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_1", "rtc_1"]);
		const blocked = await create(h, "key-2");
		expect(!blocked.ok && blocked.error.status).toBe(429);
		h.clock.advance(10_000);
		await settle();
		expect(h.backend.attaches[1]?.signal?.aborted).toBe(true);
		expect((await create(h, "key-2")).ok).toBe(true);
		lands.release();
		await settle();
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(h.backend.upstream.disconnected).toBe(true);
	});

	it("a join that fails after the hang-up bound gave up on it is still hung up", async () => {
		const h = harness(candidates("a"));
		const joinFails = gate<void>();
		h.backend.attachSteps.push(async () => {
			await joinFails.promise;
			return { ok: false, message: "handshake timed out" };
		});
		const hangUp = gate<void>();
		h.backend.attachSteps.push(async (_input, handlers) => {
			await hangUp.promise;
			return h.backend.newUpstream(handlers);
		});
		const body = await created(h);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		const closing = h.registry.closeSession(body.session_id, "key-1");
		await settle();
		h.clock.advance(5_000);
		await closing;
		await settle();
		h.clock.advance(5_000);
		await settle();
		expect(h.backend.attaches).toHaveLength(1);
		joinFails.release();
		await settle();
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_1", "rtc_1"]);
		// The late hang-up holds the account again until it ends.
		const blocked = await create(h, "key-2");
		expect(!blocked.ok && blocked.error.status).toBe(429);
		hangUp.release();
		await settle();
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(h.backend.upstream.disconnected).toBe(true);
		expect((await create(h, "key-2")).ok).toBe(true);
	});

	it("a join that lands during the close is hung up before the account is released", async () => {
		const h = harness();
		const joinEntered = gate<void>();
		h.backend.attachSteps.push(async (_input, handlers) => {
			joinEntered.release();
			await settle();
			// Ignores the abort and succeeds anyway.
			return h.backend.newUpstream(handlers);
		});
		const body = await created(h);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		await joinEntered.promise;
		// The lease is released where the close is recorded; by then the late
		// join must already be hung up.
		let hungUpAtRelease: boolean | undefined;
		const recordClosed = h.recorder.closed;
		h.recorder.closed = (...args) => {
			hungUpAtRelease = h.backend.upstreams[0]?.disconnected;
			recordClosed(...args);
		};
		await h.registry.closeSession(body.session_id, "key-1");
		expect(hungUpAtRelease).toBe(true);
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(h.registry.leasedAccountIds().size).toBe(0);
		await settle();
		// The late join closed the call itself: no second hang-up.
		expect(h.backend.attaches).toHaveLength(1);
	});

	it("closeAll waits for a pending hang-up and gives up after its bound", async () => {
		const h = harness();
		const body = await created(h);
		const entered = gate<void>();
		const answered = gate<void>();
		h.backend.steps.push(async () => {
			entered.release();
			await answered.promise;
			return { ok: true, answerSdp: "v=0\r\nlate", callId: "rtc_late" };
		});
		h.backend.attachSteps.push(async (input) => {
			await whenAborted(input.signal);
			return { ok: false, message: "hang-up cancelled" };
		});
		const pending = h.registry.offer(body.session_id, offerAs("key-1"), SDP);
		await entered.promise;
		let done = false;
		const shutdown = h.registry.closeAll().then(() => {
			done = true;
		});
		await settle();
		// The POST is still out: closeAll must not finish on an empty hang-up set.
		expect(done).toBe(false);
		answered.release();
		await pending;
		await settle();
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_late"]);
		expect(done).toBe(false);
		h.clock.advance(10_000);
		await shutdown;
		expect(h.backend.attaches[0]?.signal?.aborted).toBe(true);
		expect(h.clock.pending).toBe(0);
	});
});

describe("setup watchdogs", () => {
	it("an offer late in the no-offer window gets its own setup_timeout_s", async () => {
		const h = harness();
		const body = await created(h);
		h.registry.attachController(body.session_id, "key-1", new FakeSocket());
		h.clock.advance(29_000);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(answer.ok).toBe(true);
		await settle();
		h.clock.advance(2_000);
		const snap = h.registry.getSnapshot(body.session_id, "key-1");
		expect(snap.ok && snap.value.status).toBe("connecting");
	});

	it("a hung picker ends with setup_timeout and 503, holding no lease", async () => {
		const pool = candidates("a");
		let picks = 0;
		const h = harness(pool);
		const registry = new VoiceRegistry({
			backend: h.backend,
			picker: {
				pick: (ctx) =>
					++picks > 1
						? new Promise(() => {})
						: selectVoiceAccount(pool, { exclude: ctx.exclude }),
			},
			clock: h.clock,
			log: quietLog,
		});
		const body = await createdOn(registry);
		const socket = new FakeSocket();
		registry.attachController(body.session_id, "key-1", socket);
		const pending = registry.offer(body.session_id, offerAs("key-1"), SDP);
		await settle();
		h.clock.advance(30_000);
		const answer = await pending;
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_unavailable",
				message: "the call could not be set up within setup_timeout_s",
			},
		});
		await settle();
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
		expect(registry.leasedAccountIds().size).toBe(0);
		expect(h.backend.calls).toHaveLength(0);
	});

	it("an answer without started ends with setup_timeout", async () => {
		const h = harness();
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		expect(
			(await h.registry.offer(body.session_id, offerAs("key-1"), SDP)).ok,
		).toBe(true);
		await settle();
		h.clock.advance(30_000);
		await settle();
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
	});

	const TIMEOUT_BODY = {
		type: "error",
		error: {
			type: "backend_unavailable",
			message: "the call could not be set up within setup_timeout_s",
		},
	} as const;

	it("a failure that crosses the deadline before the watchdog fires ends the setup with setup_timeout", async () => {
		const h = harness(candidates("a", "b"));
		h.backend.steps.push(() => {
			// Past the deadline, but the watchdog timer has not run yet.
			h.clock.jump(30_000);
			return { ok: false, kind: "unavailable", status: 504, message: "slow" };
		});
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!answer.ok && answer.error.body()).toEqual(TIMEOUT_BODY);
		await settle();
		expect(h.backend.calls).toHaveLength(1);
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
		expect(h.registry.leasedAccountIds().size).toBe(0);
		expect(h.registry.liveCount).toBe(0);
	});

	it("a success that crosses the deadline before the watchdog fires is hung up, not accepted", async () => {
		const h = harness();
		const body = await created(h);
		const socket = new FakeSocket();
		h.registry.attachController(body.session_id, "key-1", socket);
		h.backend.steps.push(() => {
			h.clock.jump(30_000);
			return { ok: true, answerSdp: "v=0\r\nlate", callId: "rtc_late" };
		});
		const answer = await h.registry.offer(
			body.session_id,
			offerAs("key-1"),
			SDP,
		);
		expect(!answer.ok && answer.error.body()).toEqual(TIMEOUT_BODY);
		await settle();
		expect(h.backend.attaches.map((a) => a.callId)).toEqual(["rtc_late"]);
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
		expect(h.registry.leasedAccountIds().size).toBe(0);
	});

	it("a picker that crosses the deadline before the watchdog fires ends the setup with setup_timeout", async () => {
		const pool = candidates("a");
		const h = harness(pool);
		let picks = 0;
		const registry = new VoiceRegistry({
			backend: h.backend,
			picker: {
				pick: (ctx) => {
					if (++picks > 1) h.clock.jump(30_000);
					return selectVoiceAccount(pool, { exclude: ctx.exclude });
				},
			},
			clock: h.clock,
			log: quietLog,
		});
		const body = await createdOn(registry);
		const socket = new FakeSocket();
		registry.attachController(body.session_id, "key-1", socket);
		const answer = await registry.offer(body.session_id, offerAs("key-1"), SDP);
		expect(!answer.ok && answer.error.body()).toEqual(TIMEOUT_BODY);
		await settle();
		expect(h.backend.calls).toHaveLength(0);
		expect(socket.of("session.closed")[0]?.reason).toBe("setup_timeout");
		expect(registry.leasedAccountIds().size).toBe(0);
	});

	it("a setup timeout outranks an earlier account's refusal or quota answer", async () => {
		for (const first of [
			{
				ok: false as const,
				kind: "rejected" as const,
				status: 403,
				code: null,
				message: "denied",
			},
			{
				ok: false as const,
				kind: "quota" as const,
				status: 429,
				code: null,
				message: "limit",
			},
		]) {
			const pool = candidates("a", "b");
			const h = harness(pool);
			h.backend.steps.push(first);
			let picks = 0;
			const registry = new VoiceRegistry({
				backend: h.backend,
				picker: {
					// create, the offer's first pick, then a retry pick that hangs.
					pick: (ctx) =>
						++picks > 2
							? new Promise(() => {})
							: selectVoiceAccount(pool, {
									exclude: ctx.exclude,
									preferAccountId: ctx.preferAccountId,
								}),
				},
				clock: h.clock,
				log: quietLog,
			});
			const body = await createdOn(registry);
			registry.attachController(body.session_id, "key-1", new FakeSocket());
			const pending = registry.offer(body.session_id, offerAs("key-1"), SDP);
			await settle();
			expect(h.backend.calls).toHaveLength(1);
			h.clock.advance(30_000);
			const answer = await pending;
			expect(!answer.ok && answer.error.body()).toEqual(TIMEOUT_BODY);
		}
	});

	it("an offer whose picker throws answers backend_unavailable, not account_unavailable", async () => {
		const pool = candidates("a", "b");
		const h = harness(pool);
		h.backend.steps.push({
			ok: false,
			kind: "rejected",
			status: 403,
			code: null,
			message: "denied",
		});
		let picks = 0;
		const registry = new VoiceRegistry({
			backend: h.backend,
			picker: {
				pick: (ctx) => {
					if (++picks > 2) throw new Error("database is locked");
					return selectVoiceAccount(pool, {
						exclude: ctx.exclude,
						preferAccountId: ctx.preferAccountId,
					});
				},
			},
			clock: h.clock,
			log: quietLog,
		});
		const body = await createdOn(registry);
		const socket = new FakeSocket();
		registry.attachController(body.session_id, "key-1", socket);
		const answer = await registry.offer(body.session_id, offerAs("key-1"), SDP);
		expect(!answer.ok && answer.error.body()).toEqual({
			type: "error",
			error: {
				type: "backend_unavailable",
				message: "the voice accounts could not be read",
			},
		});
		await settle();
		expect(socket.of("session.closed")[0]?.reason).toBe("backend_error");
		expect(registry.leasedAccountIds().size).toBe(0);
	});

	it("a success that lands after the setup deadline is hung up", async () => {
		const h = harness();
		const body = await created(h);
		h.registry.attachController(body.session_id, "key-1", new FakeSocket());
		const entered = gate<void>();
		const answered = gate<void>();
		h.backend.steps.push(async () => {
			entered.release();
			await answered.promise;
			return { ok: true, answerSdp: "v=0\r\nlate", callId: "rtc_late" };
		});
		const pending = h.registry.offer(body.session_id, offerAs("key-1"), SDP);
		await entered.promise;
		h.clock.advance(30_000);
		answered.release();
		const answer = await pending;
		expect(!answer.ok && answer.error.status).toBe(503);
		await settle();
		expect(h.backend.upstream.ops).toEqual([{ op: "close" }]);
	});
});

describe("closes that exclude the account", () => {
	it("quota_exhausted cools the account down until the reset seen when the limit was reported", async () => {
		const s = await liveSession(harness(candidates("a", "b")));
		s.upstream.signal({
			kind: "usage",
			totalSeconds: 10,
			usageLimit: { status: "limited", resetSeconds: 600 },
		});
		const resetAt = s.clock.now() + 600_000;
		s.clock.advance(540_000);
		s.upstream.signal({
			kind: "closed",
			reason: "quota",
			rawReason: "usage_limit",
			totalSeconds: 550,
		});
		await settle();
		expect(s.socket.of("session.closed")[0]?.reason).toBe("quota_exhausted");
		expect(s.registry.voiceCooldowns().get("a")).toBe(resetAt);
		// The key's affinity no longer points at the spent account.
		const next = await s.registry.createSession({
			apiKeyId: "key-1",
			body: createBody(),
			baseUrl: BASE_URL,
		});
		expect(next.ok).toBe(true);
		expect([...s.registry.leasedAccountIds()]).toEqual(["b"]);
	});

	it("quota_exhausted without a reset cools the account down for an hour, account_preempted for 15 minutes", async () => {
		const h = harness(candidates("a", "b"));
		const quota = await liveSession(h);
		quota.upstream.signal({
			kind: "closed",
			reason: "quota",
			rawReason: "usage_limit_reached",
			totalSeconds: 1,
		});
		await settle();
		expect(h.registry.voiceCooldowns().get("a")).toBe(
			h.clock.now() + VOICE_COOLDOWN_MS,
		);
		const preempted = await liveSession(h);
		preempted.upstream.signal({
			kind: "closed",
			reason: "preempted",
			rawReason: "preempted",
			totalSeconds: 1,
		});
		await settle();
		expect(preempted.socket.of("session.closed")[0]?.reason).toBe(
			"account_preempted",
		);
		expect(h.registry.voiceCooldowns().get("b")).toBe(
			h.clock.now() + VOICE_PREEMPTED_COOLDOWN_MS,
		);
	});

	it("an unrecognised close after a usage warning is backend_error and excludes nothing", async () => {
		const s = await liveSession();
		s.upstream.signal({
			kind: "usage",
			totalSeconds: 10,
			usageLimit: { status: "limited", resetSeconds: 600 },
		});
		s.upstream.signal({
			kind: "closed",
			reason: "other",
			rawReason: "weird",
			totalSeconds: 11,
		});
		await settle();
		expect(s.socket.of("session.closed")[0]?.reason).toBe("backend_error");
		expect(s.registry.voiceCooldowns().size).toBe(0);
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

	it("two picks released by one shared promise lease different accounts", async () => {
		const pool = candidates("a", "b");
		const shared = gate<void>();
		const registry = registryWith({
			pick: async (ctx) => {
				await shared.promise;
				return selectVoiceAccount(pool, { exclude: ctx.exclude });
			},
		});
		const both = Promise.all([
			createOn(registry, "key-1"),
			createOn(registry, "key-2"),
		]);
		await settle();
		shared.release();
		const [first, second] = await both;
		expect(first.ok && second.ok).toBe(true);
		expect([...registry.leasedAccountIds()].sort()).toEqual(["a", "b"]);
	});

	it("concurrent retries released together move to different accounts", async () => {
		const pool = candidates("a", "b", "c", "d");
		const retries = gate<void>();
		let picks = 0;
		const backend = new FakeBackend();
		for (let i = 0; i < 2; i++) {
			backend.steps.push({
				ok: false,
				kind: "rejected",
				status: 403,
				code: null,
				message: "denied",
			});
		}
		const registry = new VoiceRegistry({
			backend,
			picker: {
				pick: async (ctx) => {
					// Two creates and two initial offer picks, then the retries.
					if (++picks > 4) await retries.promise;
					return selectVoiceAccount(pool, {
						exclude: ctx.exclude,
						preferAccountId: ctx.preferAccountId,
					});
				},
			},
			clock: new FakeClock(),
			log: quietLog,
		});
		const one = await createdOn(registry, "key-1");
		const two = await createdOn(registry, "key-2");
		const offers = Promise.all([
			registry.offer(one.session_id, offerAs("key-1"), SDP),
			registry.offer(two.session_id, offerAs("key-2"), SDP),
		]);
		await settle();
		retries.release();
		const [a, b] = await offers;
		expect(a.ok && b.ok).toBe(true);
		expect(backend.calls.map((c) => c.accountId)).toEqual(["a", "b", "c", "d"]);
		expect([...registry.leasedAccountIds()].sort()).toEqual(["c", "d"]);
	});

	it("a shutdown anywhere around the reservation leaves no lease behind", async () => {
		for (let depth = 0; depth < 8; depth++) {
			const pool = candidates("a");
			const pick = gate<void>();
			const registry = registryWith({
				pick: async (ctx) => {
					await pick.promise;
					return selectVoiceAccount(pool, { exclude: ctx.exclude });
				},
			});
			const pending = createOn(registry, "key-1");
			await settle();
			pick.release();
			// Lands `depth` microtask hops after the pick resolves.
			let hop: () => void = () => void registry.closeAll();
			for (let i = 0; i < depth; i++) {
				const next = hop;
				hop = () => queueMicrotask(next);
			}
			queueMicrotask(hop);
			const result = await pending;
			await registry.closeAll();
			expect(registry.leasedAccountIds().size).toBe(0);
			if (!result.ok) {
				expect([result.error.status, result.error.message]).toEqual([
					503,
					"the gateway is stopping",
				]);
			}
		}
	});

	it("releases the provisional lease when the session cannot be built", async () => {
		const clock = new FakeClock();
		let failNext = false;
		const failing = {
			now: () => clock.now(),
			setTimeout: (fn: () => void, ms: number) => {
				if (failNext) {
					failNext = false;
					throw new Error("no timers");
				}
				return clock.setTimeout(fn, ms);
			},
			clearTimeout: (handle: Parameters<FakeClock["clearTimeout"]>[0]) =>
				clock.clearTimeout(handle),
		};
		const pool = candidates("a");
		const registry = new VoiceRegistry({
			backend: new FakeBackend(),
			picker: {
				pick: (ctx) => {
					failNext = true;
					return selectVoiceAccount(pool, { exclude: ctx.exclude });
				},
			},
			clock: failing,
			log: quietLog,
		});
		const result = await createOn(registry, "key-1");
		expect(!result.ok && [result.error.status, result.error.type]).toEqual([
			503,
			"backend_unavailable",
		]);
		expect(registry.leasedAccountIds().size).toBe(0);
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
