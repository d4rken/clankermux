import { describe, expect, it } from "bun:test";
import {
	computeWeeklyWorkloads,
	type RunwayAccountSource,
} from "@clankermux/core";
import type { RequestResponse } from "@clankermux/types";
import { assertPublicSchema } from "../../../../../../scripts/public-api/validate";
import type {
	PublicAccountSnapshot,
	PublicSnapshot,
	PublicWindowSnapshot,
} from "../../../services/public-snapshot";
import {
	MAX_STRING_BYTES,
	toPublicAccountsDto,
	toPublicAvailabilityReason,
	toPublicAvailabilityState,
	toPublicRequestDoneDto,
	toPublicStatusDto,
	toPublicWindowForecastDto,
	truncateUtf8,
} from "../dto";
import { toPublicWorkloadsDto } from "../workloads-dto";
import {
	assertCountsAreStatedWholeNumbers,
	assertInstantsAreIso,
} from "./wire-contract";

const NOW = Date.parse("2026-09-09T12:00:00Z");
const window = (
	over: Partial<PublicWindowSnapshot> = {},
): PublicWindowSnapshot => ({
	kind: "seven_day",
	scopeId: null,
	label: "Weekly",
	utilizationPct: 60,
	observedAtMs: NOW,
	resetsAtMs: NOW + 5 * 86400000,
	targetPct: 100,
	prediction: null,
	forecast: {
		state: "projected",
		exhaustsAtMs: NOW + 86400000,
		lowConfidence: false,
	},
	...over,
});
const account = (
	over: Partial<PublicAccountSnapshot> = {},
): PublicAccountSnapshot => ({
	id: "example",
	name: "Example",
	provider: "anthropic",
	paused: false,
	pauseReason: null,
	cause: "ok",
	availableAtMs: null,
	usageCeilingHold: null,
	credentialState: "valid",
	credentialExpiresAtMs: null,
	measurementState: "fresh",
	usageObservedAtMs: NOW,
	utilizationPct: 60,
	windows: [window()],
	isDefaultCandidate: true,
	...over,
});
const snapshot = (a = account()): PublicSnapshot =>
	({
		nowMs: NOW,
		accounts: [a],
		pool: { configured: 1, paused: 0 },
	}) as PublicSnapshot;
