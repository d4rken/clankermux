/**
 * The usage-ceiling resolver, its terminal response, and the paths that pick
 * an account outside the gate chain: affinity re-pointing, the last-attempt
 * predicate, the burst hold and the cooled-sibling resolver.
 */
import { afterEach, describe, expect, it, mock } from "bun:test";
import { SessionStrategy } from "@clankermux/load-balancer";
import { getFreshRoutingCapacity, usageCache } from "@clankermux/providers";
import type { Account, RequestMeta } from "@clankermux/types";
import { createAdmissionGates } from "../admission-gates";
import { resetHoldSlots } from "../handlers/burst-cooldown";
import { resolveTransientlyCooledFamilySibling } from "../handlers/family-weekly-gate";
import { holdAndRetryCacheAccount } from "../handlers/transparent-retry";
import {
	createUsageCeilingResponse,
	resolveUsageCeiling,
	setUsageCeilingCadenceSource,
	type UsageCeilingExcludedAccount,
	usageCeilingRoutingCapacity,
} from "../usage-ceiling";
import { installGateRoute } from "./fixtures/gate-routing";
import { makeAccount } from "./fixtures/proxy-terminal-harness";

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

const seeded = new Set<string>();
afterEach(() => {
	for (const id of seeded) usageCache.delete(id);
	seeded.clear();
	setUsageCeilingCadenceSource(null);
	resetHoldSlots();
});

function seedAnthropic(id: string, fiveHour: number, weekly: number): void {
	seeded.add(id);
	usageCache.set(id, {
		five_hour: { utilization: fiveHour, resets_at: iso(Date.now() + 2 * HOUR) },
		seven_day: { utilization: weekly, resets_at: iso(Date.now() + 90 * HOUR) },
	} as never);
}

function excluded(
	name: string,
	recoveryAtMs: number | null,
): UsageCeilingExcludedAccount {
	return {
		account: makeAccount({ name }),
		blockers: [
			recoveryAtMs === null
				? {
						axis: "weekly",
						reason: "usage_unknown",
						utilization: null,
						resetAtMs: null,
					}
				: {
						axis: "five_hour",
						reason: "at_ceiling",
						utilization: 70,
						resetAtMs: recoveryAtMs,
					},
		],
		recoveryAtMs,
		ceilings: { fiveHourPct: 60, weeklyPct: 80 },
	};
}

describe("createUsageCeilingResponse", () => {
	const now = 1_800_000_000_000;

	it("advertises a near recovery as it is", async () => {
		const response = createUsageCeilingResponse(
			[excluded("A", now + 20_500)],
			"claude-sonnet-4-5",
			now,
		);
		expect(response.status).toBe(429);
		expect(response.headers.get("retry-after")).toBe("21");
		const body = (await response.json()) as {
			error: { type: string; earliest_known_reset_at: string };
		};
		expect(body.error.type).toBe("rate_limit_error");
		expect(body.error.earliest_known_reset_at).toBe(iso(now + 20_500));
	});

	it("clamps a far recovery to a re-check and keeps it in the body", async () => {
		const response = createUsageCeilingResponse(
			[excluded("A", now + 3 * HOUR), excluded("B", now + 2 * HOUR)],
			null,
			now,
		);
		const retryAfter = Number(response.headers.get("retry-after"));
		expect(retryAfter).toBeGreaterThanOrEqual(45);
		expect(retryAfter).toBeLessThanOrEqual(55);
		const body = (await response.json()) as {
			error: { earliest_known_reset_at: string; message: string };
		};
		expect(body.error.earliest_known_reset_at).toBe(iso(now + 2 * HOUR));
		expect(body.error.message).toContain("A (5h at 70%)");
	});

	it("falls back to the default re-check when nothing is dated", async () => {
		const response = createUsageCeilingResponse(
			[excluded("A", null)],
			null,
			now,
		);
		expect(response.headers.get("retry-after")).toBe("60");
		const body = (await response.json()) as {
			error: {
				earliest_known_reset_at: string | null;
				excluded_accounts: Array<{
					recovers_at: string | null;
					blockers: Array<{ reason: string; ceiling_pct: number }>;
				}>;
			};
		};
		expect(body.error.earliest_known_reset_at).toBeNull();
		expect(body.error.excluded_accounts[0]).toMatchObject({
			recovers_at: null,
			blockers: [{ reason: "usage_unknown", ceiling_pct: 80 }],
		});
	});

	it("dates the pool by the earliest account that has a date", async () => {
		const response = createUsageCeilingResponse(
			[excluded("A", null), excluded("B", now + 30_000)],
			null,
			now,
		);
		expect(response.headers.get("retry-after")).toBe("30");
	});
});

