import { describe, expect, it } from "bun:test";
import type { PricingGap, SystemStatusResponse } from "@clankermux/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { canonicalSections } from "../lib/analytics-sections";
import { queryKeys } from "../lib/query-keys";
import {
	OVERVIEW_ERROR_WINDOW_HOURS,
	OVERVIEW_SECTIONS,
	OverviewTab,
} from "./OverviewTab";

/**
 * Wiring test: a unit test of the banner component proves it renders, not that
 * the Overview actually mounts it. This renders the real OverviewTab against a
 * pre-seeded query cache and asserts the gap reaches the page.
 */

const gap: PricingGap = {
	key: "9".repeat(64),
	fingerprint: "9".repeat(16),
	modelId: "claude-not-yet-priced-9",
	provider: "anthropic",
	reason: "model_missing",
	occurrences: 854,
	firstSeenAt: 1_700_000_000_000,
	lastSeenAt: 1_700_000_060_000,
};

function systemStatus(gaps: PricingGap[]): SystemStatusResponse {
	return {
		status: "ok",
		uptime_s: 120,
		memory: { rss_bytes: 1024, rss_mb: 1 },
		pool: {
			configured: 1,
			routable: 1,
			paused: 0,
			rate_limited: 0,
			usage_exhausted: 0,
			next_available_at: null,
		},
		runtime: {
			asyncWriterHealthy: true,
			integrityStatus: "ok",
			integrityOverdue: false,
			lastFullCheckAt: null,
			pricingGaps: gaps,
		},
		eventLoop: { lastLagMs: 0, maxLagMs: 0, maxRecentLagMs: 0 },
		providerOverload: [],
		strategy: "session",
		timestamp: new Date(1_700_000_060_000).toISOString(),
	};
}

/**
 * Seeds all three page queries and renders the Overview.
 *
 * The page renders progressively — no whole-page gate — so the banner would be
 * reached even with an empty cache. All three are still seeded so this test
 * exercises the fully-resolved page: it asserts banner WIRING, and a tile stuck
 * in a pending state is not the state a banner assertion should be made in.
 * (See OverviewTab.progressive.test.tsx for the loading behaviour itself.)
 */
function renderOverview(gaps: PricingGap[]): string {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, refetchOnMount: false } },
	});
	client.setQueryData(queryKeys.systemStatus(), systemStatus(gaps));
	// The stats key embeds the error window, so it has to track the component's
	// constant — seeding a different window silently yields `undefined` stats and
	// leaves the stats-backed tiles in their pending state.
	client.setQueryData(queryKeys.stats(OVERVIEW_ERROR_WINDOW_HOURS), {
		totalRequests: 0,
		successRate: 0,
		activeAccounts: 0,
		avgResponseTime: 0,
		totalTokens: 0,
		activeSessions: { total: 0, claude: 0, codex: 0, other: 0, windowMs: 0 },
		recentErrors: [],
		topModels: [],
	});
	// The analytics key embeds the section list too — same reason as the error
	// window above: a mismatched key means `undefined` analytics and a tile that
	// never leaves its placeholder.
	client.setQueryData(
		queryKeys.analytics(
			"6h",
			{ accounts: [], models: [], status: "all" },
			"normal",
			false,
			canonicalSections(OVERVIEW_SECTIONS),
		),
		{
			totals: {
				requests: 0,
				successRate: 0,
				activeAccounts: 0,
				avgResponseTime: 0,
				totalTokens: 0,
				totalCostUsd: 0,
				cacheHitRate: 0,
			},
			timeSeries: [],
			modelDistribution: [],
			accountPerformance: [],
			apiKeyModelUsage: [],
			projectBreakdown: [],
			tokenBreakdown: {
				inputTokens: 0,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				outputTokens: 0,
			},
			costByModel: [],
			modelPerformance: [],
		},
	);
	client.setQueryData(queryKeys.accounts(), []);

	// MemoryRouter, not just the query provider: the Overview's health strip and
	// compact error list are <Link>s, which throw outside a router context.
	return renderToStaticMarkup(
		<MemoryRouter>
			<QueryClientProvider client={client}>
				<OverviewTab />
			</QueryClientProvider>
		</MemoryRouter>,
	);
}

describe("OverviewTab mounts the pricing-gap banner", () => {
	it("renders the gap reported by /api/system/status", () => {
		const html = renderOverview([gap]);

		expect(html).toContain("Requests recorded without pricing");
		expect(html).toContain("claude-not-yet-priced-9");
		expect(html).toContain("854");
	});

	it("renders no banner when the server reports no gaps", () => {
		const html = renderOverview([]);

		expect(html).not.toContain("Requests recorded without pricing");
	});
});
