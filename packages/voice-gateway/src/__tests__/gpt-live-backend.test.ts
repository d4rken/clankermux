/**
 * `GptLiveBackend.createCall()` and `attach()` on their own against the
 * loopback GPT-Live, for the branches a whole session never reaches: the
 * sideband 401 refresh, handshake timeout, exhausted 404 retries, unusable
 * 2xx answers and throwing collaborators.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AttachResult, CreateCallInput } from "../backend";
import { GptLiveBackend, type VoiceFetch } from "../backends/gpt-live/upstream";
import { FakeClock } from "../clock";
import type { VoiceQuotaSink, VoiceTokenSource } from "../deps";
import type { VoiceSessionConfig } from "../protocol";
import { quietLog, settle } from "./helpers";
import { jwt, MockGptLive, waitFor } from "./mock-gpt-live";

const config: VoiceSessionConfig = {
	instructions: "You are a voice.",
	initialItems: [],
	voice: null,
	delegation: {
		ackFiller: null,
		defaultDeadlineMs: 10_000,
		maxDeadlineMs: 30_000,
	},
	metadata: null,
	clientRef: null,
};
const ids = { threadId: "thread-1", voiceSessionId: "voice-1" };
const noop = { onSignal() {}, onDisconnect() {} };

class Tokens implements VoiceTokenSource {
	token = jwt("ws-a", "1");
	/** What each refresh returns, in order; the current token once empty. */
	readonly refreshTo: string[] = [];
	refreshes = 0;
	readError: Error | null = null;

	async getAccessToken(): Promise<string> {
		if (this.readError) throw this.readError;
		return this.token;
	}

	async refreshAfter401(): Promise<string | null> {
		this.refreshes++;
		this.token = this.refreshTo.shift() ?? this.token;
		return this.token;
	}
}

let mock: MockGptLive;
let clock: FakeClock;
let tokens: Tokens;

beforeEach(() => {
	mock = new MockGptLive();
	clock = new FakeClock();
	tokens = new Tokens();
});

afterEach(() => mock.stop());

function backend(
	options: {
		fetch?: VoiceFetch;
		quota?: VoiceQuotaSink;
		joinTimeoutMs?: number;
	} = {},
) {
	return new GptLiveBackend({
		tokens,
		callsBaseUrl: mock.callsBaseUrl,
		sidebandBaseUrl: mock.sidebandBaseUrl,
		clock,
		log: quietLog,
		...options,
	});
}

function input(): CreateCallInput {
	return {
		accountId: "a",
		sdp: "v=0\r\noffer\r\n",
		config,
		ids,
		deadlineAt: clock.now() + 30_000,
	};
}

function attach(b: GptLiveBackend, callId = "rtc_test"): Promise<AttachResult> {
	return b.attach({ accountId: "a", callId, ids }, noop);
}

const bearer = (n: number) =>
	mock.joinAttempts[n]?.headers.get("authorization");