describe("usageCeilingRoutingCapacity", () => {
	const signalOf = (id: string, now: number) =>
		getFreshRoutingCapacity(usageCache, id, "anthropic", now, 180_000);

	it("passes the signal through for an account without a ceiling", () => {
		const account = makeAccount({ id: "routing-free" });
		seedAnthropic(account.id, 10, 50);
		const now = Date.now();
		const signal = signalOf(account.id, now);
		expect(usageCeilingRoutingCapacity(account, signal, now)).toEqual({
			signal,
			ceilingHold: null,
		});
	});

	it("measures the weekly window to the ceiling", () => {
		const account = makeAccount({
			id: "routing-capped",
			usage_ceiling_weekly_pct: 60,
		});
		seedAnthropic(account.id, 10, 50);
		const now = Date.now();
		const capacity = usageCeilingRoutingCapacity(
			account,
			signalOf(account.id, now),
			now,
		);
		expect(capacity.ceilingHold).toBeNull();
		expect(capacity.signal).toMatchObject({
			weeklyHeadroom: 10,
			minHeadroom: 10,
			sessionHeadroom: 90,
		});
	});

	it("dates a hold at the ceiling by the window's reset", () => {
		const account = makeAccount({
			id: "routing-held",
			usage_ceiling_weekly_pct: 50,
		});
		seedAnthropic(account.id, 10, 55);
		const now = Date.now();
		const capacity = usageCeilingRoutingCapacity(
			account,
			signalOf(account.id, now),
			now,
		);
		expect(capacity.signal?.weeklyHeadroom).toBe(0);
		expect(capacity.ceilingHold?.recoveryAtMs).toBeGreaterThan(now + 80 * HOUR);
	});

	it("holds an unread ceilinged account with no recovery and no signal", () => {
		const account = makeAccount({
			id: "routing-unread",
			usage_ceiling_weekly_pct: 50,
		});
		expect(usageCeilingRoutingCapacity(account, null, Date.now())).toEqual({
			signal: null,
			ceilingHold: { recoveryAtMs: null },
		});
	});
});

describe("resolveUsageCeiling", () => {
	it("is null for an account without a ceiling", () => {
		const account = makeAccount();
		seedAnthropic(account.id, 99, 99);
		expect(resolveUsageCeiling(account, null)).toBeNull();
	});

	it("holds a ceilinged account whose provider has no usage evidence", () => {
		const account = makeAccount({
			provider: "openrouter",
			usage_ceiling_weekly_pct: 50,
		});
		const evaluation = resolveUsageCeiling(account, null);
		expect(evaluation?.eligible).toBe(false);
		expect(evaluation?.requestBlockers).toEqual([
			{
				axis: "weekly",
				reason: "usage_unknown",
				utilization: null,
				resetAtMs: null,
			},
		]);
	});

	it("bounds a Codex reading by the cadence its poller reports", () => {
		const account = makeAccount({
			provider: "codex",
			usage_ceiling_weekly_pct: 80,
		});
		seeded.add(account.id);
		usageCache.setWithAgeForTests(
			account.id,
			{
				seven_day: { utilization: 20, resets_at: iso(Date.now() + 90 * HOUR) },
			} as never,
			10 * MIN,
		);
		// Without a source the active cadence applies: 2 x 90 s.
		expect(resolveUsageCeiling(account, null)?.eligible).toBe(false);
		setUsageCeilingCadenceSource({
			activeIntervalMs: () => 90_000,
			codexPollCadenceMs: (id) => (id === account.id ? 9 * MIN : null),
		});
		expect(resolveUsageCeiling(account, null)?.eligible).toBe(true);
	});
});

