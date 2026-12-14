/**
 * The read model behind `/public/v1/status` and `/public/v1/accounts`.
 *
 * Two rules are what this service exists for, and both are asserted directly:
 *
 *  - NO PROVIDER I/O. A widget GET must never cause an upstream call. The
 *    management accounts handler kicks off background refreshes and is
 *    therefore unusable here; the usage cache is read through a NON-EVICTING
 *    peek, so a widget polling every few seconds cannot perturb the cache the
 *    routing layer reads.
 *  - NO SECOND SET OF RULES. Exhaustion, rate-limit presentation and the
 *    routing prediction come from the same helpers `/api/accounts` and
 *    `/health` use. The tests below pin the OUTCOMES so a divergence shows up
 *    as a failure rather than as a device quietly disagreeing with the
 *    dashboard.
 *
 * The remaining cases are the reshaped contract's own decisions: one window
 * vocabulary instead of three representations, the aggregate counts that make
 * a mean interpretable, the EARLIEST reset rather than a mean of instants, and
 * the two orthogonal axes (availability, credential) that replaced a single
 * conflated health field.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@clankermux/config";
import type { DatabaseOperations } from "@clankermux/database";
import { BunSqlAdapter, ensureSchema } from "@clankermux/database";
import { LeastUsedStrategy } from "@clankermux/load-balancer";
import { USAGE_CACHE_TTL_MS, usageCache } from "@clankermux/providers";
import {
	applyProviderOverloadCooldown,
	clearProviderOverloadCooldown,
} from "@clankermux/proxy";
import type {
	Account,
	AnthropicUsageData,
	LoadBalancingStrategy,
	ZaiUsageData,
} from "@clankermux/types";
import { toPublicAccountsDto } from "../../handlers/public/dto";
import {
	attachWindowForecasts,
	clampPct,
	createPublicSnapshotReader,
	earliestPoolRecoveryMs,
	type PublicWindowSnapshot,
	resolveCredentialState,
} from "../public-snapshot";

const NOW = 1_700_000_000_000;

let db: Database;
let adapter: BunSqlAdapter;

/** Only the two methods the snapshot reader touches. */
function fakeDbOps(): DatabaseOperations {
	return {
		getAdapter: () => adapter,
		// The prediction service reads stored usage snapshots; an empty result
		// means every account simply gets no prediction.
		getLatestUsageSnapshots: async () => [],
		getUsageSnapshotRepository: () => ({
			getSince: async () => [],
		}),
		// biome-ignore lint/suspicious/noExplicitAny: narrow fake, not the real class
	} as any;
}

/** Only the two getters the routing prediction reads. */
const fakeConfig = {
	getUsageThrottlingFiveHourEnabled: () => false,
	getUsageThrottlingWeeklyEnabled: () => false,
} as unknown as Config;

/** The same two getters, with proactive usage throttling switched on. */
const throttlingConfig = {
	getUsageThrottlingFiveHourEnabled: () => true,
	getUsageThrottlingWeeklyEnabled: () => true,
} as unknown as Config;

/**
 * The simplest honest strategy: rank by priority, and drop nothing the proxy
 * would not drop. Ranking is not what these tests are about — that the count
 * and the candidate come from ONE evaluation is.
 */
function fakeStrategy(): LoadBalancingStrategy {
	return {
		name: "test",
		select: (accounts: Account[]) => accounts,
		peekRanked: (accounts: Account[]) =>
			accounts.filter(
				(a) =>
					!a.paused &&
					!(a.rate_limited_until != null && Number(a.rate_limited_until) > NOW),
			),
		peek: () => null,
		// biome-ignore lint/suspicious/noExplicitAny: narrow fake, not the real class
	} as any;
}

/**
 * The same honest ranking, counting how many times it was asked for. The count
 * is the property: a snapshot that re-ranks per published fact can hand a client
 * a candidate, a count and a recovery instant drawn from three different moments.
 */
function countingStrategy(): LoadBalancingStrategy & {
	peekRankedCalls: number;
} {
	const base = fakeStrategy();
	const wrapper = {
		...base,
		peekRankedCalls: 0,
		peekRanked(accounts: Account[]) {
			wrapper.peekRankedCalls += 1;
			return base.peekRanked(accounts);
		},
	};
	return wrapper as unknown as LoadBalancingStrategy & {
		peekRankedCalls: number;
	};
}

