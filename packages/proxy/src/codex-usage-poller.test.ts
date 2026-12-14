import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Logger } from "@clankermux/logger";
import {
	IDLE_REFRESH_LEAD_MS,
	USAGE_CACHE_TTL_MS,
	type UsageData,
	usageCache,
} from "@clankermux/providers";
import {
	CodexUsagePoller,
	type CodexUsagePollerDeps,
	type PolledCodexAccount,
} from "./codex-usage-poller";

/**
 * The poller's cadence maths delegates to the shared computePollDelay, so these
 * tests pin the POLLER's own contract: which accounts it reads, when a read is
 * skipped, how failures thread into the next delay, and how per-account state
 * lives and dies with the account list. Delay values are asserted with
 * jitter = 0, where the shared helper is deterministic:
 *   active            → activeIntervalMs
 *   idle              → min(10min, USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS)
 *   failure backoff   → activeIntervalMs * 2^failures (capped at 30min)
 */

const ACTIVE_MS = 90_000;
const IDLE_MS = Math.min(
	10 * 60_000,
	USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS,
);
const T0 = 1_700_000_000_000;

interface Harness {
	poller: CodexUsagePoller;
	accounts: PolledCodexAccount[];
	readCalls: string[];
	/** Every `notePollCadence` call, in order. */
	cadenceNotes: Array<[string, number | null]>;
	setNow(ms: number): void;
	now(): number;
	setObservedAt(accountId: string, observedAtMs: number | null): void;
	setReadResult(result: { success: boolean; message: string }): void;
	/**
	 * By default a successful readUsage stamps a TIMED reading at the current
	 * clock, modeling applyCodexUsageStatus. Disable to model a GET that
	 * "succeeds" without producing a timed entry (superseded by an UNTIMED
	 * reconstruction).
	 */
	setReadProducesTimedReading(value: boolean): void;
}

function makeAccount(
	overrides: Partial<PolledCodexAccount> = {},
): PolledCodexAccount {
	return {
		id: "acct-1",
		name: "Codex-1",
		access_token: "tok",
		refresh_token: "refresh",
		last_used: null,
		custom_endpoint: null,
		...overrides,
	};
}

function makeHarness(accounts: PolledCodexAccount[]): Harness {
	let nowMs = T0;
	const readCalls: string[] = [];
	const cadenceNotes: Array<[string, number | null]> = [];
	const observedAt = new Map<string, number | null>();
	let readResult = { success: true, message: "ok" };
	let readProducesTimedReading = true;
	const deps: CodexUsagePollerDeps = {
		listCodexAccounts: async () => accounts,
		readUsage: async (accountId) => {
			readCalls.push(accountId);
			if (readResult.success && readProducesTimedReading) {
				observedAt.set(accountId, nowMs);
			}
			return readResult;
		},
		peekObservedAtMs: (accountId) => observedAt.get(accountId) ?? null,
		activeIntervalMs: () => ACTIVE_MS,
		notePollCadence: (accountId, cadenceMs) =>
			cadenceNotes.push([accountId, cadenceMs]),
		now: () => nowMs,
		jitterFraction: () => 0,
	};
	return {
		poller: new CodexUsagePoller(deps),
		accounts,
		readCalls,
		cadenceNotes,
		setNow: (ms) => {
			nowMs = ms;
		},
		now: () => nowMs,
		setObservedAt: (accountId, ms) => {
			observedAt.set(accountId, ms);
		},
		setReadResult: (result) => {
			readResult = result;
		},
		setReadProducesTimedReading: (value) => {
			readProducesTimedReading = value;
		},
	};
}

