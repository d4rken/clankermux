/**
 * The pooled figure must be the class's BEST headroom, must never evict a cache
 * entry account selection depends on, and must never manufacture a zero.
 *
 * Each of those has a specific failure it pins. Reporting the worst member (or a
 * mean) would raise an alarm for a spent account the router is already routing
 * around. Reading through `getFreshPollCapacity` would evict entries out from under
 * selection, because that helper uses the evicting accessors. And folding an
 * unreadable account in as if it were exhausted would put a 100% meter on screen
 * while the pool was still serving.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { usageCache } from "@clankermux/providers";
import type { Account } from "@clankermux/types";
import { computePoolHeadroom } from "../pool-headroom";

const NOW = Date.now();
const HOUR_MS = 3_600_000;

const seeded: string[] = [];

afterEach(() => {
	// The cache is a process-wide singleton; leaking entries would silently
	// change what a later test in the same process observes.
	for (const id of seeded.splice(0)) usageCache.delete(id);
});

/**
 * The usage cache is a process-wide singleton shared with every other suite in
 * this run, so every id here is namespaced. Short bare names like "a" or
 * "claude" would be a live collision hazard against another file's fixtures.
 */
const key = (id: string): string => `phs-${id}`;

function account(id: string, provider = "anthropic"): Account {
	return { id: key(id), name: id, provider } as unknown as Account;
}

/** Seed the shared cache with flat Anthropic-shaped windows. */
function seed(
	id: string,
	windows: {
		fiveHourPct?: number | null;
		fiveHourResetMs?: number | null;
		weeklyPct?: number;
		weeklyResetMs?: number | null;
		codexCredits?: { hasCredits: boolean; unlimited: boolean };
	},
): void {
	seeded.push(key(id));
	usageCache.set(key(id), {
		five_hour:
			windows.fiveHourPct == null
				? null
				: {
						utilization: windows.fiveHourPct,
						resets_at:
							windows.fiveHourResetMs == null
								? null
								: new Date(windows.fiveHourResetMs).toISOString(),
					},
		seven_day: {
			utilization: windows.weeklyPct ?? 0,
			resets_at:
				windows.weeklyResetMs == null
					? null
					: new Date(windows.weeklyResetMs).toISOString(),
		},
		...(windows.codexCredits
			? {
					codexCredits: {
						...windows.codexCredits,
						balance: null,
						planType: "pro",
						weeklyUsedPct: null,
					},
				}
			: {}),
	} as never);
}

const noHeaders = new Headers();

