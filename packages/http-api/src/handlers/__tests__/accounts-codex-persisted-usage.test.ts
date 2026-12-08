/**
 * Codex usage recovery order in the accounts list.
 *
 * The dashboard used to reconstruct a Codex account's usage from the newest
 * STORED REQUEST PAYLOAD whenever the live cache was empty. Those headers can
 * predate the account's current window by hours, so a pre-lock 99% reading was
 * resurrected and re-seeded into the cache as if it were current. Every Codex
 * observation now persists its snapshot on the account row, and that column
 * wins whenever it is at least as new as anything a payload could carry.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@clankermux/config";
import type { DatabaseOperations } from "@clankermux/database";
import { usageCache } from "@clankermux/providers";
import type { AccountResponse, FullUsageData } from "@clankermux/types";
import { createAccountsListHandler } from "../accounts";

const HOUR_MS = 60 * 60 * 1000;
const ACCOUNT_ID = "acc-codex-persisted";

interface AccountRow {
	id: string;
	name: string;
	provider: string | null;
	request_count: number;
	total_requests: number;
	last_used: number | null;
	created_at: number;
	expires_at: number | null;
	rate_limited_until: number | null;
	rate_limited_reason: string | null;
	rate_limited_at: number | null;
	rate_limit_reset: number | null;
	rate_limit_status: string | null;
	rate_limit_remaining: number | null;
	session_start: number | null;
	session_request_count: number;
	refresh_token: string;
	access_token: string | null;
	paused: 0 | 1;
	priority: number;
	token_valid: 0 | 1;
	rate_limited: 0 | 1;
	session_info: string | null;
	auto_fallback_enabled: 0 | 1;
	auto_refresh_enabled: 0 | 1;
	auto_pause_on_overage_enabled: 0 | 1;
	peak_hours_pause_enabled: 0 | 1;
	codex_auto_apply_reset_credits_enabled: 0 | 1;
	codex_auto_apply_reset_on_weekly_limit_enabled: 0 | 1;
	anthropic_auto_apply_banked_resets_enabled: 0 | 1;
	anthropic_auto_apply_banked_reset_on_weekly_limit_enabled: 0 | 1;
	custom_endpoint: string | null;
	model_mappings: string | null;
	model_fallbacks: string | null;
	billing_type: string | null;
	pause_reason: string | null;
	codex_usage_json: string | null;
	codex_usage_observed_at: number | null;
}

function makeAccountRow(overrides: Partial<AccountRow>): AccountRow {
	return {
		id: ACCOUNT_ID,
		name: "Codex Persisted",
		provider: "codex",
		request_count: 0,
		total_requests: 0,
		last_used: null,
		created_at: Date.now(),
		expires_at: Date.now() + 60_000,
		rate_limited_until: null,
		rate_limited_reason: null,
		rate_limited_at: null,
		rate_limit_reset: null,
		rate_limit_status: null,
		rate_limit_remaining: null,
		session_start: null,
		session_request_count: 0,
		refresh_token: "refresh-token",
		access_token: "access-token",
		paused: 0,
		priority: 0,
		token_valid: 1,
		rate_limited: 0,
		session_info: "-",
		auto_fallback_enabled: 0,
		auto_refresh_enabled: 0,
		auto_pause_on_overage_enabled: 0,
		peak_hours_pause_enabled: 0,
		codex_auto_apply_reset_credits_enabled: 0,
		codex_auto_apply_reset_on_weekly_limit_enabled: 0,
		anthropic_auto_apply_banked_resets_enabled: 0,
		anthropic_auto_apply_banked_reset_on_weekly_limit_enabled: 0,
		custom_endpoint: null,
		model_mappings: null,
		model_fallbacks: null,
		billing_type: null,
		pause_reason: null,
		codex_usage_json: null,
		codex_usage_observed_at: null,
		...overrides,
	};
}

/** A stored request payload row carrying Codex usage response headers. */
function payloadRow(
	timestampMs: number,
	sevenDayPercent: number,
): { json: string; timestamp: number } {
	return {
		timestamp: timestampMs,
		json: JSON.stringify({
			response: {
				status: 200,
				headers: {
					"x-codex-secondary-window-minutes": String(7 * 24 * 60),
					"x-codex-secondary-used-percent": String(sevenDayPercent),
					"x-codex-secondary-reset-at": String(
						Math.floor((timestampMs + 3 * 24 * HOUR_MS) / 1000),
					),
				},
			},
			meta: { timestamp: timestampMs },
		}),
	};
}