function insertAccount(
	over: Partial<{
		id: string;
		name: string;
		/** Nullable, as the column is: legacy rows predate the default. */
		provider: string | null;
		paused: 0 | 1;
		pause_reason: string | null;
		rate_limited_until: number | null;
		rate_limited_reason: string | null;
		rate_limit_reset: number | null;
		rate_limit_status: string | null;
		access_token: string | null;
		refresh_token: string;
		expires_at: number | null;
	}> = {},
): string {
	const row = {
		id: "acct-1",
		name: "primary",
		provider: "anthropic" as string | null,
		paused: 0 as 0 | 1,
		pause_reason: null,
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limit_reset: null,
		rate_limit_status: null,
		access_token: "at",
		refresh_token: "rt",
		expires_at: NOW + 3_600_000,
		...over,
	};
	db.run(
		`INSERT INTO accounts (
			id, name, provider, api_key, refresh_token, access_token, expires_at,
			created_at, request_count, total_requests, paused, pause_reason,
			rate_limited_until, rate_limited_reason, rate_limit_reset, rate_limit_status
		) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
		[
			row.id,
			row.name,
			row.provider,
			row.refresh_token,
			row.access_token,
			row.expires_at,
			NOW - 86_400_000,
			row.paused,
			row.pause_reason,
			row.rate_limited_until,
			row.rate_limited_reason,
			row.rate_limit_reset,
			row.rate_limit_status,
		],
	);
	return row.id;
}

function anthropicUsage(
	fiveHourPct: number | null,
	sevenDayPct: number | null,
	over: Partial<AnthropicUsageData> = {},
): AnthropicUsageData {
	return {
		five_hour:
			fiveHourPct === null
				? null
				: {
						utilization: fiveHourPct,
						resets_at: new Date(NOW + 3_600_000).toISOString(),
					},
		...(sevenDayPct === null
			? {}
			: {
					seven_day: {
						utilization: sevenDayPct,
						resets_at: new Date(NOW + 5 * 86_400_000).toISOString(),
					},
				}),
		...over,
	};
}

/** A Z.AI reading, in the shape the usage cache holds one. */
function zaiUsage(fiveHourPct: number, weeklyPct: number): ZaiUsageData {
	return {
		time_limit: null,
		tokens_limit: {
			used: fiveHourPct,
			remaining: 100 - fiveHourPct,
			percentage: fiveHourPct,
			resetAt: NOW + 3_600_000,
			type: "tokens_limit",
		},
		tokens_limit_weekly: {
			used: weeklyPct,
			remaining: 100 - weeklyPct,
			percentage: weeklyPct,
			resetAt: NOW + 5 * 86_400_000,
			type: "tokens_limit_weekly",
		},
	};
}

beforeEach(() => {
	db = new Database(":memory:");
	ensureSchema(db);
	adapter = new BunSqlAdapter(db);
	usageCache.clear();
	clearProviderOverloadCooldown();
});

afterEach(() => {
	usageCache.clear();
	clearProviderOverloadCooldown();
	db.close();
});

function read(
	strategy: LoadBalancingStrategy | null = fakeStrategy(),
	config: Config = fakeConfig,
	now: number = NOW,
) {
	return createPublicSnapshotReader(fakeDbOps(), config, () => strategy)(now);
}

/** The window of a given kind on the first account, or undefined. */
function windowOf(
	snapshot: Awaited<ReturnType<typeof read>>,
	kind: string,
	accountIndex = 0,
) {
	return snapshot.accounts[accountIndex]?.windows.find((w) => w.kind === kind);
}

describe("no provider I/O, no cache mutation", () => {
	it("leaves a stale cache entry in place — a widget poll must not evict it", async () => {
		insertAccount();
		// Past the routing TTL but inside the UI horizon: `peek()` would report
		// nothing and `get()` would DELETE it. Neither may happen here.
		usageCache.setWithAgeForTests(
			"acct-1",
			anthropicUsage(50, 10),
			USAGE_CACHE_TTL_MS + 60_000,
		);
		await read();
		await read();
		expect(usageCache.peekWithAge("acct-1")).not.toBeNull();
	});

	it("still serves the aged reading rather than reporting nothing", async () => {
		insertAccount();
		usageCache.setWithAgeForTests(
			"acct-1",
			anthropicUsage(50, 10),
			USAGE_CACHE_TTL_MS + 60_000,
		);
		const snapshot = await read();
		expect(windowOf(snapshot, "five_hour")?.utilizationPct).toBe(50);
		// …but labelled honestly.
		expect(snapshot.accounts[0]?.measurementState).toBe("stale");
	});
});

describe("measurementState replaces the boolean stale", () => {
	it("is fresh for a reading inside the routing freshness bar", async () => {
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(50, 10));
		expect((await read()).accounts[0]?.measurementState).toBe("fresh");
	});

	it("is stale once the reading is past the routing TTL", async () => {
		insertAccount();
		usageCache.setWithAgeForTests(
			"acct-1",
			anthropicUsage(50, 10),
			USAGE_CACHE_TTL_MS + 1,
		);
		expect((await read()).accounts[0]?.measurementState).toBe("stale");
	});

	it("is missing when a metered account has no reading at all", async () => {
		insertAccount();
		const snapshot = await read();
		expect(snapshot.accounts[0]?.measurementState).toBe("missing");
		expect(snapshot.accounts[0]?.usageObservedAtMs).toBeNull();
	});

	it("is not_applicable for a provider that reports no window at all", async () => {
		// The old boolean called this "not stale", which reads as "we have a
		// current reading" — a provider with nothing to read is a third answer.
		insertAccount({ id: "ollama-1", provider: "ollama" });
		const snapshot = await read();
		expect(snapshot.accounts[0]?.measurementState).toBe("not_applicable");
		expect(snapshot.accounts[0]?.windows).toEqual([]);
	});

	it("stamps the observation instant, not the cache write time", async () => {
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(50, 10));
		const snapshot = await read();
		const observedAtMs = snapshot.accounts[0]?.usageObservedAtMs;
		expect(typeof observedAtMs).toBe("number");
		// Every window of the account shares that ONE resolution.
		for (const window of snapshot.accounts[0]?.windows ?? []) {
			expect(window.observedAtMs).toBe(observedAtMs ?? null);
		}
	});
});

describe("windows replace three representations of one observation", () => {
	it("emits one entry per account-wide window, in one vocabulary", async () => {
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(20, 30));
		const snapshot = await read();
		expect(snapshot.accounts[0]?.windows.map((w) => w.kind)).toEqual([
			"five_hour",
			"seven_day",
		]);
		expect(windowOf(snapshot, "five_hour")?.utilizationPct).toBe(20);
		expect(windowOf(snapshot, "seven_day")?.utilizationPct).toBe(30);
	});

	it("reads the generic limits[] form into the SAME vocabulary", async () => {
		// The flat keys and `limits[]` describe the same windows. The deployed
		// shape emitted both under different names; now there is one answer.
		insertAccount();
		usageCache.set("acct-1", {
			limits: [
				{
					kind: "session",
					group: "5h",
					percent: 33,
					resets_at: new Date(NOW + 1_000).toISOString(),
					scope: null,
					is_active: true,
				},
				{
					kind: "weekly_all",
					group: "7d",
					percent: 44,
					resets_at: new Date(NOW + 2_000).toISOString(),
					scope: null,
					is_active: true,
				},
			],
		} as AnthropicUsageData);
		const snapshot = await read();
		expect(windowOf(snapshot, "five_hour")).toMatchObject({
			utilizationPct: 33,
			resetsAtMs: NOW + 1_000,
			scopeId: null,
		});
		expect(windowOf(snapshot, "seven_day")).toMatchObject({
			utilizationPct: 44,
			resetsAtMs: NOW + 2_000,
		});
	});

	it("reads a Z.AI payload into the SAME vocabulary", async () => {
		insertAccount({ provider: "zai" });
		usageCache.set("acct-1", zaiUsage(10, 40));
		const snapshot = await read();
		expect(windowOf(snapshot, "five_hour")).toMatchObject({
			utilizationPct: 10,
			resetsAtMs: NOW + 3_600_000,
		});
		expect(windowOf(snapshot, "seven_day")).toMatchObject({
			utilizationPct: 40,
			resetsAtMs: NOW + 5 * 86_400_000,
		});
	});

	it("reports a spent Z.AI account and the window it spent in ONE payload", async () => {
		// The verdict and the windows are two readings of the same reading. A
		// response that calls the account exhausted while its weekly window
		// carries no value contradicts itself, and a consumer cannot tell which
		// half to believe.
		insertAccount({ provider: "zai" });
		usageCache.set("acct-1", zaiUsage(10, 100));
		const snapshot = await read();
		expect(snapshot.accounts[0]?.cause).toBe("usage_exhausted");
		expect(snapshot.accounts[0]?.availableAtMs).toBe(NOW + 5 * 86_400_000);
		expect(windowOf(snapshot, "seven_day")).toMatchObject({
			utilizationPct: 100,
			resetsAtMs: NOW + 5 * 86_400_000,
		});
	});

	it("emits a window the provider HAS but we could not read, with a null value", async () => {
		// An ABSENT window means "this provider has no such window". A present
		// one with a null utilization means "we could not read it". Those must
		// not be the same answer.
		insertAccount();
		const snapshot = await read();
		expect(snapshot.accounts[0]?.windows.map((w) => w.kind)).toEqual([
			"five_hour",
			"seven_day",
		]);
		expect(windowOf(snapshot, "five_hour")?.utilizationPct).toBeNull();
	});

	it("omits the 5-hour window when the account's payload reports it has none", async () => {
		// Verified Ultra: `five_hour: null` beside a weekly window.
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(null, 30));
		const snapshot = await read();
		expect(snapshot.accounts[0]?.windows.map((w) => w.kind)).toEqual([
			"seven_day",
		]);
		expect(windowOf(snapshot, "seven_day")?.utilizationPct).toBe(30);
	});

	it("keeps the 5-hour window for a Max payload beside an Ultra one", async () => {
		insertAccount({ id: "max", name: "max" });
		insertAccount({ id: "ultra", name: "ultra" });
		usageCache.set("max", anthropicUsage(20, 30));
		usageCache.set("ultra", anthropicUsage(null, 30));
		const snapshot = await read();
		const kindsOf = (id: string) =>
			snapshot.accounts.find((a) => a.id === id)?.windows.map((w) => w.kind);
		expect(kindsOf("max")).toEqual(["five_hour", "seven_day"]);
		expect(kindsOf("ultra")).toEqual(["seven_day"]);
	});

	it("keeps the null 5-hour window for a payload that lacks the key", async () => {
		// A missing key says nothing about whether the window exists.
		insertAccount();
		const { five_hour: _omitted, ...withoutFiveHour } = anthropicUsage(20, 30);
		usageCache.set("acct-1", withoutFiveHour as AnthropicUsageData);
		const snapshot = await read();
		expect(snapshot.accounts[0]?.windows.map((w) => w.kind)).toEqual([
			"five_hour",
			"seven_day",
		]);
		expect(windowOf(snapshot, "five_hour")?.utilizationPct).toBeNull();
	});

	it("keeps the 5-hour window when limits[] lists a session beside a null five_hour", async () => {
		insertAccount();
		usageCache.set(
			"acct-1",
			anthropicUsage(null, 30, {
				limits: [
					{
						kind: "session",
						group: "5h",
						percent: 33,
						resets_at: new Date(NOW + 1_000).toISOString(),
						scope: null,
						is_active: true,
					},
				],
			}),
		);
		const snapshot = await read();
		expect(windowOf(snapshot, "five_hour")).toMatchObject({
			utilizationPct: 33,
			resetsAtMs: NOW + 1_000,
		});
	});

	it("carries a scoped weekly window under a stable family key", async () => {
		insertAccount();
		usageCache.set("acct-1", {
			limits: [
				{
					kind: "weekly_scoped",
					group: "7d",
					percent: 12,
					resets_at: new Date(NOW + 2_000).toISOString(),
					scope: { model: { id: "opus", display_name: "Claude Opus 4.5" } },
					is_active: true,
				},
			],
		} as AnthropicUsageData);
		const scoped = windowOf(await read(), "weekly_scoped");
		expect(scoped?.scopeId).toBe("opus");
		expect(scoped?.label).toBe("Claude Opus 4.5");
		expect(scoped?.utilizationPct).toBe(12);
	});

	it("carries the Claude-Code weekly allowance under a scope, not a second seven_day", async () => {
		// A real window the public vocabulary has no name for. Emitting it as a
		// second `seven_day` would make the account-wide window ambiguous.
		insertAccount();
		usageCache.set(
			"acct-1",
			anthropicUsage(10, 20, {
				seven_day_oauth_apps: {
					utilization: 55,
					resets_at: new Date(NOW + 3_000).toISOString(),
				},
			} as Partial<AnthropicUsageData>),
		);
		const snapshot = await read();
		const kinds = snapshot.accounts[0]?.windows.map((w) => w.kind) ?? [];
		expect(kinds.filter((k) => k === "seven_day")).toHaveLength(1);
		const oauthApps = windowOf(snapshot, "seven_day_oauth_apps");
		expect(oauthApps?.scopeId).toBe("seven_day_oauth_apps");
		expect(oauthApps?.utilizationPct).toBe(55);
	});

	it("keeps the Claude-Code weekly window when its utilization is null", async () => {
		// `utilization` is nullable on the wire. Dropping the record then says
		// "the provider has no such window", when what happened is that a window
		// it DID report could not be read — and this is the one window that was
		// deliberately preserved rather than folded into `seven_day`.
		insertAccount();
		usageCache.set(
			"acct-1",
			anthropicUsage(10, 20, {
				seven_day_oauth_apps: {
					utilization: null,
					resets_at: new Date(NOW + 3_000).toISOString(),
				},
			} as Partial<AnthropicUsageData>),
		);
		const oauthApps = windowOf(await read(), "seven_day_oauth_apps");
		expect(oauthApps).toBeDefined();
		expect(oauthApps?.utilizationPct).toBeNull();
		// The observation is still reported: a reset it DID give us.
		expect(oauthApps?.resetsAtMs).toBe(NOW + 3_000);
	});

	it("rolls utilizationPct up from the ACCOUNT-WIDE windows only", async () => {
		// One spent model family is not the account.
		insertAccount();
		usageCache.set("acct-1", {
			five_hour: {
				utilization: 20,
				resets_at: new Date(NOW + 1_000).toISOString(),
			},
			limits: [
				{
					kind: "weekly_scoped",
					group: "7d",
					percent: 99,
					resets_at: new Date(NOW + 2_000).toISOString(),
					scope: { model: { id: "opus", display_name: "Claude Opus 4.5" } },
					is_active: true,
				},
			],
		} as AnthropicUsageData);
		expect((await read()).accounts[0]?.utilizationPct).toBe(20);
	});

	it("serves no prediction where the estimator established no trend", async () => {
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(20, 30));
		for (const window of (await read()).accounts[0]?.windows ?? []) {
			expect(window.prediction).toBeNull();
		}
	});
});

describe("availability and credential are orthogonal axes", () => {
	it("reports an account-wide spent window as usage_exhausted", async () => {
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(10, 100));
		expect((await read()).accounts[0]?.cause).toBe("usage_exhausted");
	});

	it("reports a spent Z.AI window as usage_exhausted too", async () => {
		// `isMetered` is true for zai, so this account always reached the verdict;
		// what it reached was the Anthropic normalizer, which reads nothing in a
		// Z.AI payload and silently answered "not exhausted". The management
		// accounts endpoint and this response describe the same account.
		insertAccount({ provider: "zai" });
		usageCache.set("acct-1", {
			time_limit: null,
			tokens_limit: {
				used: 10,
				remaining: 90,
				percentage: 10,
				resetAt: NOW + 3_600_000,
				type: "tokens_limit",
			},
			tokens_limit_weekly: {
				used: 100,
				remaining: 0,
				percentage: 100,
				resetAt: NOW + 5 * 86_400_000,
				type: "tokens_limit_weekly",
			},
		} as never);
		expect((await read()).accounts[0]?.cause).toBe("usage_exhausted");
	});

	it("reports an active cooldown as rate_limited with a lift instant", async () => {
		insertAccount({
			rate_limited_until: NOW + 60_000,
			rate_limit_status: "allowed_warning",
		});
		usageCache.set("acct-1", anthropicUsage(10, 10));
		const account = (await read()).accounts[0];
		expect(account?.cause).toBe("rate_limited");
		expect(account?.availableAtMs).toBe(NOW + 60_000);
	});

	it("publishes the LAST gate to lift when two hold one account", async () => {
		// The provider's own reset and the proxy's cooldown lock are two gates on
		// one account, and it is routable again only once the LATER of them
		// passes. Publishing the earlier promises a recovery that does not
		// happen. Same max-within-account rule `earliestExclusionRecoveryMs`
		// applies to the routing gates before it takes its minimum ACROSS
		// accounts.
		insertAccount({
			rate_limit_status: "rate_limited",
			rate_limit_reset: NOW + 3_600_000,
			rate_limited_until: NOW + 7_200_000,
		});
		usageCache.set("acct-1", anthropicUsage(10, 10));
		const account = (await read()).accounts[0];
		expect(account?.cause).toBe("rate_limited");
		expect(account?.availableAtMs).toBe(NOW + 7_200_000);
	});

	it("publishes no lift instant on the wire for an account nothing holds", async () => {
		// The deployed defect end to end: a healthy account carrying a stored
		// provider reset published `availableAt` a day out beside
		// `state: "available"`. The reset is a quota fact — the window it names
		// is not binding anything — so the availability axis must say nothing.
		insertAccount({
			rate_limit_status: "allowed",
			rate_limit_reset: NOW + 86_400_000,
		});
		usageCache.set("acct-1", anthropicUsage(10, 20));
		const snapshot = await read();
		expect(snapshot.accounts[0]?.cause).toBe("allowed");
		const wire = toPublicAccountsDto(snapshot).accounts[0];
		expect(wire?.availability.state).toBe("available");
		expect(wire?.availability.availableAt).toBeNull();
	});

	it("keeps an administrative block distinct from a spent quota", async () => {
		insertAccount({
			rate_limit_status: "payment_required",
			rate_limited_until: NOW + 60_000,
		});
		usageCache.set("acct-1", anthropicUsage(10, 100));
		expect((await read()).accounts[0]?.cause).toBe("payment_required");
	});

	it("promises no lift instant for a pause, which has no scheduled end", async () => {
		// The stored rate-limit reset would otherwise be published as a recovery
		// time for a block that no clock lifts.
		insertAccount({
			paused: 1,
			pause_reason: "manual",
			rate_limited_until: NOW + 60_000,
		});
		const account = (await read()).accounts[0];
		expect(account?.paused).toBe(true);
		expect(account?.availableAtMs).toBeNull();
	});

	it("reports a valid OAuth credential beside a rate-limited account", async () => {
		// The whole point of the split: the credential is fine, the account is
		// not, and one `blocked` value could say neither.
		insertAccount({ rate_limited_until: NOW + 60_000 });
		const account = (await read()).accounts[0];
		expect(account?.cause).toBe("rate_limited");
		expect(account?.credentialState).toBe("valid");
	});

	it("reports an expired access token with a refresh token as refreshable", async () => {
		insertAccount({ expires_at: NOW - 1_000 });
		const account = (await read()).accounts[0];
		expect(account?.credentialState).toBe("refreshable");
		// …and it blocks nothing: the proxy renews it on the next request.
		expect(account?.cause).toBe("ok");
	});

	it("reports a rejected refresh token as invalid — that one needs a human", async () => {
		insertAccount({
			paused: 1,
			pause_reason: "oauth_invalid_grant",
			expires_at: NOW - 1_000,
		});
		expect((await read()).accounts[0]?.credentialState).toBe("invalid");
	});

	it("reports an API-key credential as not_applicable with no deadline", async () => {
		// API-key providers store the key in BOTH columns, so a far-future
		// placeholder expiry would otherwise render as a meaningless countdown.
		insertAccount({
			provider: "zai",
			access_token: "key",
			refresh_token: "key",
			expires_at: NOW + 10 * 365 * 86_400_000,
		});
		const account = (await read()).accounts[0];
		expect(account?.credentialState).toBe("not_applicable");
		expect(account?.credentialExpiresAtMs).toBeNull();
	});
});

describe("Devin public credential read model", () => {
	it.each([
		{
			name: "opaque session",
			apiKey: "opaque-session-secret",
			expiresAt: null,
			paused: 0 as const,
			reason: null,
			state: "valid",
		},
		{
			name: "future expiry",
			apiKey: "jwt-session-secret",
			expiresAt: NOW + 1_000,
			paused: 0 as const,
			reason: null,
			state: "valid",
		},
		{
			name: "past expiry",
			apiKey: "expired-session-secret",
			expiresAt: NOW - 1_000,
			paused: 0 as const,
			reason: null,
			state: "expired",
		},
		{
			name: "no session",
			apiKey: null,
			expiresAt: null,
			paused: 0 as const,
			reason: null,
			state: "missing",
		},
		{
			name: "blank session",
			apiKey: " ",
			expiresAt: null,
			paused: 0 as const,
			reason: null,
			state: "missing",
		},
		{
			name: "rejected session",
			apiKey: "rejected-session-secret",
			expiresAt: NOW + 1_000,
			paused: 1 as const,
			reason: "oauth_invalid_grant",
			state: "invalid",
		},
		{
			name: "manually paused",
			apiKey: "paused-session-secret",
			expiresAt: null,
			paused: 1 as const,
			reason: "manual",
			state: "valid",
		},
	])("reports $name from the API-key column without leaking credentials", async ({
		apiKey,
		expiresAt,
		paused,
		reason,
		state,
	}) => {
		const id = insertAccount({
			provider: "devin",
			access_token: null,
			refresh_token: "",
			expires_at: expiresAt,
			paused,
			pause_reason: reason,
		});
		db.run("UPDATE accounts SET api_key = ? WHERE id = ?", [apiKey, id]);
		const snapshot = await read();
		expect(snapshot.accounts[0]?.credentialState).toBe(state);
		expect(snapshot.accounts[0]?.credentialExpiresAtMs).toBe(expiresAt);
		expect(JSON.stringify(snapshot)).not.toContain("session-secret");
	});
});

describe("resolveCredentialState", () => {
	const base = {
		access_token: "at" as string | null,
		refresh_token: "rt" as string | null,
		expires_at: (NOW + 1_000) as number | null,
		paused: 0 as 0 | 1,
		pause_reason: null as string | null,
	};

	it("reports missing when nothing is stored", () => {
		expect(
			resolveCredentialState(
				{ ...base, access_token: null, refresh_token: null },
				NOW,
			),
		).toEqual({ state: "missing", expiresAtMs: null });
	});

	it("distinguishes an API key from an OAuth account with no refresh token", () => {
		// Both have "no usable refresh token", and they are not the same thing:
		// the first needs nothing, the second is one expiry from needing a human.
		expect(
			resolveCredentialState(
				{ ...base, access_token: "k", refresh_token: "k" },
				NOW,
			).state,
		).toBe("not_applicable");
		expect(
			resolveCredentialState(
				{ ...base, refresh_token: null, expires_at: NOW - 1 },
				NOW,
			).state,
		).toBe("expired");
	});

	it("lets a rejected refresh token outrank the access token's own expiry", () => {
		expect(
			resolveCredentialState(
				{
					...base,
					paused: 1,
					pause_reason: "oauth_invalid_grant",
					expires_at: NOW + 3_600_000,
				},
				NOW,
			).state,
		).toBe("invalid");
	});

	it("reports valid when no expiry was ever recorded", () => {
		// Nothing says the token stopped working, and claiming otherwise would
		// grey out a perfectly good account.
		expect(
			resolveCredentialState({ ...base, expires_at: null }, NOW).state,
		).toBe("valid");
	});
});

describe("pooled aggregates disclose what they are", () => {
	it("means over the accounts that HAVE the window, counting the rest as unknown", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.set("a", anthropicUsage(80, 20));
		// No 5h reading at all — it must not drag the 5h mean toward zero, but it
		// must be counted so the mean is interpretable.
		usageCache.set("b", anthropicUsage(null, 40));
		const snapshot = await read();
		expect(snapshot.usage.fiveHour.meanUtilizationPct).toBe(80);
		expect(snapshot.usage.fiveHour.contributingAccountCount).toBe(1);
		expect(snapshot.usage.fiveHour.unknownAccountCount).toBe(1);
		expect(snapshot.usage.sevenDay.meanUtilizationPct).toBe(30);
		expect(snapshot.usage.sevenDay.contributingAccountCount).toBe(2);
	});

	it("accounts for EVERY account across the two counts", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		// A provider with no window at all, and one with a window but no reading.
		insertAccount({ id: "c", name: "c", provider: "ollama" });
		usageCache.set("a", anthropicUsage(80, 20));
		const snapshot = await read();
		for (const aggregate of [
			snapshot.usage.fiveHour,
			snapshot.usage.sevenDay,
		]) {
			expect(
				aggregate.contributingAccountCount + aggregate.unknownAccountCount,
			).toBe(snapshot.pool.configured);
		}
	});

	it("reports null, never 0, when no account supplies a window", async () => {
		insertAccount({ id: "a", name: "a" });
		const snapshot = await read();
		expect(snapshot.usage.fiveHour.meanUtilizationPct).toBeNull();
		expect(snapshot.usage.sevenDay.meanUtilizationPct).toBeNull();
		expect(snapshot.usage.worstAccountUtilizationPct).toBeNull();
		// The least-used pair is null for the same reason and by the same rule: a
		// window nobody reported is not a window at 0% used.
		expect(snapshot.usage.fiveHour.leastUsedUtilizationPct).toBeNull();
		expect(snapshot.usage.fiveHour.leastUsedAccountId).toBeNull();
	});

	it("names the account with the MOST room left, beside the mean", async () => {
		// Routing picks ONE account, so what decides whether the next request
		// goes through is whether ANY account still has room. A mean of a spent
		// account and a fresh one describes neither of them.
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		insertAccount({ id: "c", name: "c" });
		usageCache.set("a", anthropicUsage(90, 90));
		usageCache.set("b", anthropicUsage(12, 40));
		// No reading: cannot be the least-used, because it is not a reading of 0.
		usageCache.set("c", anthropicUsage(null, null));
		const snapshot = await read();
		expect(snapshot.usage.fiveHour.leastUsedUtilizationPct).toBe(12);
		expect(snapshot.usage.fiveHour.leastUsedAccountId).toBe("b");
		expect(snapshot.usage.fiveHour.meanUtilizationPct).toBe(51);
		// The id is the join key against `accounts[].id`, so it must actually
		// resolve there.
		expect(
			snapshot.accounts.some(
				(a) => a.id === snapshot.usage.fiveHour.leastUsedAccountId,
			),
		).toBe(true);
	});

	it("dates the aggregate by its OLDEST contributing reading", async () => {
		// The mean is only as current as the readings behind it. Without this the
		// payload put a 20-minute-old percentage beside a `generatedAt` from a
		// second ago, and a status-only widget had no way to tell current evidence
		// from stale.
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.setWithAgeForTests("a", anthropicUsage(80, 20), 60_000);
		usageCache.setWithAgeForTests("b", anthropicUsage(40, 10), 20 * 60_000);

		const snapshot = await read();
		const observed = snapshot.accounts.map((a) => a.usageObservedAtMs);
		// The older of the two accounts' own observation instants, exactly — a
		// figure derived from the same readings rather than a second clock.
		expect(snapshot.usage.fiveHour.oldestObservedAtMs).toBe(
			Math.min(...observed.filter((t): t is number => t !== null)),
		);
		expect(snapshot.usage.fiveHour.unobservedContributingCount).toBe(0);
	});

	it("counts contributors whose reading has no observation time at all", async () => {
		// A reconstructed reading is seeded untimed on purpose, so it can say when
		// it was observed only by lying. It still contributes its percentage; the
		// count is what stops the aggregate's age from speaking for it.
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.setWithAgeForTests("a", anthropicUsage(80, 20), 60_000);
		usageCache.setUntimed("b", anthropicUsage(40, 10));

		const snapshot = await read();
		expect(snapshot.usage.fiveHour.contributingAccountCount).toBe(2);
		expect(snapshot.usage.fiveHour.unobservedContributingCount).toBe(1);
		// …and the stated age belongs to the one reading that has one.
		expect(snapshot.usage.fiveHour.oldestObservedAtMs).toBe(
			snapshot.accounts.find((a) => a.id === "a")?.usageObservedAtMs ?? null,
		);
	});

	it("states no age when nothing contributing carries one", async () => {
		insertAccount({ id: "a", name: "a" });
		usageCache.setUntimed("a", anthropicUsage(80, 20));

		const snapshot = await read();
		expect(snapshot.usage.fiveHour.oldestObservedAtMs).toBeNull();
		expect(snapshot.usage.fiveHour.unobservedContributingCount).toBe(1);
	});

	it("counts only CONTRIBUTORS as unobserved, not accounts with no reading", async () => {
		// An account that reported nothing is already counted by
		// `unknownAccountCount`; counting it again here would describe the age of
		// evidence that does not exist.
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.setWithAgeForTests("a", anthropicUsage(80, 20), 60_000);

		const snapshot = await read();
		expect(snapshot.usage.fiveHour.contributingAccountCount).toBe(1);
		expect(snapshot.usage.fiveHour.unknownAccountCount).toBe(1);
		expect(snapshot.usage.fiveHour.unobservedContributingCount).toBe(0);
	});

	it("takes the EARLIEST reset, never a mean of reset instants", async () => {
		// The mean of two reset times is an instant at which nothing happens.
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.set("a", {
			five_hour: {
				utilization: 10,
				resets_at: new Date(NOW + 1_000_000).toISOString(),
			},
		} as AnthropicUsageData);
		usageCache.set("b", {
			five_hour: {
				utilization: 20,
				resets_at: new Date(NOW + 3_000_000).toISOString(),
			},
		} as AnthropicUsageData);
		const snapshot = await read();
		expect(snapshot.usage.fiveHour.earliestResetsAtMs).toBe(NOW + 1_000_000);
		expect(snapshot.usage.fiveHour.earliestResetsAtMs).not.toBe(
			NOW + 2_000_000,
		);
	});

	it("reports the worst single account, not the mean", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.set("a", anthropicUsage(90, 10));
		usageCache.set("b", anthropicUsage(10, 10));
		expect((await read()).usage.worstAccountUtilizationPct).toBe(90);
	});
});

describe("provider-level facts are homed on the provider", () => {
	it("emits one entry per provider present in the pool", async () => {
		insertAccount({ id: "a", name: "a", provider: "anthropic" });
		insertAccount({ id: "b", name: "b", provider: "codex" });
		insertAccount({ id: "c", name: "c", provider: "anthropic" });
		const snapshot = await read();
		expect(snapshot.providers.map((p) => p.provider)).toEqual([
			"anthropic",
			"codex",
		]);
	});

	it("reports a closed breaker rather than an unknown one when no bucket exists", async () => {
		insertAccount();
		const provider = (await read()).providers[0];
		expect(provider?.anyOverload).toEqual({
			state: "closed",
			untilMs: null,
			probeActive: false,
		});
		expect(provider?.providerWideOverload.state).toBe("closed");
	});

	it("pools each scoped limit across the provider's accounts", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		const scoped = (percent: number, resetOffsetMs: number) =>
			({
				limits: [
					{
						kind: "weekly_scoped",
						group: "7d",
						percent,
						resets_at: new Date(NOW + resetOffsetMs).toISOString(),
						scope: { model: { id: "opus", display_name: "Claude Opus 4.5" } },
						is_active: true,
					},
				],
			}) as AnthropicUsageData;
		usageCache.set("a", scoped(40, 3_000_000));
		usageCache.set("b", scoped(60, 1_000_000));
		const limits = (await read()).providers[0]?.scopedLimits ?? [];
		expect(limits).toHaveLength(1);
		expect(limits[0]).toMatchObject({
			scopeId: "opus",
			label: "Claude Opus 4.5",
			meanUtilizationPct: 50,
			contributingAccountCount: 2,
			unknownAccountCount: 0,
			// EARLIEST, not a mean.
			earliestResetsAtMs: NOW + 1_000_000,
		});
	});

	it("matches the per-account windows it aggregates, and counts the silent ones", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		usageCache.set("a", {
			limits: [
				{
					kind: "weekly_scoped",
					group: "7d",
					percent: 70,
					resets_at: new Date(NOW + 1_000_000).toISOString(),
					scope: { model: { id: "opus", display_name: "Claude Opus 4.5" } },
					is_active: true,
				},
			],
		} as AnthropicUsageData);
		// `b` reports nothing for that family.
		usageCache.set("b", anthropicUsage(5, 5));
		const snapshot = await read();
		const limit = snapshot.providers[0]?.scopedLimits[0];
		const perAccount = snapshot.accounts
			.flatMap((a) => a.windows)
			.filter((w) => w.scopeId === "opus");
		expect(perAccount).toHaveLength(1);
		expect(limit?.meanUtilizationPct).toBe(perAccount[0]?.utilizationPct ?? 0);
		expect(limit?.contributingAccountCount).toBe(1);
		expect(limit?.unknownAccountCount).toBe(1);
	});
});

describe("the routing prediction and the count it belongs to", () => {
	it("names one candidate and counts the pool it was chosen from", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		const snapshot = await read();
		expect(snapshot.routing.context).toBe("fresh_unpinned_nominal");
		expect(snapshot.pool.defaultRoutable).toBe(2);
		expect(snapshot.routing.defaultCandidateAccountId).toBe(
			snapshot.accounts.find((a) => a.isDefaultCandidate)?.id ?? null,
		);
	});

	it("ranks the pool exactly ONCE per snapshot", async () => {
		// The count, the candidate and the gate recoveries are three readings of ONE
		// evaluation. Recomputing any of them would re-rank, and a pool that changed
		// between two rankings would be published as a state it was never in.
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		const strategy = countingStrategy();

		const snapshot = await read(strategy);

		expect(strategy.peekRankedCalls).toBe(1);
		expect(snapshot.pool.defaultRoutable).toBe(2);
		expect(snapshot.routing.defaultCandidateAccountId).toBe("a");
	});

	it("draws the count, the candidate AND the recovery from that one ranking", async () => {
		// The gated case, where all three facts are non-trivial at once: an empty
		// count, no candidate, and a recovery instant that only the same evaluation
		// knows about.
		insertAccount();
		const until = applyProviderOverloadCooldown("anthropic");
		const strategy = countingStrategy();

		const snapshot = await read(strategy);

		expect(strategy.peekRankedCalls).toBe(1);
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.routing.defaultCandidateAccountId).toBeNull();
		expect(snapshot.pool.nextAvailableAtMs).toBe(until);
	});

	it("flags exactly ONE account, never a set", async () => {
		insertAccount({ id: "a", name: "a" });
		insertAccount({ id: "b", name: "b" });
		const snapshot = await read();
		expect(snapshot.accounts.filter((a) => a.isDefaultCandidate)).toHaveLength(
			1,
		);
	});

	it("excludes a blocked account from BOTH the count and the candidate", async () => {
		// The count and the candidate answer the same question, so they cannot
		// disagree about which accounts are in scope.
		insertAccount({ id: "a", name: "a", paused: 1, pause_reason: "manual" });
		insertAccount({ id: "b", name: "b", rate_limited_until: NOW + 60_000 });
		const snapshot = await read();
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.routing.defaultCandidateAccountId).toBeNull();
		expect(snapshot.accounts.some((a) => a.isDefaultCandidate)).toBe(false);
	});

	it("reads a legacy null provider as anthropic, so a provider-wide overload still applies", async () => {
		// The column is nullable and the domain conversion maps null to
		// "anthropic", as does the account record this same response serves.
		// Reading it as an unnamed provider in the prediction inputs would leave
		// the row eligible through an Anthropic overload, and the published count
		// and candidate would then contradict real routing.
		insertAccount({ id: "legacy", name: "legacy", provider: null });
		applyProviderOverloadCooldown("anthropic");
		const snapshot = await read();
		expect(snapshot.accounts[0]?.provider).toBe("anthropic");
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.routing.defaultCandidateAccountId).toBeNull();
	});

	it("states nothing when the routing context cannot be evaluated", async () => {
		// Before startup wires the strategy there is no routing to predict, and
		// falling back to another notion of routable would contradict the
		// candidate beside it.
		insertAccount();
		const snapshot = await read(null);
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.routing.defaultCandidateAccountId).toBeNull();
	});
});

describe("pool rollup", () => {
	it("counts a paused account as paused and not routable", async () => {
		insertAccount({ paused: 1, pause_reason: "manual" });
		const snapshot = await read();
		expect(snapshot.pool).toMatchObject({
			configured: 1,
			paused: 1,
			defaultRoutable: 0,
		});
	});

	it("counts an exhausted account separately from a rate-limited one", async () => {
		insertAccount({ id: "spent", name: "spent" });
		insertAccount({
			id: "locked",
			name: "locked",
			rate_limited_until: NOW + 60_000,
		});
		usageCache.set("spent", anthropicUsage(10, 100));
		usageCache.set("locked", anthropicUsage(10, 10));
		const snapshot = await read();
		expect(snapshot.pool.usageExhausted).toBe(1);
		expect(snapshot.pool.rateLimited).toBe(1);
	});

	it("reports the soonest recovery", async () => {
		insertAccount({ rate_limited_until: NOW + 120_000 });
		expect((await read()).pool.nextAvailableAtMs).toBe(NOW + 120_000);
	});

	it("reports null recovery when nothing is waiting on a clock", async () => {
		insertAccount();
		expect((await read()).pool.nextAvailableAtMs).toBeNull();
	});

	it("waits for the LAST hold on an account, not the first", async () => {
		// The deployed defect: a cooldown lifting in a minute beside a weekly
		// window that does not reset for an hour. The exhaustion loop skipped the
		// account (its cooldown made it unavailable) while the separate lock scan
		// still contributed the one-minute deadline, so `/status` promised a
		// recovery in a minute that `/accounts` correctly put an hour out. An
		// account is available only when EVERY hold on it has lifted.
		insertAccount({ rate_limited_until: NOW + 60_000 });
		usageCache.set("acct-1", {
			five_hour: {
				utilization: 10,
				resets_at: new Date(NOW + 30 * 60_000).toISOString(),
			},
			seven_day: {
				utilization: 100,
				resets_at: new Date(NOW + 3_600_000).toISOString(),
			},
		} as AnthropicUsageData);

		const snapshot = await read();
		expect(snapshot.accounts[0]?.cause).toBe("usage_exhausted");
		expect(snapshot.accounts[0]?.availableAtMs).toBe(NOW + 3_600_000);
		// The pool cannot recover before its only account does.
		expect(snapshot.pool.nextAvailableAtMs).toBe(NOW + 3_600_000);
	});

	it("takes the EARLIEST of those per-account deadlines across the pool", async () => {
		// Maximum within an account, minimum across them: the pool is back as soon
		// as any one account is.
		insertAccount({
			id: "late",
			name: "late",
			rate_limited_until: NOW + 60_000,
		});
		insertAccount({
			id: "early",
			name: "early",
			rate_limited_until: NOW + 600_000,
		});
		usageCache.set("late", {
			seven_day: {
				utilization: 100,
				resets_at: new Date(NOW + 3_600_000).toISOString(),
			},
		} as AnthropicUsageData);
		usageCache.set("early", anthropicUsage(10, 10));

		expect((await read()).pool.nextAvailableAtMs).toBe(NOW + 600_000);
	});

	it("promises nothing for a spent window with no stated reset", async () => {
		// Core refuses to call an account exhausted on a window whose reset it
		// cannot read — ambiguous evidence never sidelines an account — so the
		// account reads as OK and the pool is waiting on nothing. Either way no
		// recovery instant is invented for it.
		insertAccount();
		usageCache.set("acct-1", {
			seven_day: { utilization: 100, resets_at: null },
			seven_day_oauth_apps: { utilization: 100, resets_at: null },
		} as unknown as AnthropicUsageData);

		const snapshot = await read();
		expect(snapshot.accounts[0]?.availableAtMs).toBeNull();
		expect(snapshot.pool.nextAvailableAtMs).toBeNull();
	});

	it("promises nothing for a pause, whatever else the row carries", async () => {
		// An operator pause has no scheduled lift, so the account contributes no
		// deadline at all — not the stored cooldown it happens to still carry.
		insertAccount({
			paused: 1,
			pause_reason: "manual",
			rate_limited_until: NOW + 60_000,
		});
		expect((await read()).pool.nextAvailableAtMs).toBeNull();
	});

	it("stays silent for a healthy account carrying a stored window reset", async () => {
		// A soft provider status resolves an instant that is a QUOTA FACT, not a
		// block: the account is routable right now, so there is nothing for the
		// pool to be waiting on.
		insertAccount({
			rate_limit_status: "allowed",
			rate_limit_reset: NOW + 86_400_000,
		});
		usageCache.set("acct-1", anthropicUsage(10, 20));

		const snapshot = await read();
		expect(snapshot.accounts[0]?.availableAtMs).toBe(NOW + 86_400_000);
		expect(snapshot.pool.defaultRoutable).toBe(1);
		expect(snapshot.pool.nextAvailableAtMs).toBeNull();
	});

	it("leaves a healthy account's stored reset out of the pool's recovery", async () => {
		// The regression: the account is fine — a soft provider status beside a
		// window that resets tomorrow — and the ONLY thing holding it is a
		// two-minute provider overload. Folding its own instant in because
		// something else was holding it published `/status` as recovering
		// tomorrow while `defaultRoutable` was zero, which any widget renders as a
		// day-long outage.
		//
		// Real-clock based: the overload breaker stamps its deadline from
		// `Date.now()`, so the whole case is anchored to the same clock.
		const base = Date.now();
		insertAccount({
			rate_limit_status: "allowed",
			rate_limit_reset: base + 86_400_000,
			expires_at: base + 3_600_000,
		});
		usageCache.set("acct-1", {
			five_hour: {
				utilization: 10,
				resets_at: new Date(base + 3_600_000).toISOString(),
			},
			seven_day: {
				utilization: 20,
				resets_at: new Date(base + 5 * 86_400_000).toISOString(),
			},
		} as AnthropicUsageData);
		const until = applyProviderOverloadCooldown("anthropic", base + 120_000);

		const snapshot = await read(fakeStrategy(), fakeConfig, base);

		expect(snapshot.accounts[0]?.cause).toBe("allowed");
		// The account still publishes its own quota instant; what changes is that
		// the pool does not mistake it for a block.
		expect(snapshot.accounts[0]?.availableAtMs).toBe(base + 86_400_000);
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.pool.nextAvailableAtMs).toBe(until);
	});

	it("waits for a COOLING account's other gate, which no ranking would show", async () => {
		// The real `LeastUsedStrategy` drops an account that is cooling down, so
		// the candidate evaluation never evaluates its gates and its exclusions
		// cannot mention it. Reading the gates off that evaluation left the pool
		// promising recovery in one minute for an account the provider-wide
		// breaker holds for three. A stub that ranked cooling accounts would not
		// reproduce it, so this uses the strategy the proxy actually runs.
		const base = Date.now();
		insertAccount({
			rate_limited_until: base + 60_000,
			expires_at: base + 3_600_000,
		});
		const until = applyProviderOverloadCooldown("anthropic", base + 180_000);

		const snapshot = await read(new LeastUsedStrategy(), fakeConfig, base);

		expect(snapshot.accounts[0]?.cause).toBe("rate_limited");
		expect(snapshot.accounts[0]?.availableAtMs).toBe(base + 60_000);
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.pool.nextAvailableAtMs).toBe(until);
	});

	it("reports the breaker's deadline when only a provider overload emptied the pool", async () => {
		// `defaultRoutable: 0` beside a null recovery is what a client renders as
		// `unhealthy`. An overloaded provider has a known deadline, so the honest
		// answer is `degraded` — and the gate that emptied the count has to be the
		// same gate the instant comes from.
		insertAccount();
		const until = applyProviderOverloadCooldown("anthropic");
		const snapshot = await read();
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.pool.nextAvailableAtMs).toBe(until);
	});

	it("waits for the LAST gate on an account held by both, not the first", async () => {
		// Simultaneously under the provider-wide breaker until T1 and usage-throttled
		// until a later T2. The account is routable again only at T2, so publishing
		// T1 beside `defaultRoutable: 0` tells a client the pool recovers in a minute
		// when in fact nothing can be routed for hours.
		//
		// Real-clock based: the overload breaker stamps its deadline from
		// `Date.now()`, so the throttle window has to be anchored to the same clock
		// for T2 to be the later of the two.
		const base = Date.now();
		insertAccount();
		const t1 = applyProviderOverloadCooldown("anthropic", base + 60_000);
		usageCache.set("acct-1", {
			// 90% of a 5-hour window that opened a minute ago: the pace-based resume
			// lands at start + 90% of the window, ~4.5 hours out.
			five_hour: {
				utilization: 90,
				resets_at: new Date(base + 5 * 3_600_000 - 60_000).toISOString(),
			},
			seven_day: {
				utilization: 0,
				resets_at: new Date(base + 7 * 86_400_000).toISOString(),
			},
		} as AnthropicUsageData);

		const snapshot = await read(fakeStrategy(), throttlingConfig, base);
		const t2 = base - 60_000 + 0.9 * 5 * 3_600_000;

		expect(t2).toBeGreaterThan(t1);
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.pool.nextAvailableAtMs).toBe(t2);
	});

	it("reports the throttle's resume instant when proactive throttling emptied the pool", async () => {
		// The second gate the candidate evaluation applies, and it recovers on a
		// clock too. Nothing else about this account is blocked: it is neither
		// paused, nor cooling off, nor at 100%.
		insertAccount();
		usageCache.set("acct-1", {
			five_hour: {
				// Far ahead of the elapsed pace of a window that opened a minute ago.
				utilization: 90,
				resets_at: new Date(NOW + 5 * 3_600_000 - 60_000).toISOString(),
			},
			seven_day: {
				utilization: 0,
				resets_at: new Date(NOW + 7 * 86_400_000).toISOString(),
			},
		} as AnthropicUsageData);
		const snapshot = await read(fakeStrategy(), throttlingConfig);
		expect(snapshot.accounts[0]?.cause).toBe("ok");
		expect(snapshot.pool.defaultRoutable).toBe(0);
		expect(snapshot.pool.nextAvailableAtMs).toBeGreaterThan(NOW);
	});
});

describe("utilization clamping", () => {
	it("collapses a non-finite value to null", () => {
		expect(clampPct(Number.NaN)).toBeNull();
		expect(clampPct(Number.POSITIVE_INFINITY)).toBeNull();
		expect(clampPct(Number.NEGATIVE_INFINITY)).toBeNull();
		expect(clampPct(null)).toBeNull();
		expect(clampPct(undefined)).toBeNull();
	});

	it("clamps over-100 rather than dropping it — 103% used is still full", () => {
		expect(clampPct(103)).toBe(100);
		expect(clampPct(-5)).toBe(0);
	});

	it("keeps one decimal", () => {
		expect(clampPct(42.44)).toBe(42.4);
		expect(clampPct(42.46)).toBe(42.5);
	});

	it("applies to a payload that reports a nonsense utilization", async () => {
		insertAccount();
		usageCache.set("acct-1", {
			five_hour: {
				utilization: Number.NaN,
				resets_at: new Date(NOW + 1000).toISOString(),
			},
			seven_day: {
				utilization: 140,
				resets_at: new Date(NOW + 1000).toISOString(),
			},
		} as AnthropicUsageData);
		const snapshot = await read();
		expect(windowOf(snapshot, "five_hour")?.utilizationPct).toBeNull();
		expect(windowOf(snapshot, "seven_day")?.utilizationPct).toBe(100);
	});
});

describe("the read model carries no API key data", () => {
	it("never reads api_keys — key identity cannot reach this surface", async () => {
		db.run(
			`INSERT INTO api_keys (id, name, hashed_key, prefix_last_8, created_at, is_active)
			 VALUES ('key-1', 'impatience (claude)', 'sha256$deadbeef', '12345678', ?, 1)`,
			[NOW - 1_000],
		);
		insertAccount();
		usageCache.set("acct-1", anthropicUsage(90, null));
		const wire = JSON.stringify(await read());
		expect(wire).not.toContain("impatience");
		for (const forbidden of [
			"keyId",
			"keyName",
			// Quoted, because "pin" is a substring of the routing context name.
			'"pin"',
			"eligibleAccountIds",
			"unprojectableAccountIds",
		]) {
			expect(wire).not.toContain(forbidden);
		}
	});

	it("carries no token material", async () => {
		insertAccount({ access_token: "at-secret", refresh_token: "rt-secret" });
		const wire = JSON.stringify(await read());
		expect(wire).not.toContain("at-secret");
		expect(wire).not.toContain("rt-secret");
	});
});

/**
 * The pool's recovery instant, over hold sets rather than a database.
 *
 * `nextAvailableAtMs` is read together with `defaultRoutable`: an empty pool
 * with an instant renders as `degraded`, and one without renders as
 * `unhealthy`. The rule the reader above exercises end to end is pinned here on
 * its own, including the cases a real account cannot easily be manoeuvred into.
 */
describe("earliestPoolRecoveryMs", () => {
	function holds(
		over: Partial<Parameters<typeof earliestPoolRecoveryMs>[0][number]> = {},
	) {
		return {
			cause: "ok",
			paused: false,
			cooldownLockMs: null,
			causeResetMs: null,
			gateRecoveryMs: null,
			...over,
		};
	}

	it("states nothing for an empty pool", () => {
		expect(earliestPoolRecoveryMs([])).toBeNull();
	});

	it("ignores an account nothing is holding", () => {
		// A non-limiting provider status still resolves a stored window reset. The
		// account is routable NOW, so that instant is a quota fact and not a
		// recovery the pool is waiting for.
		expect(
			earliestPoolRecoveryMs([
				holds({ cause: "allowed", causeResetMs: 1_700_000_000_000 }),
			]),
		).toBeNull();
	});

	it("leaves a NON-BLOCKING window reset out of a gated account's recovery", () => {
		// The regression this rule exists for: a healthy account carrying a reset
		// a day out, held for two minutes by the provider-wide overload breaker.
		// Reaching for the account's own instant because SOMETHING is holding it
		// published the pool as recovering tomorrow — the reset binds nothing,
		// and the only hold in force lifts in two minutes.
		expect(
			earliestPoolRecoveryMs([
				holds({
					cause: "allowed",
					causeResetMs: 1_700_086_400_000,
					gateRecoveryMs: 1_700_000_120_000,
				}),
			]),
		).toBe(1_700_000_120_000);
	});

	it("keeps the reset when the cause DOES block", () => {
		// The mirror image, and why the cause is read rather than ignored: a spent
		// window resetting tomorrow outlasts the two-minute gate, and the account
		// is not back until it turns over.
		expect(
			earliestPoolRecoveryMs([
				holds({
					cause: "usage_exhausted",
					causeResetMs: 1_700_086_400_000,
					gateRecoveryMs: 1_700_000_120_000,
				}),
			]),
		).toBe(1_700_086_400_000);
	});

	it("takes the LATEST hold within one account", () => {
		expect(
			earliestPoolRecoveryMs([
				holds({
					cause: "usage_exhausted",
					cooldownLockMs: 1_000,
					causeResetMs: 5_000,
					gateRecoveryMs: 3_000,
				}),
			]),
		).toBe(5_000);
	});

	it("takes a routing gate that outlasts the account's own holds", () => {
		expect(
			earliestPoolRecoveryMs([
				holds({
					cause: "rate_limited",
					cooldownLockMs: 1_000,
					causeResetMs: 1_000,
					gateRecoveryMs: 9_000,
				}),
			]),
		).toBe(9_000);
	});

	it("takes the EARLIEST across accounts once each is resolved", () => {
		expect(
			earliestPoolRecoveryMs([
				holds({
					cause: "rate_limited",
					cooldownLockMs: 8_000,
					causeResetMs: 8_000,
				}),
				holds({
					cause: "rate_limited",
					cooldownLockMs: 2_000,
					causeResetMs: 2_000,
				}),
			]),
		).toBe(2_000);
	});

	it("drops a paused account entirely, cooldown or no cooldown", () => {
		// An operator pause has no scheduled lift, so the stored cooldown the row
		// happens to carry says nothing about when this account comes back.
		expect(
			earliestPoolRecoveryMs([
				holds({
					cause: "rate_limited",
					paused: true,
					cooldownLockMs: 1_000,
					causeResetMs: 1_000,
				}),
			]),
		).toBeNull();
	});

	it("drops an account held with no scheduled lift rather than treating it as zero", () => {
		// Held (its window is spent) but with nothing stating when that lifts. The
		// pool learns nothing from it; the honest answer is that this account
		// contributes no deadline, not that it recovers at once.
		expect(
			earliestPoolRecoveryMs([holds({ cause: "usage_exhausted" })]),
		).toBeNull();
	});

	it("keeps an undateable hold indefinite even beside a timed one", () => {
		// A spent window whose reset nobody reported, plus a routing gate lifting
		// in three seconds. The gate is not what is holding this account back, so
		// letting it answer for the account would publish a recovery at a moment
		// the exhaustion is still in force — the same rule a pause already had.
		expect(
			earliestPoolRecoveryMs([
				holds({ cause: "usage_exhausted", gateRecoveryMs: 3_000 }),
			]),
		).toBeNull();
	});

	it("still answers from the accounts that CAN state a deadline", () => {
		expect(
			earliestPoolRecoveryMs([
				holds({ cause: "usage_exhausted" }),
				holds({ paused: true }),
				holds({
					cause: "rate_limited",
					cooldownLockMs: 4_000,
					causeResetMs: 4_000,
				}),
			]),
		).toBe(4_000);
	});
});

describe("per-window forecasts", () => {
	it("suppresses paused forecasts without losing observations, and recomputes on resume", async () => {
		insertAccount({ id: "active", name: "active" });
		insertAccount({
			id: "paused",
			name: "paused",
			paused: 1,
			pause_reason: "manual",
		});
		const now = Date.now();
		const shortReset = now + 3_600_000;
		const weeklyReset = now + 5 * 86_400_000;
		const usage = anthropicUsage(60, 60, {
			five_hour: {
				utilization: 60,
				resets_at: new Date(shortReset).toISOString(),
			},
			seven_day: {
				utilization: 60,
				resets_at: new Date(weeklyReset).toISOString(),
			},
			seven_day_oauth_apps: {
				utilization: 20,
				resets_at: new Date(weeklyReset).toISOString(),
			},
			limits: [
				{
					kind: "weekly_scoped",
					group: "7d",
					percent: 60,
					resets_at: new Date(weeklyReset).toISOString(),
					scope: { model: { id: "fable", display_name: "Fable" } },
					is_active: true,
				},
			],
		});
		for (const id of ["active", "paused"]) usageCache.set(id, usage);
		const dbOps = fakeDbOps();
		dbOps.getRecentUsageSnapshotsForAccounts = async () =>
			["active", "paused"].flatMap((accountId) =>
				Array.from({ length: 5 }, (_, i) => ({
					accountId,
					provider: "anthropic",
					observedAt: now - (5 - i) * 30 * 60_000,
					planTier: null,
					rateLimitTier: null,
					sampledAt: now - (5 - i) * 30 * 60_000,
					fiveHourPct: 60 - (5 - i) * 7.5,
					fiveHourReset: shortReset,
					sevenDayPct: 60,
					sevenDayReset: weeklyReset,
				})),
			);
		const reader = createPublicSnapshotReader(dbOps, fakeConfig, fakeStrategy);
		const snapshot = await reader(now);
		const active = snapshot.accounts[0];
		const paused = snapshot.accounts[1];
		expect(snapshot.accounts.map((a) => a.id)).toEqual(["active", "paused"]);
		expect(snapshot.pool.paused).toBe(1);
		expect(paused?.paused).toBe(true);
		expect(paused?.measurementState).toBe("fresh");
		expect(paused?.windows).toHaveLength(4);
		expect(active?.windows[0]?.prediction).not.toBeNull();
		for (const kind of ["five_hour", "seven_day", "weekly_scoped"])
			expect(
				active?.windows.find((w) => w.kind === kind)?.forecast,
			).toMatchObject({
				state: "projected",
				exhaustsAtMs: expect.any(Number),
			});
		expect(
			paused?.windows.every(
				(w) => w.forecast === null && w.prediction === null,
			),
		).toBe(true);
		const observations = (windows: PublicWindowSnapshot[] = []) =>
			windows.map(({ forecast, prediction, observedAtMs, ...w }) => w);
		expect(observations(paused?.windows)).toEqual(
			observations(active?.windows),
		);
		expect(
			paused?.windows.every((w) => w.observedAtMs === paused.usageObservedAtMs),
		).toBe(true);
		const dto = toPublicAccountsDto(snapshot);
		expect(dto.accounts[1]?.availability.state).toBe("paused");
		for (const w of dto.accounts[1]?.windows ?? [])
			expect(w.forecast).toEqual({
				outcome: "unknown",
				quality: "unavailable",
				reason: "other",
				exhaustsAt: null,
				reassessAt: null,
				targetPct: 100,
			});

		db.run("UPDATE accounts SET paused = 0, pause_reason = NULL WHERE id = ?", [
			"paused",
		]);
		const resumed = (await reader(now)).accounts[1];
		expect(resumed?.paused).toBe(false);
		expect(observations(resumed?.windows)).toEqual(
			observations(paused?.windows),
		);
		expect(resumed?.windows[0]?.prediction).not.toBeNull();
		for (const kind of ["five_hour", "seven_day", "weekly_scoped"])
			expect(
				resumed?.windows.find((w) => w.kind === kind)?.forecast,
			).toMatchObject({
				state: "projected",
				exhaustsAtMs: expect.any(Number),
			});
	});

	it("keeps weekly lifetime evidence when the five-hour window is idle", async () => {
		insertAccount();
		const now = Date.now();
		usageCache.set(
			"acct-1",
			anthropicUsage(0, 60, {
				five_hour: {
					utilization: 0,
					resets_at: new Date(now + 3_600_000).toISOString(),
				},
				seven_day: {
					utilization: 60,
					resets_at: new Date(now + 5 * 86_400_000).toISOString(),
				},
			}),
		);
		const snapshot = await read(fakeStrategy(), fakeConfig, now);
		expect(windowOf(snapshot, "five_hour")?.forecast).toEqual({
			state: "learning",
			reason: "no-usage",
			readyAtMs: null,
		});
		const weekly = windowOf(snapshot, "seven_day");
		expect(weekly?.prediction).toBeNull();
		expect(weekly?.forecast).toMatchObject({
			state: "projected",
			lowConfidence: false,
		});
		const dto = toPublicAccountsDto(snapshot);
		expect(dto.accounts[0]?.windows[1]?.forecast?.exhaustsAt).toBeString();
	});

	it.each([
		"stale",
		"untimed",
		"missing",
	])("withholds forecasts for %s observations", async (mode) => {
		insertAccount();
		if (mode === "stale")
			usageCache.setWithAgeForTests(
				"acct-1",
				anthropicUsage(20, 60),
				USAGE_CACHE_TTL_MS + 1_000,
			);
		if (mode === "untimed")
			usageCache.setUntimed("acct-1", anthropicUsage(20, 60));
		expect(
			(await read()).accounts[0]?.windows.every((w) => w.forecast === null),
		).toBe(true);
	});

	function weeklyWindow(
		over: Partial<PublicWindowSnapshot> = {},
	): PublicWindowSnapshot {
		return {
			kind: "seven_day",
			scopeId: null,
			label: "Weekly",
			utilizationPct: 60,
			observedAtMs: NOW,
			resetsAtMs: NOW + 5 * 86_400_000,
			targetPct: 100,
			prediction: null,
			forecast: null,
			...over,
		};
	}
	const source = () => ({
		id: "acct-1",
		name: "example",
		provider: "anthropic",
		usageData: anthropicUsage(0, 60),
		usageObservedAtMs: NOW,
	});

	it("clears existing window forecasts when their source is paused", () => {
		const windows = [weeklyWindow()];
		attachWindowForecasts(windows, source(), NOW);
		expect(windows[0]?.forecast?.state).toBe("projected");
		attachWindowForecasts(windows, { ...source(), paused: true }, NOW);
		expect(windows[0]?.forecast).toBeNull();
		attachWindowForecasts(windows, { ...source(), paused: false }, NOW);
		expect(windows[0]?.forecast?.state).toBe("projected");
	});

	it.each([
		{ observedAtMs: NOW - 1 },
		{ resetsAtMs: NOW + 1 },
		{ utilizationPct: 59 },
	])("does not attach a forecast to mismatched evidence %j", (over) => {
		const windows = [weeklyWindow(over)];
		attachWindowForecasts(windows, source(), NOW);
		expect(windows[0]?.forecast).toBeNull();
	});

	it("withholds spent evidence after its reset has elapsed", () => {
		const windows = [
			weeklyWindow({ utilizationPct: 100, resetsAtMs: NOW - 1 }),
		];
		attachWindowForecasts(
			windows,
			{
				...source(),
				usageData: anthropicUsage(0, 100, {
					seven_day: {
						utilization: 100,
						resets_at: new Date(NOW - 1).toISOString(),
					},
				}),
			},
			NOW,
		);
		expect(windows[0]?.forecast).toBeNull();
	});

	it("preserves revision-anchor learning instead of using the full weekly age", () => {
		const windows = [weeklyWindow()];
		attachWindowForecasts(
			windows,
			{
				...source(),
				burnAnchors: {
					sevenDay: {
						anchorMs: NOW - 30 * 60_000,
						anchorPct: 50,
						windowResetMs: NOW + 5 * 86_400_000,
					},
				},
			},
			NOW,
		);
		expect(windows[0]?.forecast).toEqual({
			state: "learning",
			reason: "short-history",
			readyAtMs: NOW + 30 * 60_000,
		});
	});

	it("exposes a conservative family forecast only with a matching weekly cycle", () => {
		const resetsAtMs = NOW + 5 * 86_400_000;
		const scoped = {
			kind: "weekly_scoped" as const,
			group: "7d",
			percent: 60,
			resets_at: new Date(resetsAtMs).toISOString(),
			scope: { model: { id: "fable", display_name: "Fable" } },
			is_active: true,
		};
		const input = {
			...source(),
			usageData: anthropicUsage(0, 60, { limits: [scoped] }),
		};
		const windows = [
			weeklyWindow({ kind: "weekly_scoped", scopeId: "fable" }),
			weeklyWindow({
				kind: "seven_day_oauth_apps",
				scopeId: "seven_day_oauth_apps",
			}),
		];
		attachWindowForecasts(windows, input, NOW);
		expect(windows[0]?.forecast).toMatchObject({
			state: "projected",
			lowConfidence: true,
		});
		expect(windows[1]?.forecast).toBeNull();
		const mismatch = [
			weeklyWindow({
				kind: "weekly_scoped",
				scopeId: "fable",
				resetsAtMs: resetsAtMs + 3_600_000,
			}),
		];
		attachWindowForecasts(
			mismatch,
			{
				...input,
				usageData: anthropicUsage(0, 60, {
					limits: [
						{
							...scoped,
							resets_at: new Date(resetsAtMs + 3_600_000).toISOString(),
						},
					],
				}),
			},
			NOW,
		);
		expect(mismatch[0]?.forecast).toBeNull();
	});
});

describe("a provider whose short window is a calendar day", () => {
	const devinUsage = (dailyPct: number, weeklyPct: number) =>
		({
			kind: "devin",
			quotaBased: true,
			daily: { utilization: dailyPct, resetAt: NOW + 6 * 60 * 60 * 1000 },
			weekly: {
				utilization: weeklyPct,
				resetAt: NOW + 3 * 24 * 60 * 60 * 1000,
			},
			planName: "Team",
			email: null,
			accountId: null,
		}) as never;

	it("publishes BOTH of Devin's windows, not just the weekly one", async () => {
		// Publishing the weekly alone would let a consumer pace off 65% while the
		// daily window it actually stops on sat at 100%.
		insertAccount({ id: "acct-1", provider: "devin" });
		usageCache.set("acct-1", devinUsage(100, 65));
		const snapshot = await read();

		expect(snapshot.accounts[0]?.measurementState).toBe("fresh");
		expect(snapshot.accounts[0]?.windows.map((w) => w.kind)).toEqual([
			"seven_day",
			"daily",
		]);
		expect(windowOf(snapshot, "daily")?.utilizationPct).toBe(100);
		expect(windowOf(snapshot, "seven_day")?.utilizationPct).toBe(65);
		// No 5-hour window is invented for a provider that runs none.
		expect(windowOf(snapshot, "five_hour")).toBeUndefined();
	});

	it("reaches the wire as `other` with a null scope, not as a new enum value", async () => {
		insertAccount({ id: "acct-1", provider: "devin" });
		usageCache.set("acct-1", devinUsage(40, 65));
		const dto = toPublicAccountsDto(await read());
		const daily = dto.accounts[0]?.windows.find((w) => w.label === "Daily");
		expect(daily?.kind).toBe("other");
		expect(daily?.scopeId).toBeNull();
	});
});

it("omits disabled accounts from public inventory, counts, and provider discovery", async () => {
	insertAccount({ id: "enabled", name: "Enabled", provider: "codex" });
	insertAccount({
		id: "disabled",
		name: "Disabled",
		provider: "anthropic",
		paused: 1,
		pause_reason: "subscription_expired",
	});
	db.run("UPDATE accounts SET disabled = 1 WHERE id = 'disabled'");
	const snapshot = await createPublicSnapshotReader(
		fakeDbOps(),
		fakeConfig,
		() => fakeStrategy(),
	)(NOW);
	expect(snapshot.accounts.map((a) => a.id)).toEqual(["enabled"]);
	expect(snapshot.pool.configured).toBe(1);
	expect(snapshot.pool.paused).toBe(0);
	expect(snapshot.providers.map((p) => p.provider)).toEqual(["codex"]);
});

describe("usage ceilings", () => {
	const at = Date.now();
	const weeklyResetMs = at + 3 * 86_400_000;
	function ceilinged(fiveHourPct: number | null, weeklyPct: number | null) {
		insertAccount();
		db.run(
			"UPDATE accounts SET usage_ceiling_5h_pct = ?, usage_ceiling_weekly_pct = ? WHERE id = ?",
			[fiveHourPct, weeklyPct, "acct-1"],
		);
	}
	function usage(weekly: number, fable = 10): AnthropicUsageData {
		return {
			five_hour: {
				utilization: 20,
				resets_at: new Date(at + 3_600_000).toISOString(),
			},
			seven_day: {
				utilization: weekly,
				resets_at: new Date(weeklyResetMs).toISOString(),
			},
			limits: [
				{
					kind: "weekly_scoped",
					group: "7d",
					percent: fable,
					resets_at: new Date(weeklyResetMs).toISOString(),
					scope: { model: { id: "fable", display_name: "Fable" } },
					is_active: true,
				},
			],
		} as AnthropicUsageData;
	}

	it("targets each window at the ceiling that covers it", async () => {
		ceilinged(50, 60);
		usageCache.set("acct-1", usage(30));
		const snapshot = await read(fakeStrategy(), fakeConfig, at);
		const targets = Object.fromEntries(
			(snapshot.accounts[0]?.windows ?? []).map((w) => [
				w.scopeId ?? w.kind,
				w.targetPct,
			]),
		);
		expect(targets).toEqual({ five_hour: 50, seven_day: 60, fable: 60 });
		expect(
			toPublicAccountsDto(snapshot).accounts[0]?.windows.map(
				(w) => w.forecast.targetPct,
			),
		).toEqual([50, 60, 60]);
	});

	it("targets 100 without a ceiling", async () => {
		insertAccount();
		usageCache.set("acct-1", usage(30));
		const snapshot = await read(fakeStrategy(), fakeConfig, at);
		expect(
			snapshot.accounts[0]?.windows.every((w) => w.targetPct === 100),
		).toBe(true);
	});

	it("blocks an account an account-wide ceiling holds", async () => {
		ceilinged(null, 60);
		usageCache.set("acct-1", usage(65));
		const snapshot = await read(fakeStrategy(), fakeConfig, at);
		expect(snapshot.accounts[0]?.usageCeilingHold).toEqual({
			recoveryAtMs: weeklyResetMs,
		});
		expect(toPublicAccountsDto(snapshot).accounts[0]?.availability).toEqual({
			state: "blocked",
			reason: "usage_ceiling",
			availableAt: new Date(weeklyResetMs).toISOString(),
		});
		expect(snapshot.pool.defaultRoutable).toBe(0);
	});

	it("dates no lift for a ceiling on unknown usage", async () => {
		ceilinged(null, 60);
		const snapshot = await read(fakeStrategy(), fakeConfig, at);
		expect(snapshot.accounts[0]?.usageCeilingHold).toEqual({
			recoveryAtMs: null,
		});
		expect(toPublicAccountsDto(snapshot).accounts[0]?.availability).toEqual({
			state: "blocked",
			reason: "usage_ceiling",
			availableAt: null,
		});
	});

	it("leaves the account available when only a family is held", async () => {
		ceilinged(null, 60);
		usageCache.set("acct-1", usage(30, 70));
		const snapshot = await read(fakeStrategy(), fakeConfig, at);
		expect(snapshot.accounts[0]?.usageCeilingHold).toBeNull();
		expect(toPublicAccountsDto(snapshot).accounts[0]?.availability.state).toBe(
			"available",
		);
	});
});
