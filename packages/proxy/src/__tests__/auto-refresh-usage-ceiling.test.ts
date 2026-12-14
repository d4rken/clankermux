/**
 * A translated auto-refresh prime the proxy refuses at the account's usage
 * ceiling sent nothing upstream, so it says nothing about the account's
 * health: it never counts toward the failure threshold, and it leaves a
 * genuine failure streak where it was.
 */
import { describe, expect, it, mock } from "bun:test";
import { AutoRefreshScheduler } from "../auto-refresh-scheduler";
import { createUsageCeilingResponse } from "../usage-ceiling";
import { makeAccount } from "./fixtures/proxy-terminal-harness";

type Row = {
	id: string;
	name: string;
	provider: string;
	refresh_token: string;
	access_token: string | null;
	expires_at: number | null;
	rate_limit_reset: number | null;
	custom_endpoint: string | null;
	paused: number;
	auto_pause_on_overage_enabled: number;
	pause_reason: string | null;
};

type SchedulerInternals = {
	sendTranslatedClaudePrime(row: Row): Promise<boolean>;
	consecutiveFailures: Map<string, number>;
	FAILURE_THRESHOLD: number;
};

const row: Row = {
	id: "acc-ceiling",
	name: "owner",
	provider: "anthropic",
	refresh_token: "rt",
	access_token: "at",
	expires_at: null,
	rate_limit_reset: null,
	custom_endpoint: null,
	paused: 0,
	auto_pause_on_overage_enabled: 0,
	pause_reason: null,
};

function makeScheduler(respond: () => Response) {
	const sql: string[] = [];
	const db = {
		query: mock(async () => [{ auto_refresh_enabled: 1 }]),
		run: mock(async (statement: string) => {
			sql.push(statement);
		}),
		runWithChanges: mock(async (statement: string) => {
			sql.push(statement);
			return 1;
		}),
	};
	const dispatch = mock(async () => respond());
	const scheduler = new AutoRefreshScheduler(
		db as never,
		{
			runtime: { port: 8080, clientId: "test" },
			refreshInFlight: new Map(),
		} as never,
		undefined,
		dispatch,
	) as never as SchedulerInternals;
	return { scheduler, sql, dispatch };
}

const ceilingRefusal = () =>
	createUsageCeilingResponse(
		[
			{
				account: makeAccount({ id: row.id, name: row.name }),
				blockers: [
					{
						axis: "five_hour",
						reason: "at_ceiling",
						utilization: 70,
						resetAtMs: Date.now() + 3_600_000,
					},
				],
				recoveryAtMs: Date.now() + 3_600_000,
				ceilings: { fiveHourPct: 60, weeklyPct: null },
			},
		],
		null,
		Date.now(),
	);

describe("AutoRefreshScheduler — usage ceiling refusals", () => {
	it("never pauses an account however often the ceiling refuses its prime", async () => {
		const { scheduler, sql, dispatch } = makeScheduler(ceilingRefusal);
		scheduler.consecutiveFailures.set(row.id, 2);

		for (let i = 0; i < scheduler.FAILURE_THRESHOLD + 2; i++)
			expect(await scheduler.sendTranslatedClaudePrime(row)).toBe(false);

		expect(dispatch).toHaveBeenCalledTimes(scheduler.FAILURE_THRESHOLD + 2);
		expect(sql.filter((s) => s.includes("failure_threshold"))).toEqual([]);
		// The earlier genuine streak is neither advanced nor cleared.
		expect(scheduler.consecutiveFailures.get(row.id)).toBe(2);
	});

	it("still counts an ordinary 429 toward the failure threshold", async () => {
		const { scheduler } = makeScheduler(
			() =>
				new Response(
					JSON.stringify({
						type: "error",
						error: { type: "rate_limit_error", message: "slow down" },
					}),
					{ status: 429 },
				),
		);
		await scheduler.sendTranslatedClaudePrime(row);
		expect(scheduler.consecutiveFailures.get(row.id)).toBe(1);
	});
});
