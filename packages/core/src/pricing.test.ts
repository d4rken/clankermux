import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockFetch } from "@clankermux/test-support";
import {
	__pricingTestHooks,
	estimateCostUSD,
	getModelCacheRates,
	getPricingGapOverflowCount,
	getPricingGaps,
	type TokenBreakdown,
} from "./pricing";

// Make pricing deterministic: never hit the network, and point the disk cache
// at a fresh empty dir so a stale/remote models.dev cache can't leak in. This
// forces the bundled fallback table to be the sole source of truth.
const originalFetch = globalThis.fetch;
globalThis.fetch = mockFetch(async () => {
	throw new Error("pricing test network disabled");
});

// The catalogue snapshot is rooted at the XDG cache dir, so redirect that to a
// throwaway location. `bun test` shares one process across all test files, so
// this mutation must be restored in afterAll.
//
// It used to redirect TMPDIR instead, back when the snapshot lived under
// `tmpdir()` — which leaked the throwaway dir into every file that ran
// afterward and broke security/path-validator's "should include temp directory"
// assertion (its cached allowlist held the real /tmp while tmpdir() returned
// cmux-pricing-*). Overriding a variable only the pricing cache reads has no
// such blast radius.
const originalCacheHome = process.env.XDG_CACHE_HOME;
const pricingCacheHome = mkdtempSync(join(tmpdir(), "cmux-pricing-"));
process.env.XDG_CACHE_HOME = pricingCacheHome;

afterAll(() => {
	globalThis.fetch = originalFetch;
	if (originalCacheHome === undefined) {
		delete process.env.XDG_CACHE_HOME;
	} else {
		process.env.XDG_CACHE_HOME = originalCacheHome;
	}
	rmSync(pricingCacheHome, { recursive: true, force: true });
});

describe("estimateCostUSD", () => {
	it("returns null for an unknown model and records nothing without opt-in", async () => {
		__pricingTestHooks.reset();
		const tokenBreakdown: TokenBreakdown = {
			inputTokens: 1000,
			outputTokens: 1000,
		};

		const cost = await estimateCostUSD(
			"this-model-does-not-exist",
			tokenBreakdown,
		);

		// NULL, never 0: a request we could not price is not a free request, and
		// the two are indistinguishable once the failure is published as a number.
		expect(cost).toBeNull();
		// Reporting is opt-in: a bare call still de-duplicates the log warning
		// internally, but surfaces no gap.
		expect(getPricingGaps()).toEqual([]);
	});

	it("returns 0, not null, for a request with no metered tokens", async () => {
		// The one case where zero is a MEASUREMENT: nothing was charged because
		// nothing was consumed. An unknown model on an empty request is not a
		// pricing gap either, so nothing is looked up and nothing is recorded.
		// Counted as a DELTA rather than reset: resetting drops the loaded
		// catalogue, which is shared state the tests below still need.
		const gapsBefore = getPricingGaps().length;

		const cost = await estimateCostUSD("this-model-does-not-exist", {
			inputTokens: 0,
			outputTokens: 0,
		});

		expect(cost).toBe(0);
		expect(getPricingGaps()).toHaveLength(gapsBefore);
	});

	it("computes cost for a known bundled Anthropic model", async () => {
		// The DATED slug, which is the id the bundled table carries. The undated
		// `claude-haiku-4-5` is a different string and the resolver does not strip
		// a date to reach it, so with the network disabled and the disk cache
		// empty (see the top of this file) it prices nothing — which the old
		// `toBeGreaterThanOrEqual(0)` could not tell apart from a real answer,
		// because an unpriced model used to return 0.
		const tokenBreakdown: TokenBreakdown = {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
		};

		const cost = await estimateCostUSD(
			"claude-haiku-4-5-20251001",
			tokenBreakdown,
		);

		// 1M input * $1/M + 1M output * $5/M = $6.
		expect(cost).toBeCloseTo(6, 6);
	});

	it("prices nothing for a slug the bundled table does not carry", async () => {
		// The other half of the same fact: offline, an undated alias is simply not
		// in the table, and the honest answer is absence.
		const cost = await estimateCostUSD("claude-haiku-4-5", {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
		});

		expect(cost).toBeNull();
	});
});

describe("bundled Opus pricing (offline fallback)", () => {
	// Opus 4.7, 4.8 and 5 all price at $5/M input, $25/M output,
	// $0.50/M cache read, $6.25/M cache write — same tier as Opus 4.5/4.6.
	// (Opus 5's $10/$50 "fast mode" is a Claude-API-only research preview with
	// no representation in this proxy.)
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	it("prices claude-opus-5 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-5", ioTokens)).toBeCloseTo(30, 6);
	});

	it("prices claude-opus-5 cache tokens from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-5", cacheTokens)).toBeCloseTo(
			6.75,
			6,
		);
	});

	it("prices claude-opus-4-8 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-4-8", ioTokens)).toBeCloseTo(
			30,
			6,
		);
	});

	it("prices claude-opus-4-8 cache tokens from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-4-8", cacheTokens)).toBeCloseTo(
			6.75,
			6,
		);
	});

	it("backfills claude-opus-4-7 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-4-7", ioTokens)).toBeCloseTo(
			30,
			6,
		);
	});
});

describe("1-hour cache writes", () => {
	// Opus 5: $5/M input, so a 5-minute write is $6.25/M and a 1-hour write
	// $10/M.
	it("charges the 1-hour share of the writes at 2x input", async () => {
		expect(
			await estimateCostUSD("claude-opus-5", {
				cacheCreationInputTokens: 1_000_000,
				cacheCreation1hInputTokens: 400_000,
			}),
		).toBeCloseTo(0.6 * 6.25 + 0.4 * 10, 6);
	});

	it("charges writes that are all 1-hour at 2x input", async () => {
		expect(
			await estimateCostUSD("claude-opus-5", {
				cacheCreationInputTokens: 1_000_000,
				cacheCreation1hInputTokens: 1_000_000,
			}),
		).toBeCloseTo(10, 6);
	});

	it("never charges more 1-hour tokens than were written", async () => {
		expect(
			await estimateCostUSD("claude-opus-5", {
				cacheCreationInputTokens: 1_000_000,
				cacheCreation1hInputTokens: 3_000_000,
			}),
		).toBeCloseTo(10, 6);
	});

	it("keeps the 5-minute rate when no split was reported", async () => {
		expect(
			await estimateCostUSD("claude-opus-5", {
				cacheCreationInputTokens: 1_000_000,
			}),
		).toBeCloseTo(6.25, 6);
	});

	it("uses the model's own input rate, not a tier constant", async () => {
		// Opus 5.5: $4/M input, 1-hour write $8/M.
		expect(
			await estimateCostUSD("claude-opus-5-5", {
				cacheCreationInputTokens: 1_000_000,
				cacheCreation1hInputTokens: 1_000_000,
			}),
		).toBeCloseTo(8, 6);
	});
});

