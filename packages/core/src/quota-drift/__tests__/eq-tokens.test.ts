import { describe, expect, it } from "bun:test";
import { ONE_HOUR_CACHE_WRITE_MULT } from "../../constants";
import { __pricingTestHooks } from "../../pricing";
import {
	ANTHROPIC_EQ_WEIGHTS,
	CLAUDE_MODEL_QUOTA_WEIGHTS,
	type EqTokenWeights,
	eqTokenProviderFor,
	eqTokens,
	OPENAI_EQ_WEIGHTS,
	OPENAI_MODEL_EQ_WEIGHT_OVERRIDES,
} from "../eq-tokens";
import { normalizeModelKey } from "../model-key";

interface ModelCost {
	input: number;
	output: number;
	cache_read?: number;
	cache_write?: number;
}

type BundledTable = Record<
	string,
	{ models?: Record<string, { cost?: ModelCost }> }
>;

function bundledModels(provider: string): Record<string, { cost?: ModelCost }> {
	const bundled = __pricingTestHooks.bundledPricing() as BundledTable;
	return bundled[provider]?.models ?? {};
}

function entriesFor(provider: string): Array<[string, ModelCost]> {
	return Object.entries(bundledModels(provider))
		.filter(([, def]) => def.cost != null)
		.map(([id, def]) => [id, def.cost as ModelCost]);
}

/**
 * The OpenAI eq-token weights collapse four token classes into one exposure
 * number using the provider's own list-price ratios. Those ratios are
 * load-bearing: a provider re-pricing a class is indistinguishable from a
 * change in capacity, so it has to fail a test rather than shift the estimator
 * silently.
 *
 * A rate class an entry intentionally omits is SKIPPED, not failed. Codex uses
 * an automatic prompt cache and never reports cache-creation tokens, so several
 * entries deliberately carry no `cache_write`; the corresponding term then
 * multiplies a column that is always zero.
 */
const RATIO_TOLERANCE = 1e-9;

/** Which weight field a bundled price-table rate class is compared against. */
const WEIGHT_FIELD: Readonly<
	Record<"output" | "cache_read" | "cache_write", keyof EqTokenWeights>
> = {
	output: "output",
	cache_read: "cacheRead",
	cache_write: "cacheCreate",
};

/**
 * A model whose list price does NOT follow the OpenAI ratios is expected to be
 * PRICED on its own override, not merely documented.
 *
 * The expectation is read straight out of `OPENAI_MODEL_EQ_WEIGHT_OVERRIDES`,
 * so three things fail here: a new divergent model with no override, an
 * override that no longer matches the price table, and a provider re-price.
 * Removing an override once a provider re-aligns a price is the intended
 * maintenance.
 */
function assertOpenAiRatios(): void {
	const entries = entriesFor("openai");
	expect(entries.length).toBeGreaterThan(0);

	// Collected rather than asserted one at a time, so a re-price names the model
	// and the class it moved instead of failing on an anonymous number.
	const mismatches: string[] = [];
	const check = (
		id: string,
		kind: "output" | "cache_read" | "cache_write",
		actual: number,
	) => {
		const key = normalizeModelKey(id);
		const weights = Object.hasOwn(OPENAI_MODEL_EQ_WEIGHT_OVERRIDES, key)
			? OPENAI_MODEL_EQ_WEIGHT_OVERRIDES[key]
			: OPENAI_EQ_WEIGHTS;
		const want = weights[WEIGHT_FIELD[kind]];
		if (Math.abs(actual - want) > RATIO_TOLERANCE) {
			mismatches.push(`${id}: ${kind} ratio ${actual}, expected ${want}`);
		}
	};

	for (const [id, cost] of entries) {
		expect(cost.input).toBeGreaterThan(0);
		check(id, "output", cost.output / cost.input);
		if (cost.cache_read != null) {
			check(id, "cache_read", cost.cache_read / cost.input);
		}
		if (cost.cache_write != null) {
			check(id, "cache_write", cost.cache_write / cost.input);
		}
	}

	expect(mismatches).toEqual([]);
}

