import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "@clankermux/config";
import { usageCache } from "@clankermux/providers";
import {
	applyProviderOverloadCooldown,
	clearProviderOverloadCooldown,
	inspectProviderOverload,
	tryAcquireProviderOverloadProbe,
} from "@clankermux/proxy";
import type { Account, AnthropicUsageData } from "@clankermux/types";
import type { PublicAccountSnapshot } from "../public-snapshot";
import { buildWorkloadAvailability } from "../public-workload-availability";

const NOW = 1700000000000;
const config = { getUsageThrottlingWeeklyEnabled: () => false } as Config;
const account = {
	id: "a",
	name: "Example",
	provider: "anthropic",
	paused: false,
	cause: "ok",
	availableAtMs: null,
	usageCeilingHold: null,
	windows: [{ kind: "weekly_scoped", scopeId: "fable", label: "Fable" }],
} as PublicAccountSnapshot;
const routing = { id: "a", name: "Example", provider: "anthropic" } as Account;
function usage(scoped = 100): AnthropicUsageData {
	return {
		five_hour: {
			utilization: 10,
			resets_at: new Date(NOW + 3600000).toISOString(),
		},
		seven_day: {
			utilization: 40,
			resets_at: new Date(NOW + 86400000).toISOString(),
		},
		limits: [
			{
				kind: "weekly_scoped",
				group: "7d",
				percent: scoped,
				resets_at: new Date(NOW + 86400000).toISOString(),
				scope: { model: { id: "fable", display_name: "Fable" } },
				is_active: true,
			},
		],
	};
}
const read = (data: AnthropicUsageData | null = usage()) =>
	buildWorkloadAvailability(
		[account],
		[routing],
		["a"],
		new Map([["a", data]]),
		true,
		config,
		NOW,
	);
beforeEach(() => clearProviderOverloadCooldown());
afterEach(() => clearProviderOverloadCooldown());
describe("workload availability", () => {
	it("does not equate provider availability with family availability", () => {
		const rows = read();
		expect(
			rows.find((r) => r.id === "class:anthropic")?.availableAccounts,
		).toBe(1);
		expect(rows.find((r) => r.id === "family:fable")).toMatchObject({
			availableAccounts: 0,
			constrainedAccounts: 1,
			nextRecoveryAtMs: NOW + 86400000,
			parentId: "class:anthropic",
		});
	});
	it("missing readings do not become hard routing exclusions", () => {
		expect(read(null).every((r) => r.availableAccounts === 1)).toBe(true);
	});
	it("unknown routing evaluation is distinct from no candidates", () => {
		const rows = buildWorkloadAvailability(
			[account],
			[routing],
			[],
			new Map(),
			false,
			config,
			NOW,
		);
		expect(
			rows.every((r) => r.unknownAccounts === 1 && r.constrainedAccounts === 0),
		).toBe(true);
	});
	it("does not promise recovery while an untimed hold remains", () => {
		const rows = buildWorkloadAvailability(
			[{ ...account, paused: true }],
			[routing],
			[],
			new Map([["a", usage()]]),
			true,
			config,
			NOW,
		);
		expect(
			rows.every(
				(r) => r.availableAccounts === 0 && r.nextRecoveryAtMs === null,
			),
		).toBe(true);
	});
	it("evaluates optional family pacing using the routing policy", () => {
		const rows = buildWorkloadAvailability(
			[account],
			[routing],
			["a"],
			new Map([["a", usage(98)]]),
			true,
			{ ...config, getUsageThrottlingWeeklyEnabled: () => true } as Config,
			NOW,
		);
		expect(rows.find((r) => r.id === "family:fable")?.constrainedAccounts).toBe(
			1,
		);
	});
});