async function withRemoteCatalogue(
	remote: unknown,
	run: () => Promise<void>,
): Promise<void> {
	const offlineFetch = globalThis.fetch;
	// Point the snapshot dir somewhere disposable so the stub catalogue can't
	// leak into any later test through the on-disk cache. This is load-bearing,
	// not hygiene: the loader reads a fresh snapshot BEFORE trying the network,
	// so a shared dir would feed each case the previous case's catalogue and the
	// stub below would never be fetched at all.
	const remoteCacheHome = mkdtempSync(join(tmpdir(), "cmux-pricing-remote-"));
	process.env.XDG_CACHE_HOME = remoteCacheHome;
	globalThis.fetch = mockFetch(
		async () =>
			new Response(JSON.stringify(remote), {
				headers: { "content-type": "application/json" },
			}),
	);
	try {
		__pricingTestHooks.reset();
		await __pricingTestHooks.loadPricing();
		await run();
	} finally {
		globalThis.fetch = offlineFetch;
		process.env.XDG_CACHE_HOME = pricingCacheHome;
		rmSync(remoteCacheHome, { recursive: true, force: true });
		__pricingTestHooks.reset();
	}
}

describe("bundled cost fields backfill a partial remote entry", () => {
	// models.dev can list a freshly-released model before it carries cache
	// pricing. Merging "remote wins wholesale" would then leave the merged entry
	// without cache_read/cache_write, the rate lookup would throw, and the WHOLE
	// request cost would collapse to 0 (persisted as NULL) — the same outage the
	// bundled entry exists to prevent. Bundled must fill the per-field gaps while
	// every value the remote does define still wins.
	const allTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};
	const cacheOnlyTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	it("prices writes that are all 1-hour from an entry with no cache_write", async () => {
		// A 1-hour write is priced off input, so a missing 5-minute rate is not a
		// gap for it.
		await withRemoteCatalogue(
			{
				anthropic: {
					models: {
						"no-write-rate": {
							id: "no-write-rate",
							name: "No write rate",
							cost: { input: 4, output: 20 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"no-write-rate",
						{
							cacheCreationInputTokens: 1_000_000,
							cacheCreation1hInputTokens: 1_000_000,
						},
						{ provider: "anthropic" },
					),
				).toBeCloseTo(8, 6);
			},
		);
	});

	it("prices Codex from OpenAI even when an incomplete reseller comes first", async () => {
		await withRemoteCatalogue(
			{
				bothub: {
					models: {
						"gpt-5.6-luna": {
							id: "gpt-5.6-luna",
							name: "Luna",
							cost: { input: 0.06, output: 0.37 },
						},
					},
				},
				openai: {
					models: {
						"gpt-5.6-luna": {
							id: "gpt-5.6-luna",
							name: "Luna",
							cost: { input: 0.2, output: 1.2, cache_read: 0.02 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"gpt-5.6-luna",
						{
							inputTokens: 1_000_000,
							outputTokens: 1_000_000,
							cacheReadInputTokens: 1_000_000,
						},
						{ provider: "codex", reportGaps: true },
					),
				).toBeCloseTo(1.42, 6);
				expect(
					await estimateCostUSD(
						"gpt-5.6-luna",
						{ inputTokens: 1_000_000 },
						{ provider: "codex" },
					),
				).toBeCloseTo(0.2, 6);
				expect(getPricingGaps()).toEqual([]);
			},
		);
	});

	it("prices Grok from the xai catalogue, not a reseller listed first", async () => {
		await withRemoteCatalogue(
			{
				bothub: {
					models: {
						"grok-4.6": {
							id: "grok-4.6",
							name: "Grok 4.6",
							cost: { input: 0.5, output: 1.5, cache_read: 0.05 },
						},
					},
				},
				xai: {
					models: {
						"grok-4.6": {
							id: "grok-4.6",
							name: "Grok 4.6",
							cost: { input: 2, output: 6, cache_read: 0.5 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"grok-4.6",
						{
							inputTokens: 1_000_000,
							outputTokens: 1_000_000,
							cacheReadInputTokens: 1_000_000,
						},
						{ provider: "grok", reportGaps: true },
					),
				).toBeCloseTo(8.5, 6);
				expect(getPricingGaps()).toEqual([]);
			},
		);
	});

	it("does not price an unknown Codex model from a reseller", async () => {
		await withRemoteCatalogue(
			{
				bothub: {
					models: {
						"reseller-only": {
							id: "reseller-only",
							name: "Reseller",
							cost: { input: 1, output: 2 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"reseller-only",
						{ inputTokens: 1_000_000 },
						{ provider: "codex", reportGaps: true },
					),
				).toBeNull();
				expect(getPricingGaps()[0].reason).toBe("model_missing");
			},
		);
	});

	it("keeps a provider's incomplete price instead of borrowing another tier", async () => {
		await withRemoteCatalogue(
			{
				bothub: {
					models: {
						"shared-model": {
							id: "shared-model",
							name: "Shared",
							cost: { input: 1, output: 2, cache_read: 0.1 },
						},
					},
				},
				openai: {
					models: {
						"shared-model": {
							id: "shared-model",
							name: "Shared",
							cost: { input: 5, output: 20 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"shared-model",
						{ cacheReadInputTokens: 1_000_000 },
						{ provider: "codex", reportGaps: true },
					),
				).toBeNull();
				expect(getPricingGaps()[0].reason).toBe("cost_missing");
				expect(
					await estimateCostUSD(
						"shared-model",
						{ inputTokens: 1_000_000 },
						{ provider: "bothub" },
					),
				).toBeCloseTo(1, 6);
			},
		);
	});

	it("maps console accounts to Anthropic and confines dated fallback to that provider", async () => {
		await withRemoteCatalogue(
			{
				bothub: {
					models: {
						"custom-model-2026-01-01": {
							id: "custom-model-2026-01-01",
							name: "Dated",
							cost: { input: 99, output: 99 },
						},
					},
				},
				anthropic: {
					models: {
						"custom-model": {
							id: "custom-model",
							name: "Base",
							cost: { input: 3, output: 15 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"custom-model-2026-01-01",
						{ inputTokens: 1_000_000 },
						{ provider: "claude-console-api" },
					),
				).toBeCloseTo(3, 6);
			},
		);
	});

	it.each([
		"zai",
		"minimax",
		"openrouter",
	])("uses only %s catalogue entries for that account provider", async (provider) => {
		await withRemoteCatalogue(
			{
				reseller: {
					models: {
						"shared-scoped-model": {
							id: "shared-scoped-model",
							name: "Shared",
							cost: { input: 1, output: 2 },
						},
						"other-provider-only": {
							id: "other-provider-only",
							name: "Other",
							cost: { input: 1, output: 2 },
						},
					},
				},
				[provider]: {
					models: {
						"shared-scoped-model": {
							id: "shared-scoped-model",
							name: "Shared",
							cost: { input: 5, output: 20 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD(
						"shared-scoped-model",
						{ inputTokens: 1_000_000 },
						{ provider },
					),
				).toBeCloseTo(5, 6);
				expect(
					await estimateCostUSD(
						"other-provider-only",
						{ inputTokens: 1_000_000 },
						{ provider, reportGaps: true },
					),
				).toBeNull();
				expect(getPricingGaps()[0].reason).toBe("model_missing");
			},
		);
	});

	it("fills missing cache costs while the remote input cost still wins", async () => {
		await withRemoteCatalogue(
			{
				anthropic: {
					models: {
						"claude-opus-5": {
							id: "claude-opus-5",
							name: "Claude Opus 5",
							// Deliberately no cache_read/cache_write, and an input
							// cost that differs from the bundled $5 so we can tell
							// which side won.
							cost: { input: 7, output: 25 },
						},
					},
				},
			},
			async () => {
				// 7 (remote input) + 25 (remote output), plus the bundled cache rates
				// scaled to the remote tier (7/5 = 1.4x): 0.5*1.4 + 6.25*1.4.
				expect(await estimateCostUSD("claude-opus-5", allTokens)).toBeCloseTo(
					41.45,
					6,
				);
			},
		);
	});

	it("scales backfilled cache costs to the remote price tier", async () => {
		await withRemoteCatalogue(
			{
				anthropic: {
					models: {
						"claude-opus-5": {
							id: "claude-opus-5",
							name: "Claude Opus 5",
							// models.dev moved the model to the doubled tier
							// (bundled is 5 / 25 / 0.5 / 6.25) and still lists no
							// cache rates. Copying the bundled cache absolutes would
							// price cached tokens at the old tier forever.
							cost: { input: 10, output: 50 },
						},
					},
				},
			},
			async () => {
				// Merged cache rates are 0.5*2 = 1.0 and 6.25*2 = 12.5 per 1M.
				expect(
					await estimateCostUSD("claude-opus-5", cacheOnlyTokens),
				).toBeCloseTo(13.5, 6);
				// ...and the input/output rates the remote defined still win.
				expect(await estimateCostUSD("claude-opus-5", allTokens)).toBeCloseTo(
					73.5,
					6,
				);
			},
		);
	});

	it("copies bundled cache costs verbatim when the remote input is zero", async () => {
		await withRemoteCatalogue(
			{
				anthropic: {
					models: {
						"claude-opus-5": {
							id: "claude-opus-5",
							name: "Claude Opus 5",
							// A zero-rated input carries no tier information; scaling
							// by it would wipe out the cache rates entirely, so the
							// bundled absolutes are copied instead.
							cost: { input: 0, output: 25 },
						},
					},
				},
			},
			async () => {
				expect(
					await estimateCostUSD("claude-opus-5", cacheOnlyTokens),
				).toBeCloseTo(6.75, 6);
			},
		);
	});

	it("still adds models the remote catalogue omits entirely", async () => {
		await withRemoteCatalogue(
			{
				anthropic: {
					models: {
						"claude-opus-5": {
							id: "claude-opus-5",
							name: "Claude Opus 5",
							cost: { input: 7, output: 25 },
						},
					},
				},
			},
			async () => {
				// claude-opus-4-8 is bundled-only in this catalogue: 5 + 25 + 0.5 + 6.25
				expect(await estimateCostUSD("claude-opus-4-8", allTokens)).toBeCloseTo(
					36.75,
					6,
				);
			},
		);
	});

	it("does not overwrite a remote cost of zero", async () => {
		await withRemoteCatalogue(
			{
				anthropic: {
					models: {
						"claude-opus-5": {
							id: "claude-opus-5",
							name: "Claude Opus 5",
							// A free/zero-rated field is a defined remote value and
							// must survive the backfill.
							cost: { input: 5, output: 25, cache_read: 0, cache_write: 0 },
						},
					},
				},
			},
			async () => {
				expect(await estimateCostUSD("claude-opus-5", allTokens)).toBeCloseTo(
					30,
					6,
				);
			},
		);
	});
});

describe("bundled tiers backfill a remote entry that omits them", () => {
	// A 150K-token prompt: 0.075 on Haiku 5.5's long-prompt card, 0.015 on its
	// base card.
	const longPrompt: TokenBreakdown = { inputTokens: 150_000 };
	const haiku = (cost: Record<string, unknown>) => ({
		anthropic: {
			models: {
				"claude-haiku-5-5": {
					id: "claude-haiku-5-5",
					name: "Claude Haiku 5.5",
					cost,
				},
			},
		},
	});
	const price = () =>
		estimateCostUSD("claude-haiku-5-5", longPrompt, {
			provider: "anthropic",
		});

	it("inherits them when the remote base input matches the bundled one", async () => {
		await withRemoteCatalogue(
			haiku({ input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 }),
			async () => expect(await price()).toBeCloseTo(0.075, 9),
		);
	});

	it("inherits them when the remote omits input and the bundled one fills it", async () => {
		await withRemoteCatalogue(haiku({ output: 0.5 }), async () =>
			expect(await price()).toBeCloseTo(0.075, 9),
		);
	});

	it("keeps a repriced remote entry on its own base card", async () => {
		await withRemoteCatalogue(
			haiku({ input: 0.2, output: 0.5, cache_read: 0.02, cache_write: 0.25 }),
			async () => expect(await price()).toBeCloseTo(0.03, 9),
		);
	});

	it("keeps a remote zero input rate free", async () => {
		await withRemoteCatalogue(haiku({ input: 0, output: 0.5 }), async () =>
			expect(await price()).toBe(0),
		);
	});

	it("keeps a remote entry's explicit empty tier list", async () => {
		await withRemoteCatalogue(
			haiku({ input: 0.1, output: 0.5, tiers: [] }),
			async () => expect(await price()).toBeCloseTo(0.015, 9),
		);
	});
});

describe("bundled Sonnet 5 and 5.5 pricing (offline fallback)", () => {
	// Both price at $2/M input, $10/M output, $2.50/M cache write. Cache reads
	// are $0.20/M on Sonnet 5 and $0.10/M (0.05x) on Sonnet 5.5.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	for (const [model, cacheCost] of [
		["claude-sonnet-5", 2.7],
		["claude-sonnet-5-5", 2.6],
	] as const) {
		it(`prices ${model} input/output from bundled data`, async () => {
			expect(await estimateCostUSD(model, ioTokens)).toBeCloseTo(12, 6);
		});

		it(`prices ${model} cache tokens from bundled data`, async () => {
			expect(await estimateCostUSD(model, cacheTokens)).toBeCloseTo(
				cacheCost,
				6,
			);
		});
	}
});

describe("bundled Haiku 5.5 pricing (offline fallback)", () => {
	// Two rate cards chosen by prompt size (input + cache read + cache write):
	//   <= 100K: $0.10 in, $0.50 out, $0.01 read, $0.125 write
	//   >  100K: $0.50 in, $2.50 out, $0.05 read, $0.625 write
	it("prices a prompt of exactly 100K tokens on the base card", async () => {
		expect(
			await estimateCostUSD("claude-haiku-5-5", {
				inputTokens: 40_000,
				cacheReadInputTokens: 60_000,
				outputTokens: 1_000,
			}),
		).toBeCloseTo(0.0051, 9);
	});

	it("prices a prompt one token over 100K on the long-prompt card", async () => {
		expect(
			await estimateCostUSD("claude-haiku-5-5", {
				inputTokens: 40_001,
				cacheReadInputTokens: 60_000,
				outputTokens: 1_000,
			}),
		).toBeCloseTo(0.0255005, 9);
	});

	it("counts cache writes toward the prompt size and prices them on the card", async () => {
		expect(
			await estimateCostUSD("claude-haiku-5-5", {
				inputTokens: 1_000,
				cacheCreationInputTokens: 150_000,
			}),
		).toBeCloseTo(0.0005 + 0.09375, 9);
	});

	it("prices 1-hour writes at 2x the selected card's input rate", async () => {
		expect(
			await estimateCostUSD("claude-haiku-5-5", {
				cacheCreationInputTokens: 200_000,
				cacheCreation1hInputTokens: 200_000,
			}),
		).toBeCloseTo(0.2, 9);
	});
});

describe("context-tier rate cards from the catalogue", () => {
	const tiered = {
		openai: {
			models: {
				"tiered-model": {
					id: "tiered-model",
					name: "Tiered",
					cost: {
						input: 1,
						output: 2,
						cache_read: 0.1,
						cache_write: 1.25,
						tiers: [
							{
								input: 3,
								output: 6,
								tier: { type: "context", size: 128_000 },
							},
							{
								input: 2,
								output: 4,
								cache_read: 0.2,
								tier: { type: "context", size: 32_000 },
							},
							{ input: 99, output: 99, tier: { type: "batch", size: 0 } },
						],
					},
				},
			},
		},
	};
	const price = (tokens: TokenBreakdown) =>
		estimateCostUSD("tiered-model", tokens, { provider: "openai" });

	it("uses the base card up to the smallest threshold", async () => {
		await withRemoteCatalogue(tiered, async () => {
			expect(
				await price({ inputTokens: 32_000, outputTokens: 1_000_000 }),
			).toBeCloseTo(0.032 + 2, 9);
		});
	});

	it("uses the largest threshold the prompt exceeds", async () => {
		await withRemoteCatalogue(tiered, async () => {
			expect(
				await price({ inputTokens: 64_000, outputTokens: 1_000_000 }),
			).toBeCloseTo(0.128 + 4, 9);
			expect(
				await price({ inputTokens: 200_000, outputTokens: 1_000_000 }),
			).toBeCloseTo(0.6 + 6, 9);
		});
	});

	it("falls back to the base rate for a kind the selected card omits", async () => {
		await withRemoteCatalogue(tiered, async () => {
			// The 128K card has no cache_read or cache_write.
			expect(
				await price({
					inputTokens: 100_000,
					cacheReadInputTokens: 100_000,
					cacheCreationInputTokens: 100_000,
				}),
			).toBeCloseTo(0.3 + 0.01 + 0.125, 9);
		});
	});
});

describe("bundled Mythos-class pricing (offline fallback)", () => {
	// Fable 5 and Mythos 5 both price at $10/M input, $50/M output,
	// $1.00/M cache read, $12.50/M cache write.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	it("prices claude-fable-5 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-fable-5", ioTokens)).toBeCloseTo(
			60,
			6,
		);
	});

	it("prices claude-fable-5 cache tokens from bundled data", async () => {
		expect(await estimateCostUSD("claude-fable-5", cacheTokens)).toBeCloseTo(
			13.5,
			6,
		);
	});

	it("prices claude-mythos-5 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-mythos-5", ioTokens)).toBeCloseTo(
			60,
			6,
		);
	});
});

describe("bundled Opus 5.5 pricing (offline fallback)", () => {
	// $4/M input, $20/M output, $5/M cache write, and cache reads at $0.20/M —
	// 0.05x.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	it("prices claude-opus-5-5 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-5-5", ioTokens)).toBeCloseTo(
			24,
			6,
		);
	});

	it("prices claude-opus-5-5 cache tokens from bundled data", async () => {
		expect(await estimateCostUSD("claude-opus-5-5", cacheTokens)).toBeCloseTo(
			5.2,
			6,
		);
	});
});

describe("bundled Opus 5.6 and Sonnet 5.6 pricing (offline fallback)", () => {
	// Pricing docs, 2026-12-26: Opus 5.6 $4/M input, $20/M output, $5/M
	// 5-minute write, $0.20/M read; Sonnet 5.6 $2/$10/$2.50/$0.10. Both read at
	// 0.05x and carry no context tiers.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};
	// 400K 5-minute + 600K 1-hour writes, 1M reads, 10K output: a 1.01M-token
	// prompt, far past any 200K boundary.
	const mixedLong: TokenBreakdown = {
		inputTokens: 10_000,
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
		cacheCreation1hInputTokens: 600_000,
		outputTokens: 10_000,
	};

	for (const [model, io, cache, mixed] of [
		[
			"claude-opus-5-6",
			24,
			5.2,
			0.01 * 4 + 0.2 + 0.4 * 5 + 0.6 * 8 + 0.01 * 20,
		],
		[
			"claude-sonnet-5-6",
			12,
			2.6,
			0.01 * 2 + 0.1 + 0.4 * 2.5 + 0.6 * 4 + 0.01 * 10,
		],
	] as const) {
		it(`prices ${model} input/output from bundled data`, async () => {
			expect(await estimateCostUSD(model, ioTokens)).toBeCloseTo(io, 6);
		});

		it(`prices ${model} cache tokens from bundled data`, async () => {
			expect(await estimateCostUSD(model, cacheTokens)).toBeCloseTo(cache, 6);
		});

		it(`prices ${model} 1-hour writes at 2x input with no long-prompt tier`, async () => {
			expect(await estimateCostUSD(model, mixedLong)).toBeCloseTo(mixed, 6);
		});
	}
});

describe("bundled Fable/Mythos 5.1 pricing (offline fallback)", () => {
	// The 5.1 generation keeps $10/M input, $50/M output, $12.50/M cache write
	// but drops cache reads to $0.25/M — 0.025x.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	it("prices claude-fable-5-1 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-fable-5-1", ioTokens)).toBeCloseTo(
			60,
			6,
		);
	});

	it("prices claude-fable-5-1 cache tokens from bundled data", async () => {
		expect(await estimateCostUSD("claude-fable-5-1", cacheTokens)).toBeCloseTo(
			12.75,
			6,
		);
	});

	it("prices claude-mythos-5-1 input/output from bundled data", async () => {
		expect(await estimateCostUSD("claude-mythos-5-1", ioTokens)).toBeCloseTo(
			60,
			6,
		);
	});

	it("prices claude-mythos-5-1 cache tokens from bundled data", async () => {
		expect(await estimateCostUSD("claude-mythos-5-1", cacheTokens)).toBeCloseTo(
			12.75,
			6,
		);
	});
});