function makeDbOps(
	accounts: AccountRow[],
	payloads: Array<{ json: string; timestamp: number }>,
	payloadQueries: string[],
): DatabaseOperations {
	return {
		getAdapter: () => ({
			query: async (sql: string) => {
				if (sql.includes("FROM accounts")) return accounts;
				if (sql.includes("request_payloads")) {
					payloadQueries.push(sql);
					return payloads.map((row, index) => ({
						id: String(index),
						timestamp: row.timestamp,
					}));
				}
				return [];
			},
			get: async (_sql: string, params: unknown[]) =>
				payloads[Number(params[0])] ?? null,
		}),
		getStatsRepository: () => ({
			getSessionStats: async () => new Map(),
			getActiveSessionCountsByAccount: async () => new Map(),
		}),
		getLatestUsageSnapshots: async () => [],
		getRecentUsageSnapshotsForAccounts: async () => [],
	} as unknown as DatabaseOperations;
}

function makeConfig(usageThrottling = false): Config {
	return {
		getUsageThrottlingFiveHourEnabled: () => usageThrottling,
		getUsageThrottlingWeeklyEnabled: () => usageThrottling,
		getPayloadRetentionMs: () => 24 * 60 * 60_000,
	} as unknown as Config;
}

const config = makeConfig();

async function run(
	row: Partial<AccountRow>,
	payloads: Array<{ json: string; timestamp: number }> = [],
	handlerConfig: Config = config,
): Promise<{ account: AccountResponse | undefined; payloadQueries: string[] }> {
	const payloadQueries: string[] = [];
	const handler = createAccountsListHandler(
		makeDbOps([makeAccountRow(row)], payloads, payloadQueries),
		handlerConfig,
	);
	const response = await handler();
	const body = (await response.json()) as AccountResponse[];
	return { account: body.find((a) => a.id === ACCOUNT_ID), payloadQueries };
}

/** The persisted-column snapshot: a live 7d window at `percent`. */
function persistedSnapshot(
	percent: number,
	extra: Record<string, unknown> = {},
): string {
	return JSON.stringify({
		five_hour: null,
		seven_day: {
			utilization: percent,
			resets_at: new Date(Date.now() + 3 * 24 * HOUR_MS).toISOString(),
		},
		...extra,
	});
}

beforeEach(() => usageCache.delete(ACCOUNT_ID));
afterEach(() => usageCache.delete(ACCOUNT_ID));

/**
 * The Codex usage column stores an Anthropic-shaped payload, so the weekly
 * reading is the flat `seven_day` key. `FullUsageData` also covers providers
 * with no such key, hence the narrowing.
 */
function sevenDayPct(usage: FullUsageData | null | undefined): number | null {
	if (!usage || !("seven_day" in usage)) return null;
	return usage.seven_day?.utilization ?? null;
}

