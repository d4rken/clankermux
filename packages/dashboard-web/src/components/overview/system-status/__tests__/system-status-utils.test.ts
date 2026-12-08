import { describe, expect, it } from "bun:test";
import type { PoolStatus, SystemStatusResponse } from "@clankermux/types";
import {
	integrityNotVerifiedText,
	statusSummary,
} from "../system-status-utils";

const RECOVERS_AT = "2026-07-26T15:40:00.000Z";
const DAY = 24 * 60 * 60 * 1000;

function makeStatus(
	status: SystemStatusResponse["status"],
	pool: Partial<PoolStatus>,
): SystemStatusResponse {
	return {
		status,
		uptime_s: 1234,
		memory: { rss_bytes: 0, rss_mb: 0 },
		pool: {
			configured: 1,
			routable: 0,
			paused: 0,
			rate_limited: 0,
			next_available_at: RECOVERS_AT,
			...pool,
		},
		runtime: {
			asyncWriterHealthy: true,
			integrityStatus: "ok",
			integrityOverdue: false,
			lastFullCheckAt: null,
			pricingGaps: [],
		},
		eventLoop: {
			lastLagMs: 0,
			maxRecentLagMs: 0,
		} as SystemStatusResponse["eventLoop"],
		providerOverload: [],
		strategy: "session",
		timestamp: new Date(RECOVERS_AT).toISOString(),
	};
}

/**
 * A degraded pool used to be described as "All accounts rate-limited"
 * unconditionally, which is simply wrong when the accounts are sitting out a
 * spent usage window instead — the two states call for different operator
 * reactions (wait for a reset vs. investigate a throttle).
 */
describe("statusSummary — degraded wording is quota-aware", () => {
	it("keeps the rate-limited wording when only locks are involved", () => {
		const { description } = statusSummary(
			makeStatus("degraded", { rate_limited: 2, usage_exhausted: 0 }),
		);
		expect(description).toContain("All accounts rate-limited");
	});

	it("keeps the rate-limited wording when the pool omits usage_exhausted", () => {
		const { description } = statusSummary(
			makeStatus("degraded", { rate_limited: 2 }),
		);
		expect(description).toContain("All accounts rate-limited");
	});

	it("says usage-exhausted when that is the only reason", () => {
		const { description } = statusSummary(
			makeStatus("degraded", { rate_limited: 0, usage_exhausted: 2 }),
		);
		expect(description).toContain("All accounts usage-exhausted");
		expect(description).not.toContain("rate-limited");
	});

	it("uses neutral wording when both reasons are present", () => {
		const { description } = statusSummary(
			makeStatus("degraded", { rate_limited: 1, usage_exhausted: 1 }),
		);
		expect(description).toContain("No accounts available");
	});

	it("still appends the recovery time, and drops it when unknown", () => {
		expect(
			statusSummary(makeStatus("degraded", { usage_exhausted: 1 })).description,
		).toContain("next recovers at");
		expect(
			statusSummary(
				makeStatus("degraded", { usage_exhausted: 1, next_available_at: null }),
			).description,
		).toContain("recovering");
	});

	it("leaves the healthy and unhealthy summaries untouched", () => {
		expect(statusSummary(makeStatus("ok", { routable: 1 })).label).toBe(
			"All Systems Operational",
		);
		expect(
			statusSummary(makeStatus("unhealthy", { configured: 0 })).description,
		).toBe("No accounts configured");
	});
});

describe("statusSummary — integrity", () => {
	const unhealthy = (runtime: Partial<SystemStatusResponse["runtime"]>) => {
		const status = makeStatus("unhealthy", { configured: 0 });
		return { ...status, runtime: { ...status.runtime, ...runtime } };
	};

	it("names how long the database has gone unverified when overdue", () => {
		const lastFullCheckAt = new Date(Date.now() - 3.5 * DAY).toISOString();
		expect(
			statusSummary(
				unhealthy({
					integrityStatus: "skipped",
					integrityOverdue: true,
					lastFullCheckAt,
				}),
			).description,
		).toBe("No accounts configured · DB integrity not verified for 3 days");
	});

	it("says never verified when no full check ever completed", () => {
		expect(
			statusSummary(
				unhealthy({ integrityOverdue: true, lastFullCheckAt: null }),
			).description,
		).toBe("No accounts configured · DB integrity never verified");
	});

	it("keeps the skipped wording while not overdue", () => {
		expect(
			statusSummary(unhealthy({ integrityStatus: "skipped" })).description,
		).toBe("No accounts configured · DB integrity check skipped");
	});
});

describe("integrityNotVerifiedText", () => {
	const now = Date.parse("2026-12-08T12:00:00Z");
	it("counts whole days", () => {
		expect(integrityNotVerifiedText("2026-12-07T11:00:00Z", now)).toBe(
			"DB integrity not verified for 1 day",
		);
		expect(integrityNotVerifiedText("2026-12-05T13:00:00Z", now)).toBe(
			"DB integrity not verified for 2 days",
		);
		expect(integrityNotVerifiedText(null, now)).toBe(
			"DB integrity never verified",
		);
	});
});