describe("bundled Fable/Mythos 5.2 pricing (offline fallback)", () => {
	// $8/M input, $40/M output, $10/M cache write, $0.20/M cache read.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};
	const cacheTokens: TokenBreakdown = {
		cacheReadInputTokens: 1_000_000,
		cacheCreationInputTokens: 1_000_000,
	};

	for (const model of ["claude-fable-5-2", "claude-mythos-5-2"]) {
		it(`prices ${model} input/output from bundled data`, async () => {
			expect(await estimateCostUSD(model, ioTokens)).toBeCloseTo(48, 6);
		});

		it(`prices ${model} cache tokens from bundled data`, async () => {
			expect(await estimateCostUSD(model, cacheTokens)).toBeCloseTo(10.2, 6);
		});
	}
});

describe("bundled MiMo pricing (offline fallback)", () => {
	// MiMo Token Plan is metered in plan credits, so the bundled figures are the
	// pay-as-you-go rate card: $0.435/M input, $0.87/M output and $0.0036/M cache
	// read across the Pro tier, and cache writes free.
	const ioTokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
	};

	it("prices mimo-v2.6-pro input/output from bundled data", async () => {
		expect(
			await estimateCostUSD("mimo-v2.6-pro", ioTokens, { provider: "mimo" }),
		).toBeCloseTo(1.305, 6);
	});

	it("charges cache reads at the cache_read rate, not the input rate", async () => {
		// 1M cache-read tokens is $0.0036, not the $0.435 the same tokens would
		// cost billed as input — a two-order-of-magnitude difference, so bucketing
		// them wrongly could never pass as rounding.
		expect(
			await estimateCostUSD(
				"mimo-v2.6-pro",
				{
					cacheReadInputTokens: 1_000_000,
					cacheCreationInputTokens: 1_000_000,
				},
				{ provider: "mimo" },
			),
		).toBeCloseTo(0.0036, 9);
	});

	it("prices mimo-v2.6-flash input/output from bundled data", async () => {
		expect(
			await estimateCostUSD("mimo-v2.6-flash", ioTokens, { provider: "mimo" }),
		).toBeCloseTo(0.42, 6);
	});

	it("prices the v2.5 family at the shared Pro rate", async () => {
		for (const id of ["mimo-v2.5-pro", "mimo-v2.5"]) {
			expect(
				await estimateCostUSD(id, ioTokens, { provider: "mimo" }),
			).toBeCloseTo(1.305, 6);
		}
	});

	it("leaves ids a Token Plan subscription cannot reach unpriced", async () => {
		// The live Token Plan catalogue serves neither: UltraSpeed is API-billing
		// only and v2-pro is gone. An entry for either would put a number on
		// traffic this integration can never send.
		for (const id of ["mimo-v2.6-pro-ultraspeed", "mimo-v2-pro"]) {
			expect(
				await estimateCostUSD(id, ioTokens, { provider: "mimo" }),
			).toBeNull();
		}
	});

	it("scopes a MiMo account's lookup to the mimo catalogue entries", async () => {
		// The table key is the provider name itself, which is what makes
		// selectModelEntry's provider scoping engage: another provider's bundled id
		// is not priced for a MiMo account.
		expect(
			await estimateCostUSD("glm-4.6", ioTokens, { provider: "mimo" }),
		).toBeNull();
	});
});