describe("replacement public contract", () => {
	it("keeps account identity and windows, removing ambiguous duplicate metrics", () => {
		const dto = toPublicAccountsDto(snapshot());
		expect(Object.keys(dto.accounts[0] ?? {})).toEqual([
			"id",
			"name",
			"provider",
			"availability",
			"credential",
			"measurementState",
			"usageObservedAt",
			"windows",
		]);
		expect(dto.accounts[0]?.windows[0]?.forecast).toEqual({
			outcome: "exhausts_before_reset",
			quality: "supported",
			reason: null,
			exhaustsAt: new Date(NOW + 86400000).toISOString(),
			reassessAt: null,
			targetPct: 100,
		});
		expect(dto.accounts[0]?.windows[0]).not.toHaveProperty("prediction");
		assertPublicSchema("accounts", dto);
		assertInstantsAreIso(dto);
	});
	it("does not serialize upstream secrets or extra snapshot fields", () => {
		const a = Object.assign(account(), {
			accessToken: "SECRET",
			identityEmail: "SECRET",
		});
		a.windows[0] = Object.assign(window(), { secret: "SECRET" });
		expect(JSON.stringify(toPublicAccountsDto(snapshot(a)))).not.toContain(
			"SECRET",
		);
	});
	it("preserves long IDs while bounding UTF-8 labels", () => {
		const dto = toPublicAccountsDto(
			snapshot(account({ id: "x".repeat(200), name: "🙂".repeat(100) })),
		);
		expect(dto.accounts[0]?.id).toHaveLength(200);
		expect(Buffer.byteLength(dto.accounts[0]?.name ?? "")).toBeLessThanOrEqual(
			MAX_STRING_BYTES,
		);
		expect(truncateUtf8("🙂", 3)).toBe("");
	});
	it("never reports after-reset extrapolation as exhaustion", () => {
		expect(
			toPublicWindowForecastDto(
				window({
					forecast: {
						state: "projected",
						exhaustsAtMs: NOW + 8 * 86400000,
						lowConfidence: false,
					},
				}),
				NOW,
			),
		).toMatchObject({ outcome: "lasts_until_reset", exhaustsAt: null });
		expect(
			toPublicWindowForecastDto(window({ resetsAtMs: NOW }), NOW),
		).toMatchObject({ outcome: "unknown", reason: "reset_elapsed" });
	});
	it.each([
		["no-usage", "no_usage"],
		["unstarted", "unstarted"],
		["short-history", "short_history"],
	] as const)("explains learning: %s", (reason, publicReason) => {
		const dto = toPublicWindowForecastDto(
			window({
				forecast: { state: "learning", reason, readyAtMs: NOW + 3600000 },
			}),
			NOW,
		);
		expect(dto.quality).toBe("unavailable");
		expect(dto.reason).toBe(publicReason);
		expect(dto.reassessAt).toBe(
			reason === "short-history" ? new Date(NOW + 3600000).toISOString() : null,
		);
	});
	it.each([
		window(),
		window({ utilizationPct: 100 }),
		window({
			forecast: {
				state: "projected",
				exhaustsAtMs: null,
				lowConfidence: true,
			},
		}),
		window({
			forecast: {
				state: "learning",
				reason: "short-history",
				readyAtMs: NOW + 3600000,
			},
		}),
		window({ resetsAtMs: NOW }),
	])("withholds all forecast advice for a paused account: %j", (w) => {
		const a = account({ paused: true, pauseReason: "manual", windows: [w] });
		const dto = toPublicAccountsDto(snapshot(a));
		const detail = dto.accounts[0];
		expect(detail?.availability).toEqual({
			state: "paused",
			reason: "manual",
			availableAt: null,
		});
		expect(detail?.measurementState).toBe("fresh");
		expect(detail?.usageObservedAt).toBe(new Date(NOW).toISOString());
		expect(detail?.windows[0]).toEqual({
			kind: "seven_day",
			scopeId: w.scopeId,
			label: w.label,
			utilizationPct: w.utilizationPct,
			observedAt: new Date(NOW).toISOString(),
			resetsAt: new Date(w.resetsAtMs as number).toISOString(),
			forecast: {
				outcome: "unknown",
				quality: "unavailable",
				reason: "other",
				exhaustsAt: null,
				reassessAt: null,
				targetPct: 100,
			},
		});
		assertPublicSchema("accounts", dto);
		// Serialization must not destroy evidence needed after resuming.
		expect(w.forecast).not.toBeNull();
		expect(
			toPublicAccountsDto(snapshot({ ...a, paused: false })).accounts[0]
				?.windows[0]?.forecast,
		).toEqual(toPublicWindowForecastDto(w, NOW));
	});
	it("marks stale window forecasts unavailable", () => {
		expect(
			toPublicAccountsDto(snapshot(account({ measurementState: "stale" })))
				.accounts[0]?.windows[0]?.forecast,
		).toMatchObject({
			quality: "unavailable",
			reason: "stale",
			exhaustsAt: null,
		});
	});
	describe("a window under a usage ceiling", () => {
		it("reads a reading at the ceiling as spent, not as exhausting now", () => {
			const dto = toPublicWindowForecastDto(
				window({
					utilizationPct: 60,
					targetPct: 60,
					forecast: {
						state: "projected",
						exhaustsAtMs: NOW,
						lowConfidence: false,
					},
				}),
				NOW,
			);
			expect(dto).toMatchObject({ outcome: "exhausted", targetPct: 60 });
		});

		it("reads a reading past the ceiling as spent, not at risk", () => {
			const dto = toPublicWindowForecastDto(
				window({ utilizationPct: 65, targetPct: 60 }),
				NOW,
			);
			expect(dto).toMatchObject({ outcome: "exhausted", targetPct: 60 });
		});

		it("projects a reading under the ceiling as before", () => {
			expect(
				toPublicWindowForecastDto(
					window({ utilizationPct: 50, targetPct: 60 }),
					NOW,
				),
			).toMatchObject({ outcome: "exhausts_before_reset", targetPct: 60 });
		});

		it.each([
			["projected", account({ windows: [window({ targetPct: 60 })] })],
			[
				"missing evidence",
				account({ windows: [window({ targetPct: 60, forecast: null })] }),
			],
			[
				"learning",
				account({
					windows: [
						window({
							targetPct: 60,
							forecast: {
								state: "learning",
								reason: "short-history",
								readyAtMs: NOW + 3600000,
							},
						}),
					],
				}),
			],
			[
				"reset elapsed",
				account({ windows: [window({ targetPct: 60, resetsAtMs: NOW })] }),
			],
			[
				"stale",
				account({
					measurementState: "stale",
					windows: [window({ targetPct: 60 })],
				}),
			],
			[
				"paused",
				account({
					paused: true,
					pauseReason: "manual",
					windows: [window({ targetPct: 60 })],
				}),
			],
		])("states the target on every forecast: %s", (_, a) => {
			const dto = toPublicAccountsDto(snapshot(a));
			expect(dto.accounts[0]?.windows[0]?.forecast.targetPct).toBe(60);
			assertPublicSchema("accounts", dto);
		});
	});
	describe("availability under an account-wide usage ceiling", () => {
		const availability = (over: Partial<PublicAccountSnapshot>) => {
			const dto = toPublicAccountsDto(snapshot(account(over)));
			assertPublicSchema("accounts", dto);
			return dto.accounts[0]?.availability;
		};
		const at = (ms: number) => new Date(ms).toISOString();

		it("blocks an otherwise available account until the hold lifts", () => {
			expect(
				availability({
					cause: "allowed",
					// A soft status's stored reset binds nothing.
					availableAtMs: NOW + 86400000,
					usageCeilingHold: { recoveryAtMs: NOW + 3600000 },
				}),
			).toEqual({
				state: "blocked",
				reason: "usage_ceiling",
				availableAt: at(NOW + 3600000),
			});
		});

		it("dates no lift for a hold on unknown usage", () => {
			expect(
				availability({ usageCeilingHold: { recoveryAtMs: null } }),
			).toEqual({
				state: "blocked",
				reason: "usage_ceiling",
				availableAt: null,
			});
		});

		it("keeps a pause ahead of the hold", () => {
			expect(
				availability({
					paused: true,
					pauseReason: "manual",
					usageCeilingHold: { recoveryAtMs: NOW + 3600000 },
				}),
			).toEqual({ state: "paused", reason: "manual", availableAt: null });
		});

		it("keeps the provider's state and lifts at the later of the two", () => {
			expect(
				availability({
					cause: "rate_limited",
					availableAtMs: NOW + 600000,
					usageCeilingHold: { recoveryAtMs: NOW + 3600000 },
				}),
			).toEqual({
				state: "rate_limited",
				reason: null,
				availableAt: at(NOW + 3600000),
			});
			expect(
				availability({
					cause: "usage_exhausted",
					availableAtMs: NOW + 7200000,
					usageCeilingHold: { recoveryAtMs: NOW + 3600000 },
				}),
			).toMatchObject({
				state: "usage_exhausted",
				availableAt: at(NOW + 7200000),
			});
		});

		it("dates no lift when the provider's block or the hold is undated", () => {
			expect(
				availability({
					cause: "usage_exhausted",
					availableAtMs: NOW + 7200000,
					usageCeilingHold: { recoveryAtMs: null },
				}),
			).toMatchObject({ state: "usage_exhausted", availableAt: null });
			expect(
				availability({
					cause: "usage_exhausted",
					availableAtMs: null,
					usageCeilingHold: { recoveryAtMs: NOW + 3600000 },
				}),
			).toMatchObject({ state: "usage_exhausted", availableAt: null });
		});
	});
	it("separates ready service from account capacity", () => {
		const dto = toPublicStatusDto(snapshot(), { version: "test", uptimeS: 42 });
		expect(dto).toEqual({
			schema: "clankermux.public.status.v1",
			generatedAt: new Date(NOW).toISOString(),
			serviceState: "ready",
			version: "test",
			uptimeS: 42,
			accounts: { configured: 1, paused: 0 },
		});
		assertPublicSchema("status", dto);
	});
	it("serializes independent availability and forecast timestamps and named coverage", () => {
		const source: RunwayAccountSource = {
			id: "example",
			name: "PRIVATE",
			provider: "anthropic",
			usageData: null,
			usageObservedAtMs: NOW,
			windowObservations: {
				fiveHour: null,
				sevenDay: { pct: 60, resetMs: NOW + 5 * 86400000 },
			},
		};
		const weekly = computeWeeklyWorkloads([source], NOW);
		const dto = toPublicWorkloadsDto(
			[
				{
					id: "class:anthropic",
					label: "Claude",
					parentId: null,
					computedAtMs: NOW + 30000,
					availableAccounts: 1,
					constrainedAccounts: 0,
					unknownAccounts: 0,
					nextRecoveryAtMs: null,
				},
			],
			weekly,
			NOW,
			NOW + 30000,
		);
		expect(dto.workloads[0]?.weekly.computedAt).not.toBe(
			dto.workloads[0]?.availability.computedAt,
		);
		expect(dto.workloads[0]?.weekly.coverage).toEqual({
			eligibleAccounts: 1,
			modeledAccounts: 1,
			idleAccounts: 0,
			learningAccounts: 0,
			unavailableAccounts: 0,
		});
		expect(JSON.stringify(dto)).not.toContain("PRIVATE");
		assertPublicSchema("workloads", dto);
		assertInstantsAreIso(dto);
		assertCountsAreStatedWholeNumbers(dto);
	});
});

describe("public request cost provenance", () => {
	it.each([
		[0, "reported", 0, "reported"],
		[0.02, "estimated", 0.02, "estimated"],
		[0.02, undefined, 0.02, "unknown"],
		[undefined, "reported", null, "unknown"],
		[0.02, "untrusted", 0.02, "unknown"],
	] as const)("maps cost %s with source %s", (costUsd, costSource, expectedCost, expectedSource) => {
		const dto = toPublicRequestDoneDto(
			{
				id: "cost-test",
				method: "POST",
				path: "/v1/messages",
				costUsd,
				costSource,
			} as RequestResponse,
			NOW,
		);
		expect(dto.costUsd).toBe(expectedCost);
		expect(dto.costSource).toBe(expectedSource);
	});
});

it("distinguishes payment problems, subscription expiry, manual pauses, and provider blocks", () => {
	expect(toPublicAvailabilityState("payment_required", false)).toBe(
		"payment_required",
	);
	expect(toPublicAvailabilityState("blocked", false)).toBe("blocked");
	for (const reason of ["subscription_expired", "manual"] as const) {
		expect(toPublicAvailabilityState("blocked", true)).toBe("paused");
		expect(toPublicAvailabilityReason("blocked", true, reason)).toBe(reason);
	}
});