describe("OpenAI eq-token weights against the bundled price table", () => {
	it("matches every currently-priced OpenAI/Codex model's ratios", () => {
		assertOpenAiRatios();
	});

	it("prices a model that diverges from the OpenAI ratios on its own weights", () => {
		// `gpt-5.3-codex-spark` is priced 1.75 in / 14 out, an 8x output ratio
		// against the 6x the rest of the tier carries. The override is not an
		// escape hatch: the exact value is asserted, so this model moving again
		// fails just as loudly as a new divergence.
		const spark = entriesFor("openai").find(
			([id]) => id === "gpt-5.3-codex-spark",
		);
		expect(spark).toBeDefined();
		const [, cost] = spark as [string, ModelCost];
		expect(cost.output / cost.input).toBeCloseTo(8, 9);
		expect(cost.output / cost.input).toBeGreaterThan(OPENAI_EQ_WEIGHTS.output);

		const override = OPENAI_MODEL_EQ_WEIGHT_OVERRIDES["gpt-5.3-codex-spark"];
		expect(override).toBeDefined();
		expect(override.output).toBeCloseTo(cost.output / cost.input, 9);
		// Only the diverging class differs; the rest stay on the provider ratios.
		expect(override.input).toBe(OPENAI_EQ_WEIGHTS.input);
		expect(override.cacheRead).toBe(OPENAI_EQ_WEIGHTS.cacheRead);
		expect(override.cacheCreate).toBe(OPENAI_EQ_WEIGHTS.cacheCreate);
		expect(override.cacheCreate1h).toBe(OPENAI_EQ_WEIGHTS.cacheCreate1h);
	});

	it("prices GPT-6 Astra's 5x output ratio on its own weights", () => {
		// $10 in / $50 out: BELOW the shared 6x, so the provider weight would
		// overstate output exposure and deflate the fitted coefficient.
		const astra = entriesFor("openai").find(([id]) => id === "gpt-6-astra");
		expect(astra).toBeDefined();
		const [, cost] = astra as [string, ModelCost];
		expect(cost.output / cost.input).toBeCloseTo(5, 9);
		expect(cost.output / cost.input).toBeLessThan(OPENAI_EQ_WEIGHTS.output);

		const override = OPENAI_MODEL_EQ_WEIGHT_OVERRIDES["gpt-6-astra"];
		expect(override).toBeDefined();
		expect(override.output).toBeCloseTo(cost.output / cost.input, 9);
		expect(override.input).toBe(OPENAI_EQ_WEIGHTS.input);
		expect(override.cacheRead).toBe(OPENAI_EQ_WEIGHTS.cacheRead);
		expect(override.cacheCreate).toBe(OPENAI_EQ_WEIGHTS.cacheCreate);
	});

	it("prices GPT-6.1 Sol's 5x output and cheaper cache reads on its own weights", () => {
		// $2 in / $10 out / $0.10 cache read: 5x output like GPT-6 Sol, but it
		// reads cache at 0.05x where GPT-6 Sol reads at 0.1x.
		const entry = entriesFor("openai").find(([id]) => id === "gpt-6.1-sol");
		expect(entry).toBeDefined();
		const [, cost] = entry as [string, ModelCost];
		expect(cost.output / cost.input).toBeCloseTo(5, 9);
		expect((cost.cache_read as number) / cost.input).toBeCloseTo(0.05, 9);

		const override = OPENAI_MODEL_EQ_WEIGHT_OVERRIDES["gpt-6.1-sol"];
		expect(override).toBeDefined();
		expect(override.output).toBeCloseTo(5, 9);
		expect(override.cacheRead).toBeCloseTo(0.05, 9);
		expect(override.input).toBe(OPENAI_EQ_WEIGHTS.input);
		expect(override.cacheCreate).toBe(OPENAI_EQ_WEIGHTS.cacheCreate);
	});

	it.each([
		"gpt-6.3-astra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
	])("prices %s's 5x output and 0.05x cache reads on its own weights", (model) => {
		// Astra $8 in / $40 out / $0.40 cache read, Sol $2 / $10 / $0.10.
		const entry = entriesFor("openai").find(([id]) => id === model);
		expect(entry).toBeDefined();
		const [, cost] = entry as [string, ModelCost];
		expect(cost.output / cost.input).toBeCloseTo(5, 9);
		expect((cost.cache_read as number) / cost.input).toBeCloseTo(0.05, 9);
		const override = OPENAI_MODEL_EQ_WEIGHT_OVERRIDES[model];
		expect(override).toBeDefined();
		expect(override.output).toBeCloseTo(5, 9);
		expect(override.cacheRead).toBeCloseTo(0.05, 9);
		expect(override.input).toBe(OPENAI_EQ_WEIGHTS.input);
		expect(override.cacheCreate).toBe(OPENAI_EQ_WEIGHTS.cacheCreate);
	});

	it("carries no Claude key in the OpenAI override map", () => {
		expect(
			Object.keys(OPENAI_MODEL_EQ_WEIGHT_OVERRIDES).filter((key) =>
				key.startsWith("claude-"),
			),
		).toEqual([]);
	});

	it("tolerates a Codex entry that omits cache_write", () => {
		// Not a hypothetical: Codex reports no cache-creation tokens, so several
		// entries carry no rate for it.
		const omitting = entriesFor("openai").filter(
			([, cost]) => cost.cache_write == null,
		);
		expect(omitting.length).toBeGreaterThan(0);
	});
});