describe("bundled xAI subscription pricing (offline fallback)", () => {
	const tokens: TokenBreakdown = {
		inputTokens: 1_000_000,
		outputTokens: 1_000_000,
		cacheReadInputTokens: 1_000_000,
	};
	const subscription = { provider: "grok-subscription", reportGaps: true };

	beforeEach(() => {
		__pricingTestHooks.reset();
	});

	afterEach(() => {
		__pricingTestHooks.reset();
	});

	it("prices grok-4.7 at $2 input, $6 output, $0.50 cached input", async () => {
		expect(await estimateCostUSD("grok-4.7", tokens, subscription)).toBeCloseTo(
			8.5,
			6,
		);
		expect(getPricingGaps()).toEqual([]);
	});

	it.each([
		"grok-4.6",
		"grok-4.7",
	])("prices the served build name exactly as %s", async (model) => {
		const served = await estimateCostUSD(
			`${model}-build`,
			tokens,
			subscription,
		);
		expect(served).toBeCloseTo(8.5, 6);
		expect(served).toBe(await estimateCostUSD(model, tokens, subscription));
		expect(getPricingGaps()).toEqual([]);
	});

	it("leaves grok-4.7-build-fast unpriced, so the gap guard reports it", async () => {
		expect(
			await estimateCostUSD("grok-4.7-build-fast", tokens, subscription),
		).toBeNull();
		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatchObject({
			modelId: "grok-4.7-build-fast",
			provider: "grok-subscription",
			reason: "model_missing",
		});
	});
});