describe("admission gates", () => {
	function meta(): RequestMeta {
		return {
			id: "req-ceiling",
			method: "POST",
			path: "/v1/messages",
			timestamp: Date.now(),
			affinityKey: "conversation",
			affinityScope: "claude_session",
		};
	}

	function gatesFor(
		requestMeta: RequestMeta,
		accounts: Account[],
		strategy?: SessionStrategy,
	) {
		installGateRoute(requestMeta, accounts, "claude-sonnet-4-5");
		return createAdmissionGates({
			requestMeta,
			gateTokenEstimate: 1,
			isSyntheticProbeRequest: false,
			config: {
				getUsageThrottlingFiveHourEnabled: () => false,
				getUsageThrottlingWeeklyEnabled: () => false,
			} as never,
			strategy,
		});
	}

	it("re-points a conversation pinned to an account held at its ceiling", () => {
		const pinned = makeAccount({ id: "ceiling-pinned", priority: 0 });
		const peer = makeAccount({ id: "ceiling-peer", priority: 1 });
		seedAnthropic(pinned.id, 70, 10);
		seedAnthropic(peer.id, 10, 10);
		const strategy = new SessionStrategy();
		const first = meta();
		expect(strategy.select([pinned, peer], first)[0].id).toBe(pinned.id);

		pinned.usage_ceiling_5h_pct = 60;
		const request = meta();
		const selected = strategy.select([pinned, peer], request);
		expect(selected[0].id).toBe(pinned.id);
		const gates = gatesFor(request, [pinned, peer], strategy);
		const candidates = gates.applyUsageCeilingGate(selected);
		expect(candidates.map((a) => a.id)).toEqual([peer.id]);
		gates.reconcileAffinity(candidates);

		// The conversation stays on the peer once the ceiling lifts.
		pinned.usage_ceiling_5h_pct = null;
		expect(strategy.select([pinned, peer], meta())[0].id).toBe(peer.id);
	});

	it("records what the gate held, with the blockers that refused the request", () => {
		const held = makeAccount({ name: "Owner", usage_ceiling_weekly_pct: 50 });
		seedAnthropic(held.id, 10, 55);
		const gates = gatesFor(meta(), [held]);
		expect(gates.applyUsageCeilingGate([held])).toEqual([]);
		expect(gates.usageCeilingExcludedAccounts).toHaveLength(1);
		expect(gates.usageCeilingExcludedAccounts[0]).toMatchObject({
			account: { id: held.id },
			blockers: [{ axis: "weekly", reason: "at_ceiling", utilization: 55 }],
			ceilings: { fiveHourPct: null, weeklyPct: 50 },
		});
	});

	it("reserves the weekly tail below the ceiling for pool liveness", () => {
		// Weekly at 50% leaves 10 points to a ceiling of 60, inside the 20-point
		// reserve; the uncapped peer can absorb.
		const capped = makeAccount({
			id: "liveness-capped",
			usage_ceiling_weekly_pct: 60,
		});
		const peer = makeAccount({ id: "liveness-peer" });
		seedAnthropic(capped.id, 10, 50);
		seedAnthropic(peer.id, 10, 10);
		const gates = gatesFor(meta(), [capped, peer]);
		expect(
			gates.applySoftDemotionReorder([capped, peer]).map((a) => a.id),
		).toEqual([peer.id, capped.id]);
		expect(gates.softDemotionReasons.get(capped.id)).toBe("pool liveness");

		capped.usage_ceiling_weekly_pct = null;
		expect(
			gates.applySoftDemotionReorder([capped, peer]).map((a) => a.id),
		).toEqual([capped.id, peer.id]);
	});

	it("reserves the 5h tail below the ceiling for the protected family", () => {
		// 5h at 10% leaves 20 points to a ceiling of 30, inside the 25-point band.
		const capped = makeAccount({
			id: "reservation-capped",
			usage_ceiling_5h_pct: 30,
		});
		const peer = makeAccount({ id: "reservation-peer" });
		seedAnthropic(capped.id, 10, 10);
		seedAnthropic(peer.id, 10, 10);
		const gates = gatesFor(meta(), [capped, peer]);
		expect(
			gates.applySoftDemotionReorder([capped, peer]).map((a) => a.id),
		).toEqual([peer.id, capped.id]);
		expect(gates.softDemotionReasons.get(capped.id)).toBe("family reservation");
	});

	it("reserves nothing for a protected family held at its scoped ceiling", () => {
		const capped = makeAccount({
			id: "reservation-fable-held",
			usage_ceiling_5h_pct: 30,
			usage_ceiling_weekly_pct: 60,
		});
		const peer = makeAccount({ id: "reservation-fable-peer" });
		seeded.add(capped.id);
		usageCache.set(capped.id, {
			five_hour: { utilization: 10, resets_at: iso(Date.now() + 2 * HOUR) },
			seven_day: { utilization: 10, resets_at: iso(Date.now() + 90 * HOUR) },
			limits: [
				{
					kind: "weekly_scoped",
					group: "weekly",
					percent: 65,
					severity: "normal",
					resets_at: iso(Date.now() + 90 * HOUR),
					scope: { model: { id: null, display_name: "Fable" }, surface: null },
					is_active: false,
				},
			],
		} as never);
		seedAnthropic(peer.id, 10, 10);
		const gates = gatesFor(meta(), [capped, peer]);
		expect(
			gates.applySoftDemotionReorder([capped, peer]).map((a) => a.id),
		).toEqual([capped.id, peer.id]);
	});

	it("treats a remaining candidate held at its ceiling as unattemptable", () => {
		const head = makeAccount({ id: "ceiling-head" });
		const tail = makeAccount({ id: "ceiling-tail", usage_ceiling_5h_pct: 60 });
		seedAnthropic(head.id, 10, 10);
		seedAnthropic(tail.id, 70, 10);
		const gates = gatesFor(meta(), [head, tail]);
		expect(gates.everyRemainingCandidateUnattemptable([head, tail], 0)).toBe(
			true,
		);
		tail.usage_ceiling_5h_pct = 80;
		expect(gates.everyRemainingCandidateUnattemptable([head, tail], 0)).toBe(
			false,
		);
	});
});

describe("holds", () => {
	it("the burst hold re-probes nothing on an account held at its ceiling", async () => {
		const reprobe = mock(async () => ({ kind: "throttled" as const }));
		const result = await holdAndRetryCacheAccount({
			account: makeAccount(),
			confidence: "fresh_headroom",
			signal: new AbortController().signal,
			reprobe,
			usageCeilingHeld: () => true,
			maxHoldMs: 1_000,
			jitterMs: 0,
		});
		expect(result).toBeNull();
		expect(reprobe).not.toHaveBeenCalled();
	});

	it("a sibling held at its ceiling is never a cooled family sibling", () => {
		const now = Date.now();
		const sibling = makeAccount({ rate_limited_until: now + 30_000 });
		expect(
			resolveTransientlyCooledFamilySibling(
				sibling,
				"fable",
				null,
				sibling.rate_limited_until,
				null,
				now,
			),
		).not.toBeNull();
		expect(
			resolveTransientlyCooledFamilySibling(
				sibling,
				"fable",
				null,
				sibling.rate_limited_until,
				null,
				now,
				true,
			),
		).toBeNull();
	});
});