describe("1-hour cache-write weights", () => {
	it("weights Anthropic 1-hour writes at the quota table's own 1.25", () => {
		// A literal, not a derivation from the dollar multiplier: the quota table
		// charges 1-hour and 5-minute writes alike, while list price does not.
		expect(ANTHROPIC_EQ_WEIGHTS.cacheCreate1h).toBe(1.25);
		expect(ONE_HOUR_CACHE_WRITE_MULT).toBe(2);
	});

	it("weights OpenAI 1-hour writes at the dollar 1-hour multiple of input", () => {
		expect(OPENAI_EQ_WEIGHTS.input).toBe(1);
		expect(OPENAI_EQ_WEIGHTS.cacheCreate1h).toBe(ONE_HOUR_CACHE_WRITE_MULT);
		for (const [key, weights] of Object.entries(
			OPENAI_MODEL_EQ_WEIGHT_OVERRIDES,
		)) {
			expect({ key, input: weights.input }).toEqual({ key, input: 1 });
			expect({ key, cacheCreate1h: weights.cacheCreate1h }).toEqual({
				key,
				cacheCreate1h: ONE_HOUR_CACHE_WRITE_MULT,
			});
		}
	});
});

/**
 * Bundled Anthropic models that deliberately carry NO quota weight: the quota
 * table publishes none for them, so they are exposed at weight 1. Listed here
 * so a NEW bundled model has to be classified on purpose rather than
 * inheriting weight 1 by omission.
 */
const LEGACY_UNWEIGHTED_CLAUDE_KEYS: ReadonlySet<string> = new Set([
	"claude-sonnet-4",
	"claude-sonnet-4-5",
	"claude-opus-4",
	"claude-opus-4-1",
	"claude-opus-4-5",
	"claude-opus-4-6",
	"claude-opus-4-7",
]);