describe("computePoolHeadroom", () => {
	it("reports the BEST headroom in the class, not the worst or the mean", () => {
		seed("a", { weeklyPct: 10, weeklyResetMs: NOW + 48 * HOUR_MS });
		seed("b", { weeklyPct: 60, weeklyResetMs: NOW + 48 * HOUR_MS });
		seed("c", { weeklyPct: 95, weeklyResetMs: NOW + 2 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("a"),
			[account("a"), account("b"), account("c")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(90);
		expect(figures.weekly?.complete).toBe(true);
	});

	it("takes the reset of the member that WON, not the soonest in the class", () => {
		// Pairing the best member's utilization with a spent sibling's imminent
		// reset would tell the client it is nearly through a window it has barely
		// started, and suppress pacing warnings for the rest of the window.
		seed("best", { weeklyPct: 10, weeklyResetMs: NOW + 48 * HOUR_MS });
		seed("spent", { weeklyPct: 99, weeklyResetMs: NOW + HOUR_MS });

		const figures = computePoolHeadroom(
			account("best"),
			[account("best"), account("spent")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.resetMs).toBe(NOW + 48 * HOUR_MS);
	});

	it("falls back to the soonest reset once the whole class is tied at spent", () => {
		// All tied at zero headroom, so the tie-break degenerates to exactly the
		// question the user is asking: when does the block lift?
		seed("x", { weeklyPct: 100, weeklyResetMs: NOW + 30 * HOUR_MS });
		seed("y", { weeklyPct: 100, weeklyResetMs: NOW + 3 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("x"),
			[account("x"), account("y")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(0);
		expect(figures.weekly?.resetMs).toBe(NOW + 3 * HOUR_MS);
	});

	it("ignores accounts from a different servable class", () => {
		// A GPT account cannot cover for a Claude request, so folding its headroom
		// in would claim a failover that cannot happen.
		seed("claude", { weeklyPct: 90, weeklyResetMs: NOW + 48 * HOUR_MS });
		seed("gpt", { weeklyPct: 5, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("claude"),
			[account("claude"), account("gpt", "codex")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(10);
	});

	it("includes the serving account even when it is not among the candidates", () => {
		// The burst hold reprobes an affinity-pinned account regardless of gate
		// position, so a figure that excluded the account which just served would
		// contradict itself.
		seed("serving", { weeklyPct: 20, weeklyResetMs: NOW + 48 * HOUR_MS });
		seed("other", { weeklyPct: 70, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("serving"),
			[account("other")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(80);
	});

	it("marks the window incomplete when a member has no cache entry", () => {
		seed("known", { weeklyPct: 40, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("known"),
			[account("known"), account("never-seeded")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(60);
		expect(figures.weekly?.complete).toBe(false);
	});

	it("returns null for a window no member could speak for", () => {
		// Null is what stops the writers emitting anything, so this is the path
		// that guarantees an unreadable pool leaves the upstream headers alone
		// rather than reporting a fabricated zero.
		const figures = computePoolHeadroom(
			account("unseeded"),
			[account("unseeded")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly).toBeNull();
		expect(figures.session).toBeNull();
	});

	it("does not evict the entries it reads", () => {
		// The regression that matters most here: selection reads the same cache,
		// and an observer that evicts would degrade routing every time a response
		// was forwarded.
		//
		// The entry is aged past the cache's own 10-minute TTL on purpose. On a
		// FRESH entry the evicting and non-evicting accessors behave identically,
		// so this assertion would pass against a `getFreshPollCapacity` implementation
		// and prove nothing. Past the TTL they diverge: `get()` drops the entry as
		// a side effect of reading it, `peekUsageView()` leaves it in place.
		const aged = 15 * 60_000;
		const clock = spyOn(Date, "now").mockReturnValue(NOW - aged);
		seed("keep-me", { weeklyPct: 40, weeklyResetMs: NOW + 48 * HOUR_MS });
		clock.mockRestore();

		const figures = computePoolHeadroom(
			account("keep-me"),
			[account("keep-me")],
			noHeaders,
			NOW,
		);

		// Too stale to contribute...
		expect(figures.weekly).toBeNull();
		// ...but still there for the routing path that owns it.
		expect(usageCache.peekWithAge(key("keep-me"))).not.toBeNull();
	});

	it("treats a codex account holding credits as unreadable for the weekly window", () => {
		// Credits let an account serve past 100% while still reporting 100%, so
		// its reading cannot bound anything and must not be allowed to assert an
		// exhausted pool.
		seed("codex-credits", {
			weeklyPct: 100,
			weeklyResetMs: NOW + 48 * HOUR_MS,
			codexCredits: { hasCredits: true, unlimited: false },
		});

		const figures = computePoolHeadroom(
			account("codex-credits", "codex"),
			[account("codex-credits", "codex")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly).toBeNull();
	});

	it("lets the wire reading override a stale-OPTIMISTIC cache entry", () => {
		// The dangerous direction. The cache entry may be up to the freshness
		// bound old; the response being forwarded is authoritative for that
		// account right now. Taking whichever looked better would show a
		// comfortable meter for an account that just reported itself nearly spent.
		seed("serving", { weeklyPct: 10, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("serving"),
			[account("serving")],
			new Headers({
				"anthropic-ratelimit-unified-7d-status": "allowed",
				"anthropic-ratelimit-unified-7d-utilization": "0.90",
				"anthropic-ratelimit-unified-7d-reset": String(
					Math.floor((NOW + 48 * HOUR_MS) / 1000),
				),
			}),
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(10);
	});

	it("keeps a credit-bearing account unreadable even when the wire reports 100%", () => {
		// "Cannot be bounded by a quota reading" is a property of the ACCOUNT, not
		// of the evidence, so a fresher reading must not resolve it. Letting the
		// wire through here would make a credit-bearing account — one that can
		// keep serving at 100% — the proof that the pool is exhausted.
		seed("credits", {
			weeklyPct: 100,
			weeklyResetMs: NOW + 48 * HOUR_MS,
			codexCredits: { hasCredits: true, unlimited: false },
		});

		const figures = computePoolHeadroom(
			account("credits", "codex"),
			[account("credits", "codex")],
			new Headers({
				"x-codex-primary-window-minutes": "10080",
				"x-codex-primary-used-percent": "100",
				"x-codex-primary-reset-at": String(
					Math.floor((NOW + 48 * HOUR_MS) / 1000),
				),
			}),
			NOW,
		);

		expect(figures.weekly).toBeNull();
	});

	it("reads a wire utilization that arrived without its status header", () => {
		// The claim enumerator keys off `-status` lines while the writer gates on
		// `-utilization`. If the reader used the enumerator, a status-less claim
		// would be missed here, a worse cached value would win, and the client
		// would be handed a HIGHER utilization than the account reported.
		seed("serving", { weeklyPct: 80, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("serving"),
			[account("serving")],
			new Headers({
				"anthropic-ratelimit-unified-7d-utilization": "0.20",
				"anthropic-ratelimit-unified-7d-reset": String(
					Math.floor((NOW + 48 * HOUR_MS) / 1000),
				),
			}),
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(80);
	});

	it("does not read a codex weekly slot that sent no used-percent as zero", () => {
		seed("serving", { weeklyPct: 60, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("serving", "codex"),
			[account("serving", "codex")],
			new Headers({
				"x-codex-primary-window-minutes": "10080",
				"x-codex-primary-reset-at": String(
					Math.floor((NOW + 48 * HOUR_MS) / 1000),
				),
			}),
			NOW,
		);

		// Falls back to the cached 60% rather than reading the absent header as 0.
		expect(figures.weekly?.headroomPct).toBe(40);
	});

	it("still reports the winner's headroom when only a sibling has a reset", () => {
		// Abandoning the rewrite here would leave the client showing the serving
		// account's exhaustion while the pool demonstrably had room. The displayed
		// percentage comes from the utilization alone, so the number is kept and
		// the reset degrades to the soonest one available in the class.
		seed("spent", { weeklyPct: 100, weeklyResetMs: NOW + 12 * HOUR_MS });
		seed("roomy", { weeklyPct: 20, weeklyResetMs: null });

		const figures = computePoolHeadroom(
			account("spent"),
			[account("spent"), account("roomy")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(80);
		expect(figures.weekly?.resetMs).toBe(NOW + 12 * HOUR_MS);
	});

	it("prefers the serving account's own wire reading over a stale cached one", () => {
		// The response being forwarded is strictly fresher than anything the cache
		// can hold for that account.
		seed("serving", { weeklyPct: 80, weeklyResetMs: NOW + 48 * HOUR_MS });

		const figures = computePoolHeadroom(
			account("serving"),
			[account("serving")],
			new Headers({
				"anthropic-ratelimit-unified-7d-status": "allowed",
				"anthropic-ratelimit-unified-7d-utilization": "0.30",
				"anthropic-ratelimit-unified-7d-reset": String(
					Math.floor((NOW + 48 * HOUR_MS) / 1000),
				),
			}),
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(70);
	});

	it("counts a codex member, whose payload reports no 5h window, as full 5h room", () => {
		seed("codex", {
			fiveHourPct: null,
			weeklyPct: 50,
			weeklyResetMs: NOW + 48 * HOUR_MS,
		});

		const figures = computePoolHeadroom(
			account("codex", "codex"),
			[account("codex", "codex")],
			noHeaders,
			NOW,
		);

		expect(figures.session).toEqual({
			headroomPct: 100,
			resetMs: null,
			complete: true,
		});
		expect(figures.weekly?.headroomPct).toBe(50);
	});

	describe("a member with no 5h window", () => {
		const maxFiveHourResetMs = Math.floor((NOW + HOUR_MS) / 1000) * 1000;
		const maxWire = new Headers({
			"anthropic-ratelimit-unified-5h-status": "allowed",
			"anthropic-ratelimit-unified-5h-utilization": "0.95",
			"anthropic-ratelimit-unified-5h-reset": String(maxFiveHourResetMs / 1000),
		});
		const seedMax = () =>
			seed("max", {
				fiveHourPct: 95,
				fiveHourResetMs: maxFiveHourResetMs,
				weeklyPct: 40,
				weeklyResetMs: NOW + 48 * HOUR_MS,
			});

		it("gives a mixed class full 5h room, paired with the sibling's reset", () => {
			seedMax();
			seed("ultra", { weeklyPct: 30, weeklyResetMs: NOW + 48 * HOUR_MS });

			const figures = computePoolHeadroom(
				account("max"),
				[account("max"), account("ultra")],
				maxWire,
				NOW,
			);

			expect(figures.session?.headroomPct).toBe(100);
			expect(figures.session?.resetMs).toBe(maxFiveHourResetMs);
			expect(figures.session?.complete).toBe(true);
		});

		it("leaves a stale one unknown rather than unused", () => {
			seedMax();
			// Inside the view's horizon, past this module's freshness bound.
			const clock = spyOn(Date, "now").mockReturnValue(NOW - 5 * 60_000);
			seed("ultra", { weeklyPct: 30, weeklyResetMs: NOW + 48 * HOUR_MS });
			clock.mockRestore();

			const figures = computePoolHeadroom(
				account("max"),
				[account("max"), account("ultra")],
				maxWire,
				NOW,
			);

			expect(figures.session?.headroomPct).toBe(5);
			expect(figures.session?.complete).toBe(false);
		});

		it("leaves a window that came back with no usable reading unknown", () => {
			const id = key("returned");
			seeded.push(id);
			usageCache.startPolling(
				id,
				async () => "token",
				"anthropic",
				90_000,
				null,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ initialDelayMs: 10 * HOUR_MS },
			);
			try {
				const now = Date.now();
				usageCache.setWithAgeForTests(
					id,
					{
						five_hour: {
							utilization: 99,
							resets_at: new Date(now + HOUR_MS).toISOString(),
						},
						seven_day: {
							utilization: 30,
							resets_at: new Date(now + 48 * HOUR_MS).toISOString(),
						},
					} as never,
					30_000,
				);
				const epoch = usageCache.usageHeaderEpoch(id);
				usageCache.recordUsageHeaders(id, epoch, [], now - 20_000, "absent");
				usageCache.recordUsageHeaders(id, epoch, [], now - 10_000, "present");

				const figures = computePoolHeadroom(
					account("returned"),
					[account("returned")],
					noHeaders,
					now,
				);

				expect(figures.session).toBeNull();
				expect(figures.weekly?.headroomPct).toBe(70);
			} finally {
				usageCache.stopPolling(id);
			}
		});
	});

	it("pools the session window independently of the weekly one", () => {
		seed("a", {
			fiveHourPct: 70,
			fiveHourResetMs: NOW + HOUR_MS,
			weeklyPct: 90,
			weeklyResetMs: NOW + 48 * HOUR_MS,
		});
		seed("b", {
			fiveHourPct: 15,
			fiveHourResetMs: NOW + 2 * HOUR_MS,
			weeklyPct: 95,
			weeklyResetMs: NOW + 48 * HOUR_MS,
		});

		const figures = computePoolHeadroom(
			account("a"),
			[account("a"), account("b")],
			noHeaders,
			NOW,
		);

		expect(figures.session?.headroomPct).toBe(85);
		expect(figures.session?.resetMs).toBe(NOW + 2 * HOUR_MS);
		expect(figures.weekly?.headroomPct).toBe(10);
	});

	it("drops a reset that is already in the past", () => {
		seed("a", { weeklyPct: 40, weeklyResetMs: NOW - HOUR_MS });

		const figures = computePoolHeadroom(
			account("a"),
			[account("a")],
			noHeaders,
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBe(60);
		expect(figures.weekly?.resetMs).toBeNull();
	});

	it("counts a member whose weekly comes fresh from response headers", () => {
		const id = key("hdr-fed");
		seeded.push(id);
		usageCache.startPolling(
			id,
			async () => "token",
			"anthropic",
			90_000,
			null,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ initialDelayMs: 10 * HOUR_MS },
		);
		try {
			const weeklyResetMs = Math.floor((NOW + 48 * HOUR_MS) / 1000) * 1000;
			// Five minutes old: past this module's bound on its own.
			usageCache.setWithAgeForTests(
				id,
				{
					five_hour: null,
					seven_day: {
						utilization: 90,
						resets_at: new Date(weeklyResetMs).toISOString(),
					},
				} as never,
				300_000,
			);
			usageCache.recordUsageHeaders(
				id,
				usageCache.usageHeaderEpoch(id),
				[
					{
						claim: "7d",
						status: "allowed",
						utilization: 0.92,
						resetMs: weeklyResetMs,
						surpassedThreshold: null,
					},
				],
				Date.now(),
			);

			const figures = computePoolHeadroom(
				account("hdr-fed"),
				[account("hdr-fed")],
				noHeaders,
				Date.now(),
			);

			expect(figures.weekly?.headroomPct).toBe(8);
		} finally {
			usageCache.stopPolling(id);
		}
	});
});

describe("computePoolHeadroom with usage ceilings", () => {
	function capped(
		id: string,
		ceilings: { fiveHour?: number; weekly?: number },
		provider = "anthropic",
	): Account {
		return {
			...account(id, provider),
			usage_ceiling_5h_pct: ceilings.fiveHour ?? null,
			usage_ceiling_weekly_pct: ceilings.weekly ?? null,
		} as Account;
	}

	it("measures the serving account's wire reading to its ceiling", () => {
		// The cache says 10%, the response 50%, the ceiling 60: 10 points left,
		// which beats a peer with 5.
		seed("ceil-serving", { weeklyPct: 10, weeklyResetMs: NOW + 48 * HOUR_MS });
		seed("ceil-peer", { weeklyPct: 95, weeklyResetMs: NOW + 48 * HOUR_MS });
		const serving = capped("ceil-serving", { weekly: 60 });

		const figures = computePoolHeadroom(
			serving,
			[serving, account("ceil-peer")],
			new Headers({
				"anthropic-ratelimit-unified-7d-status": "allowed",
				"anthropic-ratelimit-unified-7d-utilization": "0.50",
				"anthropic-ratelimit-unified-7d-reset": String(
					Math.floor((NOW + 48 * HOUR_MS) / 1000),
				),
			}),
			NOW,
		);

		expect(figures.weekly?.headroomPct).toBeCloseTo(10, 9);
	});

	it("measures a candidate's cached 5h reading to its 5h ceiling", () => {
		seed("ceil-5h", {
			fiveHourPct: 20,
			fiveHourResetMs: NOW + 2 * HOUR_MS,
			weeklyPct: 10,
			weeklyResetMs: NOW + 48 * HOUR_MS,
		});
		const member = capped("ceil-5h", { fiveHour: 50 });

		const figures = computePoolHeadroom(member, [member], noHeaders, NOW);

		expect(figures.session?.headroomPct).toBe(30);
		// No weekly ceiling: the weekly window still runs to 100.
		expect(figures.weekly?.headroomPct).toBe(90);
	});

	it("bounds a credit-bearing weekly window by its ceiling", () => {
		seed("ceil-credits", {
			weeklyPct: 70,
			weeklyResetMs: NOW + 48 * HOUR_MS,
			codexCredits: { hasCredits: true, unlimited: false },
		});
		const member = capped("ceil-credits", { weekly: 80 }, "codex");

		const figures = computePoolHeadroom(member, [member], noHeaders, NOW);

		expect(figures.weekly?.headroomPct).toBe(10);
		expect(figures.weekly?.complete).toBe(true);
	});

	it("keeps a ceilinged account's verified-absent 5h window open", () => {
		seed("ceil-ultra", {
			fiveHourPct: null,
			weeklyPct: 10,
			weeklyResetMs: NOW + 48 * HOUR_MS,
		});
		const member = capped("ceil-ultra", { fiveHour: 50 });

		const figures = computePoolHeadroom(member, [member], noHeaders, NOW);

		expect(figures.session?.headroomPct).toBe(100);
	});
});