describe("getModelCacheRates", () => {
	it("returns Opus 5 rates from bundled data", () => {
		expect(getModelCacheRates("claude-opus-5")).toEqual({
			inputPer1M: 5,
			cacheReadPer1M: 0.5,
			cacheWritePer1M: 6.25,
		});
	});

	it("returns Opus 4.8 rates from bundled data", () => {
		expect(getModelCacheRates("claude-opus-4-8")).toEqual({
			inputPer1M: 5,
			cacheReadPer1M: 0.5,
			cacheWritePer1M: 6.25,
		});
	});

	it("returns Sonnet 4.5 rates from bundled data", () => {
		// Resolution is exact-match (mirroring estimateCostUSD), so use the real
		// bundled id, which is dated: "claude-sonnet-4-5-20250929".
		expect(getModelCacheRates("claude-sonnet-4-5-20250929")).toEqual({
			inputPer1M: 3,
			cacheReadPer1M: 0.3,
			cacheWritePer1M: 3.75,
		});
	});

	it("returns Sonnet 5 rates from bundled data", () => {
		expect(getModelCacheRates("claude-sonnet-5")).toEqual({
			inputPer1M: 2,
			cacheReadPer1M: 0.2,
			cacheWritePer1M: 2.5,
		});
	});

	it("returns Opus 5.6 and Sonnet 5.6 rates from bundled data", () => {
		expect(getModelCacheRates("claude-opus-5-6")).toEqual({
			inputPer1M: 4,
			cacheReadPer1M: 0.2,
			cacheWritePer1M: 5,
		});
		expect(getModelCacheRates("claude-sonnet-5-6")).toEqual({
			inputPer1M: 2,
			cacheReadPer1M: 0.1,
			cacheWritePer1M: 2.5,
		});
	});

	it("falls back to Sonnet-4 rates for an unknown model", () => {
		expect(getModelCacheRates("this-model-does-not-exist")).toEqual({
			inputPer1M: 3,
			cacheReadPer1M: 0.3,
			cacheWritePer1M: 3.75,
		});
	});

	it("returns 0 for cache rates a known model lacks", () => {
		// MiniMax-M2 is in the bundled table with input/output but no cache pricing.
		// It IS known, so we return its real input rate and 0 for the missing
		// cache rates — NOT the unknown-model Sonnet-4 fallback.
		expect(getModelCacheRates("MiniMax-M2")).toEqual({
			inputPer1M: 0.3,
			cacheReadPer1M: 0,
			cacheWritePer1M: 0,
		});
	});
});