describe("Anthropic quota weights", () => {
	it("pins the token-type multipliers", () => {
		expect(ANTHROPIC_EQ_WEIGHTS).toEqual({
			input: 1,
			output: 5,
			cacheRead: 0.025,
			cacheCreate: 1.25,
			cacheCreate1h: 1.25,
		});
	});

	it("pins the per-model weights", () => {
		expect(CLAUDE_MODEL_QUOTA_WEIGHTS).toEqual({
			"claude-fable-5-2": 8,
			"claude-fable-5-1": 10,
			"claude-fable-5": 10,
			"claude-mythos-5-2": 8,
			"claude-mythos-5-1": 10,
			"claude-mythos-5": 10,
			"claude-opus-5-6": 2.2,
			"claude-opus-5-5": 2.2,
			"claude-opus-5": 2.75,
			"claude-opus-4-8": 3.25,
			"claude-sonnet-5-6": 1.5,
			"claude-sonnet-5-5": 1.5,
			"claude-sonnet-5": 1.5,
			"claude-sonnet-4-6": 3,
			"claude-haiku-5-5": 0.1,
			"claude-haiku-4-5": 1,
		});
	});

	it("keys every weight by its normalized model key", () => {
		for (const key of Object.keys(CLAUDE_MODEL_QUOTA_WEIGHTS)) {
			expect(normalizeModelKey(key)).toBe(key);
		}
	});

	it("gives every bundled Anthropic model a weight or lists it as unweighted legacy", () => {
		const ids = Object.keys(bundledModels("anthropic"));
		expect(ids.length).toBeGreaterThan(0);
		// The dated haiku id must reach its weight through normalization.
		expect(ids).toContain("claude-haiku-4-5-20251001");

		const unclassified = ids
			.map((id) => ({ id, key: normalizeModelKey(id) }))
			.filter(
				({ key }) =>
					!Object.hasOwn(CLAUDE_MODEL_QUOTA_WEIGHTS, key) &&
					!LEGACY_UNWEIGHTED_CLAUDE_KEYS.has(key),
			)
			.map(
				({ id, key }) =>
					`${id} (key ${key}) has no Claude quota weight and is not listed as legacy-unweighted`,
			);
		expect(unclassified).toEqual([]);
	});

	it("weights no model on the legacy-unweighted list", () => {
		expect(
			[...LEGACY_UNWEIGHTED_CLAUDE_KEYS].filter((key) =>
				Object.hasOwn(CLAUDE_MODEL_QUOTA_WEIGHTS, key),
			),
		).toEqual([]);
	});
});