describe("GptLiveBackend.attach", () => {
	it("refreshes once on a sideband 401 and joins with the new token", async () => {
		const stale = tokens.token;
		const fresh = jwt("ws-a", "2");
		tokens.refreshTo.push(fresh);
		mock.join401.set("rtc_test", 1);
		const joined = await attach(backend());
		expect(joined.ok).toBe(true);
		if (joined.ok) joined.upstream.disconnect();
		expect(tokens.refreshes).toBe(1);
		expect([bearer(0), bearer(1)]).toEqual([
			`Bearer ${stale}`,
			`Bearer ${fresh}`,
		]);
	});

	it("gives up on a second sideband 401 without refreshing again", async () => {
		tokens.refreshTo.push(jwt("ws-a", "2"), jwt("ws-a", "3"));
		mock.join401.set("rtc_test", 2);
		const joined = await attach(backend());
		expect(joined.ok).toBe(false);
		expect(tokens.refreshes).toBe(1);
		expect(mock.joinAttempts).toHaveLength(2);
	});

	it("does not retry a sideband 401 whose refresh returns the same token", async () => {
		mock.join401.set("rtc_test", 1);
		const joined = await attach(backend());
		expect(joined.ok).toBe(false);
		expect(tokens.refreshes).toBe(1);
		expect(mock.joinAttempts).toHaveLength(1);
	});

	it("abandons a handshake that does not finish within joinTimeoutMs", async () => {
		mock.joinHold.set("rtc_test", new Promise(() => {}));
		const pending = attach(backend({ joinTimeoutMs: 15_000 }));
		await waitFor(() => mock.joinAttempts.length === 1, "upgrade request");
		clock.advance(14_999);
		await settle();
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await settle();
		expect(settled).toBe(false);
		clock.advance(1);
		expect(await pending).toEqual({
			ok: false,
			message: "control socket handshake timed out",
		});
		expect(clock.pending).toBe(0);
	});

	it("fails once the 404 retries after 100, 300 and 800 ms are used up", async () => {
		mock.join404.set("rtc_test", 4);
		const pending = attach(backend());
		for (const [n, delay] of [
			[1, 100],
			[2, 300],
			[3, 800],
		] as const) {
			await waitFor(() => mock.joinAttempts.length === n, `attempt ${n}`);
			await settle();
			clock.advance(delay);
		}
		const joined = await pending;
		expect(joined.ok).toBe(false);
		expect(mock.joinAttempts).toHaveLength(4);
		expect(mock.join404.get("rtc_test")).toBe(0);
	});

	it("answers a token source that throws with a failed join and no upgrade", async () => {
		tokens.readError = new Error("refresh token revoked for owner@example.com");
		const joined = await attach(backend());
		expect(joined.ok).toBe(false);
		expect(!joined.ok && joined.message).toStartWith("no usable access token");
		expect(!joined.ok && joined.message).not.toContain("owner@example.com");
		expect(mock.joinAttempts).toHaveLength(0);
	});
});

describe("GptLiveBackend.createCall", () => {
	it("reports a 2xx without a Location as unavailable, with no call to hang up", async () => {
		mock.callReply.set(
			tokens.token,
			() => new Response("v=0\r\nanswer\r\n", { status: 201 }),
		);
		expect(await backend().createCall(input())).toEqual({
			ok: false,
			kind: "unavailable",
			status: 201,
			message: "the answer carried no call id in Location",
		});
	});

	it("reports a 2xx whose body cannot be read as unavailable and names its call to hang up", async () => {
		const brokenBody: VoiceFetch = async (url, init) => {
			const real = await fetch(url, init);
			await real.text();
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new Error("connection reset"));
					},
				}),
				{ status: real.status, headers: real.headers },
			);
		};
		expect(await backend({ fetch: brokenBody }).createCall(input())).toEqual({
			ok: false,
			kind: "unavailable",
			status: 201,
			message: "the answer body could not be read",
			orphanCallId: "rtc_test",
		});
		expect(mock.calls).toHaveLength(1);
	});

	it("reports a fetch that throws as unavailable without a status", async () => {
		const throwing: VoiceFetch = async () => {
			throw new Error("getaddrinfo ENOTFOUND");
		};
		const result = await backend({ fetch: throwing }).createCall(input());
		expect(result).toMatchObject({
			ok: false,
			kind: "unavailable",
			status: null,
		});
		expect(mock.calls).toHaveLength(0);
	});

	it("reports a token source that throws as unavailable without a status or a POST", async () => {
		tokens.readError = new Error("no refresh token");
		const result = await backend().createCall(input());
		expect(result).toMatchObject({
			ok: false,
			kind: "unavailable",
			status: null,
		});
		expect(
			!result.ok && result.kind === "unavailable" && result.message,
		).toStartWith("no usable access token");
		expect(mock.calls).toHaveLength(0);
	});

	it("places the call when the quota observer throws, at either end", async () => {
		const atBegin: VoiceQuotaSink = {
			beginCallCreate: () => {
				throw new Error("observation epoch unavailable");
			},
		};
		const atResponse: VoiceQuotaSink = {
			beginCallCreate: () => () => {
				throw new Error("usage cache write failed");
			},
		};
		for (const quota of [atBegin, atResponse]) {
			const result = await backend({ quota }).createCall(input());
			expect(result.ok).toBe(true);
		}
		expect(mock.calls).toHaveLength(2);
	});
});