/**
 * The pricing-miss registry holds UNTRUSTED input: a request's `model` is
 * client-controlled, unvalidated and unbounded in length, and it is served back
 * out over the unauthenticated `/api/*` surface. Bounding and sanitizing it is a
 * correctness requirement, not polish — the Set it replaces had exactly this
 * unbounded-growth bug.
 */
describe("pricing-miss registry", () => {
	const io: TokenBreakdown = { inputTokens: 1000, outputTokens: 1000 };
	const report = { reportGaps: true };

	/**
	 * Install a capturing logger and hand back the array of "no price" warnings
	 * only — the catalogue also warns about the network fetch this suite
	 * deliberately disables, which is not what these cases are about.
	 */
	function captureMissWarnings(): string[] {
		const warnings: string[] = [];
		__pricingTestHooks.setLogger({
			warn: (message: string) => {
				if (message.startsWith("Price for model ")) warnings.push(message);
			},
			debug: () => {},
		});
		return warnings;
	}

	beforeEach(() => {
		__pricingTestHooks.reset();
	});

	afterEach(() => {
		__pricingTestHooks.reset();
		__pricingTestHooks.setLogger(null);
	});

	it("records a gap only when the caller opts in", async () => {
		await estimateCostUSD("silent-unknown-model", io, {
			provider: "anthropic",
		});
		expect(getPricingGaps()).toEqual([]);

		await estimateCostUSD("reported-unknown-model", io, {
			provider: "anthropic",
			...report,
		});
		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(1);
		expect(gaps[0].modelId).toBe("reported-unknown-model");
		expect(gaps[0].provider).toBe("anthropic");
		expect(gaps[0].occurrences).toBe(1);
	});

	it("suppresses ollama, ollama-cloud and devin but not openai-compatible", async () => {
		await estimateCostUSD("llama-local", io, {
			provider: "ollama",
			...report,
		});
		await estimateCostUSD("llama-hosted", io, {
			provider: "ollama-cloud",
			...report,
		});
		// Devin meters credits per prompt, not tokens, and no catalogue carries a
		// per-token rate for swe-2-*. Suppressing the GAP does not invent a price:
		// the request is still unpriced, which is null and not a measured zero.
		expect(
			await estimateCostUSD("swe-2-high", io, {
				provider: "devin",
				...report,
			}),
		).toBeNull();
		expect(getPricingGaps()).toEqual([]);

		// openai-compatible fronts paid endpoints too, so a gap there is real
		// information and must NOT be suppressed.
		await estimateCostUSD("some-paid-model", io, {
			provider: "openai-compatible",
			...report,
		});
		expect(getPricingGaps().map((gap) => gap.modelId)).toEqual([
			"some-paid-model",
		]);
	});

	it("keys by (provider, model) so one model can gap through two providers", async () => {
		await estimateCostUSD("shared-unknown-model", io, {
			provider: "openrouter",
			...report,
		});
		await estimateCostUSD("shared-unknown-model", io, {
			provider: "kilo",
			...report,
		});

		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(2);
		expect(gaps.map((gap) => gap.provider).sort()).toEqual([
			"kilo",
			"openrouter",
		]);
		// Two independent entries, each counted once — not one ambiguous entry.
		expect(gaps.every((gap) => gap.occurrences === 1)).toBe(true);
	});

	it("aggregates repeated misses into one entry", async () => {
		for (let i = 0; i < 3; i++) {
			await estimateCostUSD("repeat-unknown-model", io, {
				provider: "anthropic",
				...report,
			});
		}
		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(1);
		expect(gaps[0].occurrences).toBe(3);
		expect(gaps[0].lastSeenAt).toBeGreaterThanOrEqual(gaps[0].firstSeenAt);
	});

	it("distinguishes model_missing from cost_missing", async () => {
		await estimateCostUSD("absent-from-catalogue", io, {
			provider: "anthropic",
			...report,
		});
		// MiniMax-M2 IS in the catalogue but carries no cache pricing, so a
		// cache-read request fails on a PRESENT-but-incomplete entry.
		await estimateCostUSD(
			"MiniMax-M2",
			{ cacheReadInputTokens: 1000 },
			{ provider: "minimax", ...report },
		);

		const byModel = new Map(
			getPricingGaps().map((gap) => [gap.modelId, gap.reason]),
		);
		expect(byModel.get("absent-from-catalogue")).toBe("model_missing");
		expect(byModel.get("MiniMax-M2")).toBe("cost_missing");
	});

	it("prices a MiMo cache read rather than recording it as a gap", async () => {
		// mimo-v2.6-flash carries all four rates, so a cache-reading request is
		// priced in full: $0.14/M input plus $0.0028/M cache read. Billing those
		// cache tokens as input would give 0.28, and a missing rate would void the
		// whole request into a null plus a cost_missing gap.
		const cost = await estimateCostUSD(
			"mimo-v2.6-flash",
			{ inputTokens: 1_000_000, cacheReadInputTokens: 1_000_000 },
			{ provider: "mimo", ...report },
		);

		expect(cost).toBeCloseTo(0.1428, 9);
		expect(getPricingGaps()).toEqual([]);
	});

	it("sanitizes control characters and truncates oversized model ids", async () => {
		const noisy = "evil\u0000model\u001B[31m\u007Fname";
		const oversized = "x".repeat(__pricingTestHooks.maxModelIdLength + 500);

		await estimateCostUSD(noisy, io, { provider: "anthropic", ...report });
		await estimateCostUSD(oversized, io, {
			provider: "prov\u0000ider",
			...report,
		});

		const gaps = getPricingGaps();
		const sanitized = gaps.find((gap) => gap.modelId.startsWith("evil"));
		// The label is the cleaned text and NOTHING else — what keeps it
		// distinguishable from another id that cleans to the same text is the
		// separately-carried fingerprint, not a suffix inside this string.
		expect(sanitized?.modelId).toBe("evilmodel[31mname");
		expect(sanitized?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting they were stripped
		expect(/[\u0000-\u001F\u007F]/.test(sanitized?.modelId ?? "")).toBe(false);

		const truncated = gaps.find((gap) => gap.modelId.startsWith("x"));
		expect(truncated?.modelId.length).toBe(__pricingTestHooks.maxModelIdLength);
		expect(truncated?.provider).toBe("provider");
	});

	it("strips C1 controls and formatting overrides, not just C0", async () => {
		// U+009B is a single-character CSI and U+0085 a line break: a C0-only
		// strip leaves both intact, so an id like this still injects terminal
		// escapes into the console and forges lines in the log. U+202E flips the
		// visual order of everything after it in the dashboard row.
		const c1Noisy = "evil\u0085model\u009B[31mname\u202Edaeh";

		await estimateCostUSD(c1Noisy, io, {
			provider: "anthropic",
			...report,
		});

		const gap = getPricingGaps()[0];
		expect(gap.modelId).toBe("evilmodel[31mnamedaeh");
		expect(gap.provider).toBe("anthropic");
		expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(gap.modelId)).toBe(false);
		expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(gap.provider)).toBe(false);
	});

	it("logs only the typed reason, never the raw lookup error", async () => {
		const warnings = captureMissWarnings();
		// The lookup error message embeds the model id verbatim, so logging it
		// would put the untruncated, uncleaned client string on the console —
		// straight past both the length cap and the control-character strip.
		const hostile = `${"x".repeat(5_000)}\u009B[2J\u0085forged log line`;

		await estimateCostUSD(hostile, io, { provider: "anthropic", ...report });

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("(reason: model_missing)");
		expect(warnings[0]).not.toContain("not found in pricing catalogue");
		expect(warnings[0]).not.toContain("forged log line");
		expect(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(warnings[0])).toBe(false);
		// One bounded model label + one bounded provider label + fixed wording.
		expect(warnings[0].length).toBeLessThanOrEqual(
			__pricingTestHooks.maxModelIdLength + 200,
		);
	});

	it("keeps model ids distinct when their truncated labels collide", async () => {
		// Truncation is a DISPLAY concern. Keying on the clipped label would fold
		// every id sharing a 256-character prefix into one entry and sum their
		// occurrence counts, so two different models would read as one busy one.
		const prefix = "z".repeat(__pricingTestHooks.maxModelIdLength);
		await estimateCostUSD(`${prefix}-alpha`, io, {
			provider: "anthropic",
			...report,
		});
		await estimateCostUSD(`${prefix}-beta`, io, {
			provider: "anthropic",
			...report,
		});

		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(2);
		// The entries are not merged, so neither count is inflated…
		expect(gaps.map((gap) => gap.occurrences)).toEqual([1, 1]);
		// …they carry distinct identities, so a UI keying rows on `key` never sees
		// a duplicate…
		expect(new Set(gaps.map((gap) => gap.key)).size).toBe(2);
		// …each identity is the full sha256 digest, well past the 128 bits a
		// client that picks the `model` field would have to birthday through…
		for (const gap of gaps) {
			expect(gap.key).toMatch(/^[0-9a-f]{64}$/);
		}
		// …and the two rows do not READ the same either, because each carries its
		// own fingerprint — a prefix of that digest, in its own field. It is NOT
		// spliced into the label: `modelId` is client-controlled, so a suffix there
		// could simply be typed by a client and would forge a fingerprint.
		expect(new Set(gaps.map((gap) => gap.fingerprint)).size).toBe(2);
		for (const gap of gaps) {
			expect(gap.fingerprint).toBe(
				gap.key.slice(0, __pricingTestHooks.fingerprintLength),
			);
			expect(gap.fingerprint).toMatch(/^[0-9a-f]{16}$/);
			// The label is the plain truncated text: undoctored, and still bounded by
			// the full 256-character budget (no room is rented out to a suffix).
			expect(gap.modelId).toBe(prefix);
			expect(gap.modelId.length).toBe(__pricingTestHooks.maxModelIdLength);
		}

		// The warn cache is keyed the same way, so both models are warned about.
		expect(__pricingTestHooks.warnCount()).toBe(2);
	});

	it("cannot have its fingerprint forged from the model id", async () => {
		// The attack the separate field exists to close: observe a row's rendered
		// identity, then send it back as your own model id. While the fingerprint
		// lived INSIDE the label, that produced a second row whose label read
		// exactly like the first one's.
		await estimateCostUSD("genuine-unpriced-model", io, {
			provider: "anthropic",
			...report,
		});
		const genuine = getPricingGaps()[0];

		await estimateCostUSD(
			`genuine-unpriced-model #${genuine.fingerprint}`,
			io,
			{
				provider: "anthropic",
				...report,
			},
		);

		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(2);
		const forger = gaps.find((gap) => gap.key !== genuine.key);
		// The mimicry stays where the client put it — in the label — and the
		// fingerprint is computed from the digest, so it does not follow.
		expect(forger?.modelId).toBe(
			`genuine-unpriced-model #${genuine.fingerprint}`,
		);
		expect(forger?.fingerprint).not.toBe(genuine.fingerprint);
		expect(forger?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
		// And the genuine row is untouched by the impersonation attempt.
		expect(genuine.modelId).toBe("genuine-unpriced-model");
		expect(gaps.find((gap) => gap.key === genuine.key)?.occurrences).toBe(1);
	});

	it("keeps unpaired surrogates distinct in the miss identity", async () => {
		// A JS string can hold a lone surrogate, and a request's `model` is raw
		// client input, so it can too. UTF-8 has no encoding for one: hashing the
		// string directly replaces BOTH of these with U+FFFD, which digests
		// "model-\uD800" and "model-\uD801" to the same key — one entry claiming
		// two occurrences, and a single warning, for two different models.
		const warnings = captureMissWarnings();

		await estimateCostUSD("model-\uD800", io, {
			provider: "anthropic",
			...report,
		});
		await estimateCostUSD("model-\uD801", io, {
			provider: "anthropic",
			...report,
		});

		const gaps = getPricingGaps();
		expect(gaps).toHaveLength(2);
		expect(gaps.map((gap) => gap.occurrences)).toEqual([1, 1]);
		expect(warnings).toHaveLength(2);
	});

	it("evicts least-recently-seen entries over the cap and counts the overflow", async () => {
		const cap = __pricingTestHooks.maxMissEntries;
		// A gap that keeps recurring — the live one we must not lose.
		await estimateCostUSD("live-gap-model", io, {
			provider: "anthropic",
			...report,
		});

		// Flood with distinct client-minted ids, refreshing the live gap as real
		// traffic would.
		for (let i = 0; i < cap * 2; i++) {
			await estimateCostUSD(`junk-model-${i}`, io, {
				provider: "anthropic",
				...report,
			});
			await estimateCostUSD("live-gap-model", io, {
				provider: "anthropic",
				...report,
			});
		}

		expect(__pricingTestHooks.missCount()).toBeLessThanOrEqual(cap);
		expect(getPricingGaps().length).toBeLessThanOrEqual(cap);
		expect(getPricingGapOverflowCount()).toBeGreaterThan(0);
		// Recency eviction keeps the entry that is still being hit.
		expect(
			getPricingGaps().some((gap) => gap.modelId === "live-gap-model"),
		).toBe(true);
	});

	it("keeps suppressed and opted-out misses out of the registry entirely", async () => {
		// A miss the operator can do nothing about (Ollama is free by definition)
		// or that nobody asked to be reported must not occupy a single slot: the
		// registry's capacity is what keeps a REAL gap alive.
		await estimateCostUSD("llama-local", io, { provider: "ollama", ...report });
		await estimateCostUSD("unattributed-model", io);

		expect(__pricingTestHooks.missCount()).toBe(0);
		expect(getPricingGaps()).toEqual([]);
	});

	it("does not let suppressed misses evict a reported gap", async () => {
		const cap = __pricingTestHooks.maxMissEntries;
		await estimateCostUSD("real-gap-model", io, {
			provider: "anthropic",
			...report,
		});

		// An Ollama install exposes far more distinct model ids than the cap.
		for (let i = 0; i < cap * 2; i++) {
			await estimateCostUSD(`ollama-model-${i}`, io, {
				provider: "ollama",
				...report,
			});
			// …and provider-level extraction prices every response without
			// attribution or opt-in, too.
			await estimateCostUSD(`unattributed-model-${i}`, io);
		}

		expect(__pricingTestHooks.missCount()).toBe(1);
		expect(getPricingGapOverflowCount()).toBe(0);
		expect(getPricingGaps().map((gap) => gap.modelId)).toEqual([
			"real-gap-model",
		]);
	});

	it("warns once per model across every caller and every request", async () => {
		// Only the miss warnings matter here; the catalogue also warns about the
		// deliberately-disabled network fetch.
		const warnings = captureMissWarnings();

		// The cache is keyed by model alone, so an unattributed price lookup and
		// any number of attributed, reporting ones collapse to a SINGLE log line:
		// one unpriced model is one operator-visible warning, not one per request.
		await estimateCostUSD("double-priced-model", io);
		await estimateCostUSD("double-priced-model", io, {
			provider: "claude-console-api",
			...report,
		});
		await estimateCostUSD("double-priced-model", io, {
			provider: "claude-console-api",
			...report,
		});

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("double-priced-model");
		// A suppressed provider still gets its one line — the operator should see
		// the miss in the log even though it is not worth a dashboard banner.
		await estimateCostUSD("llama-local", io, { provider: "ollama", ...report });
		expect(warnings).toHaveLength(2);
	});

	it("bounds the warn-dedup cache independently of the registry", async () => {
		const warnCap = __pricingTestHooks.maxWarnEntries;
		for (let i = 0; i < warnCap * 2; i++) {
			// Suppressed, so none of these reach the registry at all.
			await estimateCostUSD(`ollama-model-${i}`, io, {
				provider: "ollama",
				...report,
			});
		}

		expect(__pricingTestHooks.warnCount()).toBeLessThanOrEqual(warnCap);
		expect(__pricingTestHooks.missCount()).toBe(0);
	});

	it("returns cloned snapshots in a deterministic order", async () => {
		// Ordering is (firstSeenAt, provider, modelId) — the provider/model
		// tiebreak matters because misses recorded in the same millisecond must
		// still come back in a stable order.
		await estimateCostUSD("first-unknown-model", io, {
			provider: "anthropic",
			...report,
		});
		await estimateCostUSD("second-unknown-model", io, {
			provider: "zai",
			...report,
		});

		const first = getPricingGaps();
		expect(first.map((gap) => gap.modelId)).toEqual([
			"first-unknown-model",
			"second-unknown-model",
		]);

		// Mutating the snapshot must not reach registry internals.
		first[0].occurrences = 9999;
		first[0].modelId = "tampered";
		const second = getPricingGaps();
		expect(second[0].modelId).toBe("first-unknown-model");
		expect(second[0].occurrences).toBe(1);
		expect(second[0]).not.toBe(first[0]);
		// Same input, same order.
		expect(second.map((gap) => gap.modelId)).toEqual(
			getPricingGaps().map((gap) => gap.modelId),
		);
	});

	it("is cleared by the test-hook reset", async () => {
		await estimateCostUSD("transient-unknown-model", io, {
			provider: "anthropic",
			...report,
		});
		expect(getPricingGaps()).toHaveLength(1);
		expect(__pricingTestHooks.warnCount()).toBe(1);

		__pricingTestHooks.reset();

		expect(getPricingGaps()).toEqual([]);
		expect(getPricingGapOverflowCount()).toBe(0);
		// Both bounded structures are cleared, so a warn-once model warns again.
		expect(__pricingTestHooks.warnCount()).toBe(0);
	});
});