describe("CodexUsagePoller", () => {
	let h: Harness;

	beforeEach(() => {
		h = makeHarness([makeAccount()]);
	});

	it("reads a due account with no cached reading on the first tick", async () => {
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("does not read again before the next due time", async () => {
		await h.poller.tick();
		h.setNow(T0 + IDLE_MS - 1);
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("uses the idle cadence when the account has no recent activity", async () => {
		await h.poller.tick();
		h.setNow(T0 + IDLE_MS - 1);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1);
		h.setNow(T0 + IDLE_MS);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
	});

	it("uses the active cadence when the account served a request recently", async () => {
		h.accounts[0].last_used = T0 - 60_000;
		await h.poller.tick();
		h.setNow(T0 + ACTIVE_MS - 1);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1);
		h.setNow(T0 + ACTIVE_MS);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
	});

	it("reports the cadence an account is read on", async () => {
		expect(h.poller.pollCadenceMs("acct-1")).toBeNull();
		await h.poller.tick();
		expect(h.poller.pollCadenceMs("acct-1")).toBe(IDLE_MS);
		h.accounts[0].last_used = T0;
		h.setNow(T0 + IDLE_MS);
		await h.poller.tick();
		expect(h.poller.pollCadenceMs("acct-1")).toBe(ACTIVE_MS);
	});

	it("reports each healthy schedule's cadence to the cache, never a backoff", async () => {
		await h.poller.tick();
		expect(h.cadenceNotes).toEqual([["acct-1", IDLE_MS]]);
		h.setReadResult({ success: false, message: "boom" });
		h.setNow(T0 + IDLE_MS);
		await h.poller.tick();
		h.setNow(T0 + IDLE_MS + ACTIVE_MS * 2);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(3);
		expect(h.cadenceNotes).toEqual([["acct-1", IDLE_MS]]);
		h.setReadResult({ success: true, message: "ok" });
		h.accounts[0].last_used = h.now();
		h.setNow(T0 + IDLE_MS + ACTIVE_MS * 6);
		await h.poller.tick();
		expect(h.cadenceNotes).toEqual([
			["acct-1", IDLE_MS],
			["acct-1", ACTIVE_MS],
		]);
	});

	it("reports the cadence when traffic made the read redundant", async () => {
		h.accounts[0].last_used = T0;
		h.setObservedAt("acct-1", T0 - 1_000);
		await h.poller.tick();
		expect(h.readCalls).toEqual([]);
		expect(h.cadenceNotes).toEqual([["acct-1", ACTIVE_MS]]);
	});

	it("withdraws the cadence when it drops an account's schedule", async () => {
		await h.poller.tick();
		h.accounts[0].access_token = null;
		h.accounts[0].refresh_token = null;
		await h.poller.tick();
		expect(h.cadenceNotes.at(-1)).toEqual(["acct-1", null]);

		const removed = makeHarness([makeAccount()]);
		await removed.poller.tick();
		removed.accounts.pop();
		await removed.poller.tick();
		expect(removed.cadenceNotes.at(-1)).toEqual(["acct-1", null]);

		const stopped = makeHarness([makeAccount()]);
		await stopped.poller.tick();
		stopped.poller.stop();
		expect(stopped.cadenceNotes.at(-1)).toEqual(["acct-1", null]);
	});

	it("reports no cadence for an account it skips for its endpoint", async () => {
		const skipped = makeHarness([
			makeAccount({ custom_endpoint: "https://example.test/v1/responses" }),
		]);
		await skipped.poller.tick();
		expect(skipped.poller.pollCadenceMs("acct-1")).toBeNull();
	});

	it("skips the network read when real traffic already produced a fresh timed reading", async () => {
		h.accounts[0].last_used = h.now() - 5_000;
		h.setObservedAt("acct-1", h.now() - 10_000);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(0);
		// The skip still reschedules: once the reading outlives the active
		// interval, the next due tick reads for real.
		h.setNow(T0 + ACTIVE_MS);
		h.accounts[0].last_used = h.now() - 5_000;
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("still reads when the cached reading is UNTIMED (post-restart payload rebuild)", async () => {
		// peekObservedAtMs = null models an entry seeded via setUntimed: present but
		// with no honest observation time. The poller's whole point is replacing it.
		h.setObservedAt("acct-1", null);
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("backs off exponentially on read failures and recovers on success", async () => {
		h.setReadResult({ success: false, message: "boom" });
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1);
		// One failure → next attempt after ACTIVE * 2, not at the idle cadence.
		h.setNow(T0 + ACTIVE_MS * 2 - 1);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1);
		h.setNow(T0 + ACTIVE_MS * 2);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
		// Second failure → ACTIVE * 4.
		h.setNow(T0 + ACTIVE_MS * 2 + ACTIVE_MS * 4 - 1);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
		h.setNow(T0 + ACTIVE_MS * 2 + ACTIVE_MS * 4);
		h.setReadResult({ success: true, message: "ok" });
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(3);
		// Success resets the streak: the next delay is the healthy idle cadence,
		// not a further-doubled backoff.
		const base = T0 + ACTIVE_MS * 2 + ACTIVE_MS * 4;
		h.setNow(base + IDLE_MS - 1);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(3);
		h.setNow(base + IDLE_MS);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(4);
	});

	it("never reads an account with no tokens", async () => {
		h.accounts[0].access_token = null;
		h.accounts[0].refresh_token = null;
		await h.poller.tick();
		h.setNow(T0 + IDLE_MS * 3);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(0);
	});

	it("prunes state for removed accounts so a re-added account is due immediately", async () => {
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1);
		const removed = h.accounts.pop();
		if (!removed) throw new Error("test setup");
		await h.poller.tick();
		// Re-add well before the old IDLE schedule (9min) would have been due:
		// pruned state means it is treated as new and read on the next beat (the
		// clock sits past the freshness window so the read is not skipped).
		h.setNow(T0 + ACTIVE_MS + 30_000);
		h.accounts.push(removed);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
	});

	it("pulls an idle-scheduled account in when traffic resumes", async () => {
		await h.poller.tick(); // schedules at idle cadence (due T0 + IDLE_MS)
		expect(h.readCalls).toHaveLength(1);
		// Traffic resumes 2 minutes in; the idle wake is still ~7 minutes out,
		// which is more than one active interval away → pull in and read now.
		h.setNow(T0 + 120_000);
		h.accounts[0].last_used = h.now() - 1_000;
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
	});

	it("does not pull in when the pending wake is already near", async () => {
		h.accounts[0].last_used = T0 - 1_000;
		await h.poller.tick(); // active cadence: due T0 + ACTIVE_MS
		expect(h.readCalls).toHaveLength(1);
		h.setNow(T0 + 30_000);
		h.accounts[0].last_used = h.now() - 1_000;
		await h.poller.tick();
		// Wake is 60s out (< active * 1.2): no early read.
		expect(h.readCalls).toHaveLength(1);
	});

	it("polls each codex account independently", async () => {
		h = makeHarness([
			makeAccount(),
			makeAccount({ id: "acct-2", name: "Codex-2", last_used: T0 - 1_000 }),
		]);
		await h.poller.tick();
		expect(h.readCalls.sort()).toEqual(["acct-1", "acct-2"]);
		// acct-2 is active (90s cadence), acct-1 idle (9min cadence).
		h.setNow(T0 + ACTIVE_MS);
		h.accounts[1].last_used = h.now() - 1_000;
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(3);
		expect(h.readCalls[2]).toBe("acct-2");
	});

	it("clamps the freshness-skip threshold when the configured interval exceeds the delay cap", async () => {
		// With a configured active interval ABOVE the demand-aware delay clamp
		// (TTL - lead = 9min), the next poll is due at the CLAMP, and the reading
		// taken by the previous poll must count as stale there — otherwise every
		// poll skips and the real cadence doubles.
		const bigActive = USAGE_CACHE_TTL_MS + 5 * 60_000; // 15min, clamp = 9min
		let nowMs = T0;
		const readCalls: string[] = [];
		const accounts = [makeAccount({ last_used: T0 - 1_000 })];
		const poller = new CodexUsagePoller({
			listCodexAccounts: async () => accounts,
			readUsage: async (id) => {
				readCalls.push(id);
				return { success: true, message: "ok" };
			},
			// The previous poll's reading, aging naturally with the clock.
			peekObservedAtMs: () => (readCalls.length === 0 ? null : T0),
			activeIntervalMs: () => bigActive,
			now: () => nowMs,
			jitterFraction: () => 0,
		});
		await poller.tick();
		expect(readCalls).toHaveLength(1);
		// Next due time is the clamp (9min), where the T0 reading is 9min old:
		// older than the clamped freshness threshold → a real read, not a skip.
		nowMs = T0 + (USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS);
		accounts[0].last_used = nowMs - 1_000;
		await poller.tick();
		expect(readCalls).toHaveLength(2);
	});

	it("clears a failure streak when traffic supplies a fresh timed reading", async () => {
		h.accounts[0].last_used = T0 - 1_000;
		h.setReadResult({ success: false, message: "boom" });
		await h.poller.tick(); // failure #1 → due at ACTIVE * 2
		expect(h.readCalls).toHaveLength(1);
		// Real traffic produces a fresh TIMED reading before the backoff elapses.
		h.setNow(T0 + ACTIVE_MS * 2);
		h.accounts[0].last_used = h.now() - 1_000;
		h.setObservedAt("acct-1", h.now() - 5_000);
		await h.poller.tick(); // freshness skip resets the streak
		expect(h.readCalls).toHaveLength(1);
		// The next schedule is the healthy ACTIVE cadence, not ACTIVE * 4.
		h.setNow(T0 + ACTIVE_MS * 3);
		h.accounts[0].last_used = h.now() - 1_000;
		h.setReadResult({ success: true, message: "ok" });
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
	});

	it("retries at the active cadence when a successful read leaves the cache untimed", async () => {
		// Models the coordinator's "superseded by a newer observation" success:
		// the GET succeeded but an UNTIMED reconstruction won the cache write, so
		// peekObservedAtMs stays null. The poller must not sleep the idle ~9min on
		// that outcome.
		h.setReadProducesTimedReading(false);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1);
		h.setNow(T0 + ACTIVE_MS);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
		// Once a read produces a TIMED entry, the idle cadence resumes.
		h.setReadProducesTimedReading(true);
		h.setNow(T0 + ACTIVE_MS * 2);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(3);
		h.setNow(T0 + ACTIVE_MS * 2 + IDLE_MS - 1);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(3);
	});

	it("keeps the freshness threshold under the earliest jittered poll delay", async () => {
		// activeIntervalMs = 500s sits in the band where a naive min(active, cap)
		// threshold exceeds the negatively-jittered idle delay (540s * 0.9 = 486s):
		// the due poll would see its own previous reading (age 486s < 500s) as
		// fresh, skip, and only read again ~972s later — past the 15min
		// observation-gap contract. The 0.8 factor keeps the threshold (400s)
		// under every reachable delay.
		const activeMs = 500_000;
		let nowMs = T0;
		const readCalls: string[] = [];
		const observedAt = new Map<string, number>();
		const poller = new CodexUsagePoller({
			listCodexAccounts: async () => [makeAccount()],
			readUsage: async (id) => {
				readCalls.push(id);
				observedAt.set(id, nowMs);
				return { success: true, message: "ok" };
			},
			peekObservedAtMs: (id) => observedAt.get(id) ?? null,
			activeIntervalMs: () => activeMs,
			now: () => nowMs,
			// The caller-supplied symmetric jitter that folds to the idle band's
			// most-negative value (-10%): idle delay = 540s * 0.9 = 486s.
			jitterFraction: () => 0.2,
		});
		await poller.tick();
		expect(readCalls).toHaveLength(1);
		nowMs = T0 + 486_000; // the jittered idle due time
		await poller.tick();
		// Reading age 486s ≥ threshold 400s → a real read, not a skip.
		expect(readCalls).toHaveLength(2);
	});

	it("converts a pending backoff into the healthy cadence when a fresh reading appears", async () => {
		h.setReadResult({ success: false, message: "boom" });
		await h.poller.tick(); // failure #1 → backoff, due T0 + ACTIVE * 2
		expect(h.readCalls).toHaveLength(1);
		// Mid-backoff (NOT yet due), traffic repopulates the cache with a timed
		// reading: the backoff is converted to the healthy cadence from now.
		h.setNow(T0 + 60_000);
		h.accounts[0].last_used = h.now() - 1_000;
		h.setObservedAt("acct-1", h.now());
		h.setReadResult({ success: true, message: "ok" });
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(1); // no read — evidence alone reschedules
		// Healthy ACTIVE cadence from the conversion point: due T0+60s+90s, which
		// is EARLIER than the original backoff due time (T0+180s).
		h.setNow(T0 + 150_000);
		h.accounts[0].last_used = h.now() - 1_000;
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(2);
	});

	it("still converts a backoff when the interval is smaller than the heartbeat", async () => {
		// At the config floor (10s), freshness is 8s — shorter than the 30s beat
		// spacing — so without the heartbeat floor on the evidence window a
		// reading landing between beats would always look stale by the next beat
		// and the conversion could never fire.
		const activeMs = 10_000;
		let nowMs = T0;
		const readCalls: string[] = [];
		let observedAt: number | null = null;
		let readResult = { success: false, message: "boom" };
		const accounts = [makeAccount({ last_used: T0 - 1_000 })];
		const poller = new CodexUsagePoller({
			listCodexAccounts: async () => accounts,
			readUsage: async (id) => {
				readCalls.push(id);
				return readResult;
			},
			peekObservedAtMs: () => observedAt,
			activeIntervalMs: () => activeMs,
			now: () => nowMs,
			jitterFraction: () => 0,
		});
		await poller.tick(); // failure #1 → backoff, due T0 + 20s
		expect(readCalls).toHaveLength(1);
		// A traffic reading lands 5s in; the next evaluation at T0+15s sees it
		// 10s old — past the 8s freshness window, but within the heartbeat-floored
		// evidence window — and converts the backoff (healthy due: T0 + 25s).
		nowMs = T0 + 15_000;
		observedAt = T0 + 5_000;
		accounts[0].last_used = nowMs - 1_000;
		readResult = { success: true, message: "ok" };
		await poller.tick();
		expect(readCalls).toHaveLength(1);
		// Without the conversion the ORIGINAL backoff due time (T0+20s) would
		// trigger a read here; the healthy reschedule moved it to T0+25s.
		nowMs = T0 + 20_000;
		accounts[0].last_used = nowMs - 1_000;
		await poller.tick();
		expect(readCalls).toHaveLength(1);
		nowMs = T0 + 25_000;
		accounts[0].last_used = nowMs - 1_000;
		await poller.tick();
		expect(readCalls).toHaveLength(2);
	});

	it("isolates a throwing read to its own account and backs it off", async () => {
		let nowMs = T0;
		const readCalls: string[] = [];
		const accounts = [
			makeAccount({ id: "acct-throws", name: "Codex-Throws" }),
			makeAccount({ id: "acct-2", name: "Codex-2" }),
		];
		const poller = new CodexUsagePoller({
			listCodexAccounts: async () => accounts,
			readUsage: async (id) => {
				readCalls.push(id);
				if (id === "acct-throws") throw new Error("db exploded");
				return { success: true, message: "ok" };
			},
			peekObservedAtMs: () => null,
			activeIntervalMs: () => ACTIVE_MS,
			now: () => nowMs,
			jitterFraction: () => 0,
		});
		await poller.tick();
		// The throw did not starve acct-2.
		expect(readCalls).toEqual(["acct-throws", "acct-2"]);
		// The thrower is in backoff (ACTIVE * 2), not due on the next beat.
		nowMs = T0 + ACTIVE_MS * 2 - 1;
		await poller.tick();
		expect(readCalls.filter((id) => id === "acct-throws")).toHaveLength(1);
		nowMs = T0 + ACTIVE_MS * 2;
		await poller.tick();
		expect(readCalls.filter((id) => id === "acct-throws")).toHaveLength(2);
	});

	it("stops initiating reads mid-batch once stop() is called", async () => {
		let nowMs = T0;
		const readCalls: string[] = [];
		const accounts = [
			makeAccount(),
			makeAccount({ id: "acct-2", name: "Codex-2" }),
		];
		let poller: CodexUsagePoller;
		const deps: CodexUsagePollerDeps = {
			listCodexAccounts: async () => accounts,
			readUsage: async (id) => {
				readCalls.push(id);
				// stop() arrives while the FIRST account's read is in flight.
				poller.stop();
				return { success: true, message: "ok" };
			},
			peekObservedAtMs: () => null,
			activeIntervalMs: () => ACTIVE_MS,
			now: () => nowMs,
			jitterFraction: () => 0,
		};
		poller = new CodexUsagePoller(deps);
		await poller.tick();
		expect(readCalls).toEqual(["acct-1"]);
		nowMs = T0 + IDLE_MS * 2;
		await poller.tick();
		expect(readCalls).toEqual(["acct-1"]);
	});

	it("ignores overlapping ticks while one is still running", async () => {
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const deps: CodexUsagePollerDeps = {
			listCodexAccounts: async () => {
				await gate;
				return [];
			},
			readUsage: async () => ({ success: true, message: "ok" }),
			peekObservedAtMs: () => null,
			activeIntervalMs: () => ACTIVE_MS,
			now: () => T0,
			jitterFraction: () => 0,
		};
		const poller = new CodexUsagePoller(deps);
		const first = poller.tick();
		const second = poller.tick(); // must resolve without waiting on the gate
		await second;
		release?.();
		await first;
	});
});

describe("CodexUsagePoller — the cadence a reading is bound by", () => {
	const ids: string[] = [];
	afterEach(() => {
		for (const id of ids.splice(0)) {
			usageCache.delete(id);
			usageCache.notePollCadence(id, null);
		}
	});
	const reading = { five_hour: null, seven_day: null } as unknown as UsageData;

	/** Deps wired to the real cache: a read writes a reading through it. */
	function wired(label: string) {
		const account = makeAccount({ id: `codex-cadence-${label}-${Date.now()}` });
		ids.push(account.id);
		let nowMs = T0;
		let readSucceeds = true;
		// Traffic lands while the read is out; the read then keeps it rather
		// than applying its own, as the coordinator does.
		let readSuperseded = false;
		const observedAt = new Map<string, number>();
		const traffic = () => {
			usageCache.set(account.id, reading);
			observedAt.set(account.id, nowMs);
		};
		const poller = new CodexUsagePoller({
			listCodexAccounts: async () => [account],
			readUsage: async (accountId, pollRead) => {
				if (!readSucceeds) return { success: false, message: "down" };
				if (readSuperseded) {
					traffic();
					return { success: true, message: "superseded" };
				}
				usageCache.set(accountId, reading, pollRead);
				observedAt.set(accountId, nowMs);
				return { success: true, message: "ok" };
			},
			peekObservedAtMs: (accountId) => observedAt.get(accountId) ?? null,
			activeIntervalMs: () => ACTIVE_MS,
			notePollCadence: (accountId, cadenceMs, read) =>
				usageCache.notePollCadence(accountId, cadenceMs, read),
			now: () => nowMs,
			jitterFraction: () => 0,
		});
		return {
			account,
			poller,
			setNow: (ms: number) => {
				nowMs = ms;
			},
			setReadSucceeds: (value: boolean) => {
				readSucceeds = value;
			},
			setReadSuperseded: (value: boolean) => {
				readSuperseded = value;
			},
			/** A reading written outside the poller's read: traffic or a manual refresh. */
			traffic,
		};
	}

	it("a traffic reading written while a read is out keeps the cadence it was taken under", async () => {
		const w = wired("superseded");
		w.account.last_used = T0;
		await w.poller.tick();
		expect(usageCache.pollCadenceMs(w.account.id)).toBe(ACTIVE_MS);
		// Due again 20 minutes on: the account's last request makes the next
		// arm idle, and traffic answers while the read is out.
		w.setNow(T0 + 20 * 60_000);
		w.setReadSuperseded(true);
		await w.poller.tick();
		expect(usageCache.pollCadenceMs(w.account.id)).toBe(IDLE_MS);
		expect(usageCache.observationCadenceMs(w.account.id)).toBe(ACTIVE_MS);
	});

	it("a reading taken during a backoff keeps the idle cadence the backoff interrupted", async () => {
		const w = wired("backoff-idle");
		await w.poller.tick();
		expect(usageCache.pollCadenceMs(w.account.id)).toBe(IDLE_MS);
		w.setReadSucceeds(false);
		w.setNow(T0 + IDLE_MS);
		await w.poller.tick();
		// Mid-backoff, a manual refresh lands; the conversion back to a healthy
		// schedule waits for the next beat.
		w.setNow(T0 + IDLE_MS + 60_000);
		w.traffic();
		expect(usageCache.observationCadenceMs(w.account.id)).toBe(IDLE_MS);
	});

	it("a polled reading takes the cadence armed after its read", async () => {
		const w = wired("polled");
		await w.poller.tick();
		expect(usageCache.observationCadenceMs(w.account.id)).toBe(IDLE_MS);
		w.account.last_used = T0 + IDLE_MS;
		w.setNow(T0 + IDLE_MS);
		await w.poller.tick();
		expect(usageCache.observationCadenceMs(w.account.id)).toBe(ACTIVE_MS);
	});

	it("a traffic reading keeps the idle cadence it was taken under when the poller goes active", async () => {
		const w = wired("traffic");
		await w.poller.tick();
		w.setNow(T0 + 120_000);
		w.account.last_used = T0 + 119_000;
		w.traffic();
		// Pulled in by the traffic, then skipped because the traffic is fresh.
		await w.poller.tick();
		expect(w.poller.pollCadenceMs(w.account.id)).toBe(ACTIVE_MS);
		expect(usageCache.pollCadenceMs(w.account.id)).toBe(ACTIVE_MS);
		expect(usageCache.observationCadenceMs(w.account.id)).toBe(IDLE_MS);
	});

	it("a manual reading keeps the active cadence it was taken under when the poller recovers idle", async () => {
		const w = wired("manual-active");
		w.account.last_used = T0;
		await w.poller.tick();
		expect(usageCache.pollCadenceMs(w.account.id)).toBe(ACTIVE_MS);
		// Reads fail from here: backoff, due at +270 s, +630 s, then +1350 s.
		w.setReadSucceeds(false);
		for (const at of [ACTIVE_MS, 270_000, 630_000]) {
			w.setNow(T0 + at);
			await w.poller.tick();
		}
		// 17 min after the last request, a manual refresh lands.
		w.setNow(T0 + 17 * 60_000);
		w.traffic();
		await w.poller.tick();
		expect(usageCache.pollCadenceMs(w.account.id)).toBe(IDLE_MS);
		expect(usageCache.observationCadenceMs(w.account.id)).toBe(ACTIVE_MS);
	});
});

// ---------------------------------------------------------------------------
// Endpoint gating. The free usage read is a GET against chatgpt.com, so an
// account whose inference endpoint is elsewhere can never be served by it: the
// poller would spend a failed GET, one forced token refresh, and then back off
// to the 30-minute cap forever.
// ---------------------------------------------------------------------------

describe("CodexUsagePoller — non-ChatGPT endpoints", () => {
	it("never reads an account pointed at a foreign endpoint", async () => {
		const h = makeHarness([
			makeAccount({ custom_endpoint: "https://example.com/v1/responses" }),
		]);
		await h.poller.tick();
		h.setNow(T0 + IDLE_MS);
		await h.poller.tick();
		h.setNow(T0 + IDLE_MS * 3);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(0);
	});

	it("reads an account whose custom endpoint is still chatgpt.com", async () => {
		const h = makeHarness([
			makeAccount({
				custom_endpoint: "https://chatgpt.com/backend-api/codex/responses",
			}),
		]);
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("reads an account whose custom endpoint is unparseable", async () => {
		// buildUrl falls back to the default backend for an invalid endpoint, so
		// this account really does reach chatgpt.com and really is pollable.
		const h = makeHarness([makeAccount({ custom_endpoint: "not a url" })]);
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("starts fresh when an account stops pointing at a foreign endpoint", async () => {
		const h = makeHarness([
			makeAccount({ custom_endpoint: "https://example.com/v1/responses" }),
		]);
		await h.poller.tick();
		expect(h.readCalls).toHaveLength(0);
		// The operator clears the custom endpoint; the account is due immediately
		// rather than inheriting a schedule it never had.
		h.accounts[0].custom_endpoint = null;
		h.setNow(T0 + 1_000);
		await h.poller.tick();
		expect(h.readCalls).toEqual(["acct-1"]);
	});

	it("logs the skip without the endpoint's credentials", async () => {
		// validateEndpointUrl checks protocol and hostname only, so a stored
		// endpoint may legitimately carry userinfo or a query string. Logger does
		// no redaction, so the line must name the HOST and nothing else.
		const lines: string[] = [];
		const infoSpy = spyOn(Logger.prototype, "info").mockImplementation(((
			...args: unknown[]
		) => {
			lines.push(args.map((a) => String(a)).join(" "));
		}) as unknown as Logger["info"]);
		try {
			const h = makeHarness([
				makeAccount({
					custom_endpoint:
						"https://gateway.example/v1/responses?api_key=supersecret",
				}),
			]);
			await h.poller.tick();
		} finally {
			infoSpy.mockRestore();
		}

		const joined = lines.join("\n");
		expect(joined).toContain("gateway.example");
		expect(joined).not.toContain("supersecret");
		expect(joined).not.toContain("api_key");
	});
});