describe("eqTokens", () => {
	const counts = {
		inputTokens: 1000,
		outputTokens: 100,
		cacheReadInputTokens: 10_000,
		cacheCreationInputTokens: 400,
	};
	/** `counts` on the Anthropic token-type multipliers, before any model weight. */
	const ANTHROPIC_UNWEIGHTED = 1000 + 400 * 1.25 + 10_000 * 0.025 + 100 * 5;

	it("weights each class by its axis's multipliers", () => {
		// claude-opus-4-7 has no quota weight, so this is the bare type weighting.
		expect(eqTokens(counts, "anthropic", "claude-opus-4-7")).toBeCloseTo(
			ANTHROPIC_UNWEIGHTED,
			9,
		);
		expect(eqTokens(counts, "openai", "gpt-5.6-codex")).toBeCloseTo(
			1000 + 400 * 1.25 + 10_000 * 0.1 + 100 * 6,
			9,
		);
	});

	it("scales the whole Anthropic exposure by the model's quota weight", () => {
		expect(eqTokens(counts, "anthropic", "claude-fable-5-2")).toBeCloseTo(
			8 * ANTHROPIC_UNWEIGHTED,
			9,
		);
		expect(eqTokens(counts, "anthropic", "claude-opus-5")).toBeCloseTo(
			2.75 * ANTHROPIC_UNWEIGHTED,
			9,
		);
	});

	it("charges Fable 5.1 a hundred times Haiku 5.5 for the same tokens", () => {
		expect(
			eqTokens(counts, "anthropic", "claude-fable-5-1") /
				eqTokens(counts, "anthropic", "claude-haiku-5-5"),
		).toBeCloseTo(100, 9);
	});

	it.each([
		"claude-opus-4-7",
		"glm-4.6",
	])("exposes %s on the Anthropic axis at weight 1", (model) => {
		expect(eqTokens(counts, "anthropic", model)).toBeCloseTo(
			ANTHROPIC_UNWEIGHTED,
			9,
		);
	});

	it("prefers an OpenAI model's own weights over the OpenAI defaults", () => {
		// The 8x output ratio, not the shared 6x. Fitting an output-heavy model on
		// the shared weight inflates its coefficient by about a third, and no
		// interval can correct a systematic weight error.
		expect(eqTokens(counts, "openai", "gpt-5.3-codex-spark")).toBeCloseTo(
			1000 + 400 * 1.25 + 10_000 * 0.1 + 100 * 8,
			9,
		);
	});

	it("never applies an OpenAI override on the Anthropic axis", () => {
		// Output 5 and 1-hour writes 1.25, not the override's 8 and 2.
		expect(
			eqTokens(
				{ ...counts, cacheCreation1hInputTokens: 100 },
				"anthropic",
				"gpt-5.3-codex-spark",
			),
		).toBeCloseTo(1000 + 300 * 1.25 + 100 * 1.25 + 10_000 * 0.025 + 100 * 5, 9);
	});

	it("never applies a Claude quota weight on the OpenAI axis", () => {
		expect(eqTokens(counts, "openai", "claude-fable-5-2")).toBeCloseTo(
			eqTokens(counts, "openai", "gpt-5.6-codex"),
			9,
		);
	});

	it("weights the 1-hour share of the cache writes at 2x input", () => {
		// 400 writes, 100 of them 1-hour: 300 at 1.25 and 100 at 2. On the OpenAI
		// axis, where the two write classes differ, so the split is observable.
		expect(
			eqTokens(
				{ ...counts, cacheCreation1hInputTokens: 100 },
				"openai",
				"gpt-5.6-codex",
			),
		).toBeCloseTo(1000 + 300 * 1.25 + 100 * 2 + 10_000 * 0.1 + 100 * 6, 9);
	});

	it("never weights more 1-hour writes than were written", () => {
		expect(
			eqTokens(
				{ cacheCreationInputTokens: 400, cacheCreation1hInputTokens: 900 },
				"openai",
				"gpt-5.6-codex",
			),
		).toBeCloseTo(400 * 2, 9);
	});

	it("weights Anthropic 1-hour writes like 5-minute writes", () => {
		expect(
			eqTokens(
				{ ...counts, cacheCreation1hInputTokens: 100 },
				"anthropic",
				"claude-opus-5",
			),
		).toBeCloseTo(2.75 * ANTHROPIC_UNWEIGHTED, 9);
	});

	it("treats missing, negative and non-finite counts as zero", () => {
		expect(eqTokens({}, "anthropic", "claude-opus-5")).toBe(0);
		expect(
			eqTokens(
				{
					inputTokens: -500,
					outputTokens: Number.NaN,
					cacheReadInputTokens: 10,
				},
				"anthropic",
				"claude-opus-4-7",
			),
		).toBeCloseTo(10 * 0.025, 9);
	});
});

describe("eqTokenProviderFor", () => {
	it("prices codex accounts on the OpenAI axis and everything else on Anthropic's", () => {
		expect(eqTokenProviderFor("codex")).toBe("openai");
		expect(eqTokenProviderFor("openai")).toBe("openai");
		expect(eqTokenProviderFor("anthropic")).toBe("anthropic");
		expect(eqTokenProviderFor(null)).toBe("anthropic");
	});
});

it.each([
	"__proto__",
	"constructor",
])("counts usage with the axis defaults for unknown model %s", (model) => {
	const counts = {
		inputTokens: 100,
		outputTokens: 10,
		cacheCreationInputTokens: 20,
		cacheReadInputTokens: 30,
	};
	for (const provider of ["anthropic", "openai"] as const) {
		const w =
			provider === "anthropic" ? ANTHROPIC_EQ_WEIGHTS : OPENAI_EQ_WEIGHTS;
		expect(eqTokens(counts, provider, normalizeModelKey(model))).toBe(
			100 * w.input + 10 * w.output + 20 * w.cacheCreate + 30 * w.cacheRead,
		);
	}
});