describe("accounts list — Codex persisted-usage recovery", () => {
	it("serves the column and skips the payload scan when it is newer than last_used", async () => {
		const now = Date.now();
		const { account, payloadQueries } = await run(
			{
				last_used: now - 2 * HOUR_MS,
				codex_usage_json: persistedSnapshot(100),
				codex_usage_observed_at: now - HOUR_MS,
			},
			[payloadRow(now - 2 * HOUR_MS, 99)],
		);

		expect(sevenDayPct(account?.usageData)).toBe(100);
		// The scan is not merely out-voted — it never runs.
		expect(payloadQueries).toHaveLength(0);
	});

	it("prefers a newer payload row over an older column", async () => {
		const now = Date.now();
		const { account, payloadQueries } = await run(
			{
				last_used: now - 10 * 60 * 1000,
				codex_usage_json: persistedSnapshot(40),
				codex_usage_observed_at: now - 6 * HOUR_MS,
			},
			[payloadRow(now - 10 * 60 * 1000, 77)],
		);

		expect(sevenDayPct(account?.usageData)).toBe(77);
		expect(payloadQueries).toHaveLength(1);
	});

	it("falls back to the payload scan when the column JSON is malformed", async () => {
		const now = Date.now();
		const { account, payloadQueries } = await run(
			{
				last_used: now - 10 * 60 * 1000,
				codex_usage_json: "{not json",
				codex_usage_observed_at: now,
			},
			[payloadRow(now - 10 * 60 * 1000, 55)],
		);

		expect(sevenDayPct(account?.usageData)).toBe(55);
		expect(payloadQueries).toHaveLength(1);
	});

	it("drops a column window whose reset has already passed", async () => {
		const now = Date.now();
		const expired = JSON.stringify({
			five_hour: null,
			seven_day: {
				utilization: 88,
				resets_at: new Date(now - HOUR_MS).toISOString(),
			},
		});

		const { account } = await run({
			last_used: null,
			codex_usage_json: expired,
			codex_usage_observed_at: now,
		});

		// The stale window is zeroed by the normalizer, which then finds nothing
		// live left to serve.
		expect(account?.usageData ?? null).toBeNull();
	});

	it("serves nothing when neither source has anything", async () => {
		const { account } = await run({ last_used: null });
		expect(account?.usageData ?? null).toBeNull();
		expect(account?.usageAsOfIso ?? null).toBeNull();
	});

	it("carries the column's credits state onto the served data", async () => {
		const now = Date.now();
		const { account } = await run({
			last_used: null,
			codex_usage_json: persistedSnapshot(30, {
				codexCredits: {
					hasCredits: true,
					balance: 4.5,
					unlimited: false,
					planType: "pro",
					weeklyUsedPct: 30,
				},
			}),
			codex_usage_observed_at: now,
		});

		expect(account?.codexCredits?.hasCredits).toBe(true);
		expect(account?.codexCredits?.balance).toBe(4.5);
	});

	it("labels served column data with its real observation time", async () => {
		const observedAt = Date.now() - 45 * 60 * 1000;
		const { account } = await run({
			last_used: null,
			codex_usage_json: persistedSnapshot(60),
			codex_usage_observed_at: observedAt,
		});

		expect(account?.usageAsOfIso).toBe(new Date(observedAt).toISOString());
	});

	it("does NOT re-seed the usage cache from the column (no relabelling as fresh)", async () => {
		const now = Date.now();
		await run({
			last_used: null,
			codex_usage_json: persistedSnapshot(70),
			codex_usage_observed_at: now - 3 * HOUR_MS,
		});

		expect(usageCache.peekAge(ACCOUNT_ID)).toBeNull();
	});

	it("still re-seeds the cache when a payload row wins (legacy behavior)", async () => {
		const now = Date.now();
		await run({ last_used: now - 5 * 60 * 1000 }, [
			payloadRow(now - 5 * 60 * 1000, 33),
		]);

		expect(usageCache.peekAge(ACCOUNT_ID)).not.toBeNull();
	});

	it("keeps the column's credits when the snapshot has no live windows left", async () => {
		const now = Date.now();
		// Every window in the snapshot has already reset (and there are no
		// `limits[]`), so the normalizer yields nothing displayable — but the
		// account is still on credits, and that state only survives in this column
		// after a restart.
		const spent = JSON.stringify({
			five_hour: {
				utilization: 12,
				resets_at: new Date(now - 2 * HOUR_MS).toISOString(),
			},
			seven_day: {
				utilization: 88,
				resets_at: new Date(now - HOUR_MS).toISOString(),
			},
			codexCredits: {
				hasCredits: true,
				balance: 12.5,
				unlimited: false,
				planType: "pro",
				weeklyUsedPct: 88,
			},
		});

		const { account } = await run({
			last_used: null,
			codex_usage_json: spent,
			codex_usage_observed_at: now,
		});

		expect(account?.usageData ?? null).toBeNull();
		expect(account?.codexCredits?.hasCredits).toBe(true);
		expect(account?.codexCredits?.balance).toBe(12.5);
	});
});

// ---------------------------------------------------------------------------
// "Requests are being delayed" is a claim about what the PROXY is doing, and the
// proxy gates throttling on the live usage cache. Column-served data is NOT
// written back into that cache, so it must never produce a throttle display —
// otherwise a days-old snapshot announces a delay that is not happening.
// ---------------------------------------------------------------------------

describe("accounts list — throttle display vs the persisted column", () => {
	/** A 7d window far ahead of its pro-rata pace: throttling material. */
	const NEAR_LIMIT_PCT = 99;

	it("never reports a throttle for column-served usage", async () => {
		const now = Date.now();
		const { account } = await run(
			{
				last_used: null,
				codex_usage_json: persistedSnapshot(NEAR_LIMIT_PCT),
				codex_usage_observed_at: now,
			},
			[],
			makeConfig(true),
		);

		// The reading is served (the bars are honest, annotated with their age)…
		expect(sevenDayPct(account?.usageData)).toBe(NEAR_LIMIT_PCT);
		// …but the delay claim is not made.
		expect(account?.usageThrottledUntil ?? null).toBeNull();
		expect(account?.usageThrottledWindows ?? []).toEqual([]);
	});

	it("still reports a throttle for payload-served usage (cache re-warmed)", async () => {
		const now = Date.now();
		const { account } = await run(
			{ last_used: now - 5 * 60 * 1000 },
			[payloadRow(now - 5 * 60 * 1000, NEAR_LIMIT_PCT)],
			makeConfig(true),
		);

		expect(account?.usageThrottledUntil).not.toBeNull();
		expect(account?.usageThrottledWindows).toContain("seven_day");
	});
});