it.each([
	null,
	"fable",
])("active overload probe blocks only its scope without claiming recovery: %s", (model) => {
	const until = applyProviderOverloadCooldown(
		"anthropic",
		Date.now() + 1000,
		model,
	);
	const now = until + 1;
	expect(
		tryAcquireProviderOverloadProbe("anthropic", model, now).admitted,
	).toBe(true);
	const before = inspectProviderOverload("anthropic", model, now);
	const rows = buildWorkloadAvailability(
		[account],
		[routing],
		["a"],
		new Map(),
		true,
		config,
		now,
	);
	expect(rows.find((r) => r.id === "family:fable")).toMatchObject({
		availableAccounts: 0,
		constrainedAccounts: 1,
		nextRecoveryAtMs: null,
	});
	expect(rows.find((r) => r.id === "class:anthropic")?.availableAccounts).toBe(
		model ? 1 : 0,
	);
	expect(inspectProviderOverload("anthropic", model, now)).toEqual(before);
});

describe("usage ceilings", () => {
	afterEach(() => usageCache.delete("ceiling-a"));
	const capped = {
		id: "ceiling-a",
		name: "Owner",
		provider: "anthropic",
		usage_ceiling_weekly_pct: 80,
	} as Account;
	const snapshot = { ...account, id: "ceiling-a" } as PublicAccountSnapshot;
	const evaluate = (candidateIds: string[]) =>
		buildWorkloadAvailability(
			[snapshot],
			[capped],
			candidateIds,
			new Map(),
			true,
			config,
			Date.now(),
		);

	it("holds only the family whose scoped window is at the ceiling", () => {
		const resetMs = Date.now() + 86_400_000;
		usageCache.set("ceiling-a", {
			five_hour: {
				utilization: 10,
				resets_at: new Date(Date.now() + 3_600_000).toISOString(),
			},
			seven_day: {
				utilization: 40,
				resets_at: new Date(resetMs).toISOString(),
			},
			limits: [
				{
					kind: "weekly_scoped",
					group: "7d",
					percent: 85,
					resets_at: new Date(resetMs).toISOString(),
					scope: { model: { id: "fable", display_name: "Fable" } },
					is_active: true,
				},
			],
		} as never);
		const rows = evaluate(["ceiling-a"]);
		expect(
			rows.find((r) => r.id === "class:anthropic")?.availableAccounts,
		).toBe(1);
		expect(rows.find((r) => r.id === "family:fable")).toMatchObject({
			availableAccounts: 0,
			constrainedAccounts: 1,
			nextRecoveryAtMs: resetMs,
		});
	});

	describe("an account-wide hold out of the candidates", () => {
		const resetMs = Date.now() + 2 * 3_600_000;
		const fiveHourCapped = {
			...capped,
			usage_ceiling_5h_pct: 60,
			usage_ceiling_weekly_pct: null,
		} as Account;
		const run = (accountSnapshot: PublicAccountSnapshot) => {
			usageCache.set("ceiling-a", {
				five_hour: {
					utilization: 70,
					resets_at: new Date(resetMs).toISOString(),
				},
				seven_day: {
					utilization: 40,
					resets_at: new Date(Date.now() + 86_400_000).toISOString(),
				},
			} as never);
			return buildWorkloadAvailability(
				[accountSnapshot],
				[fiveHourCapped],
				[],
				new Map(),
				true,
				config,
				Date.now(),
			).find((r) => r.id === "class:anthropic");
		};

		const held = {
			...snapshot,
			usageCeilingHold: { recoveryAtMs: resetMs },
		} as PublicAccountSnapshot;

		it("is scheduled by the hold's recovery", () => {
			expect(run(held)).toMatchObject({
				availableAccounts: 0,
				constrainedAccounts: 1,
				nextRecoveryAtMs: resetMs,
			});
		});

		it("is not scheduled by a soft status's reset", () => {
			expect(
				run({
					...held,
					cause: "allowed",
					availableAtMs: Date.now() + 86_400_000,
				}),
			).toMatchObject({ nextRecoveryAtMs: resetMs });
		});

		it("stays unscheduled for a paused account", () => {
			expect(run({ ...held, paused: true })).toMatchObject({
				constrainedAccounts: 1,
				nextRecoveryAtMs: null,
			});
		});
	});

	it("publishes no recovery for a ceiling held on unknown usage", () => {
		const rows = evaluate([]);
		for (const row of rows)
			expect(row).toMatchObject({
				availableAccounts: 0,
				constrainedAccounts: 1,
				nextRecoveryAtMs: null,
			});
	});
});
