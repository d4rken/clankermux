import { ONE_HOUR_CACHE_WRITE_MULT } from "../constants";
import type { TokenCounts } from "./types";

/**
 * Collapse the token classes into ONE exposure number per model.
 *
 * A usage window is not charged in raw tokens: a cached read costs a fraction
 * of an input token and an output token costs several. Fitting on raw totals
 * would therefore attribute a model's real cost to whichever class happened to
 * dominate its traffic. Each provider axis carries its own weights, normalized
 * so `input = 1`:
 *
 *  - Anthropic: the Phoebis subscription quota table. Exposure is in its unit,
 *    1/90,000,000 of a Pro plan's 7-day window, scaled per model by
 *    {@link CLAUDE_MODEL_QUOTA_WEIGHTS};
 *  - OpenAI/Codex: the provider's list-price ratios.
 *
 * The absolute scale is irrelevant to an identified model — a constant factor
 * is absorbed by its fitted coefficient — but the RATIOS are load-bearing, and
 * a provider re-weighting them is indistinguishable from a change in capacity.
 * `eq-tokens.test.ts` pins both tables and checks the OpenAI ratios against the
 * bundled pricing table on every run.
 */
export interface EqTokenWeights {
	input: number;
	/** 5-minute cache writes. */
	cacheCreate: number;
	/** 1-hour cache writes. */
	cacheCreate1h: number;
	cacheRead: number;
	output: number;
}

/**
 * Exposure basis every computed quota-drift payload is stamped with. A stored
 * payload carrying any other basis was fitted in a different exposure unit, and
 * its coefficients must not be shown under this one's labels.
 */
export const QUOTA_DRIFT_EXPOSURE_BASIS = "subscription-quota-2026-10-05";

/**
 * Anthropic token-type multipliers from the subscription quota table. 1-hour
 * writes are charged like 5-minute writes there, unlike their dollar price.
 */
export const ANTHROPIC_EQ_WEIGHTS: EqTokenWeights = {
	input: 1,
	cacheCreate: 1.25,
	cacheCreate1h: 1.25,
	cacheRead: 0.025,
	output: 5,
};

/**
 * Per-model weight on the Anthropic axis, multiplying the WHOLE exposure, keyed
 * by NORMALIZED model key (see `normalizeModelKey`). From the same quota table;
 * Mythos ids carry their Fable counterpart's weight.
 *
 * A key absent here is exposed at weight 1. An identified model's own fitted
 * coefficient absorbs that constant scale, so the fallback only matters where
 * exposure is compared ACROSS models: the share that decides pooling, and the
 * pooled `other` column. 1 is the table's unit, and it keeps an unlisted
 * model's consumption in the fit instead of dropping it.
 */
export const CLAUDE_MODEL_QUOTA_WEIGHTS: Readonly<Record<string, number>> = {
	"claude-fable-5-2": 8,
	"claude-fable-5-1": 10,
	"claude-fable-5": 10,
	"claude-mythos-5-2": 8,
	"claude-mythos-5-1": 10,
	"claude-mythos-5": 10,
	"claude-opus-5-5": 2.2,
	"claude-opus-5": 2.75,
	"claude-opus-4-8": 3.25,
	"claude-sonnet-5-5": 1.5,
	"claude-sonnet-5": 1.5,
	"claude-sonnet-4-6": 3,
	"claude-haiku-5-5": 0.1,
	"claude-haiku-4-5": 1,
};

/**
 * OpenAI/Codex list-price ratios, normalized to input = 1. Verified against the
 * gpt-5.6-sol entry (input 5 / output 30 / cache_read 0.5 / cache_write 6.25).
 * A 1-hour write is billed at {@link ONE_HOUR_CACHE_WRITE_MULT} × input.
 *
 * Several Codex catalogue entries deliberately omit `cache_write` — Codex uses
 * an automatic prompt cache and never reports cache-creation tokens, so the
 * cache-write terms multiply a column that is always zero. Harmless here, and
 * the invariant test skips a rate class an entry intentionally omits rather
 * than failing on it.
 *
 * Models whose list price does not follow these ratios are corrected by
 * {@link OPENAI_MODEL_EQ_WEIGHT_OVERRIDES} rather than left to the default.
 */
export const OPENAI_EQ_WEIGHTS: EqTokenWeights = {
	input: 1,
	cacheCreate: 1.25,
	cacheCreate1h: ONE_HOUR_CACHE_WRITE_MULT,
	cacheRead: 0.1,
	output: 6,
};

/**
 * OpenAI-axis weights for models whose list price does NOT follow
 * {@link OPENAI_EQ_WEIGHTS}, keyed by NORMALIZED model key (see
 * `normalizeModelKey`). Never consulted on the Anthropic axis.
 *
 * A ratio error is systematic: it biases a model's fitted coefficient by a
 * fixed factor no confidence interval can correct, because every resample
 * carries the same wrong exposure. `gpt-5.3-codex-spark` is priced 1.75 in /
 * 14 out — an 8x output ratio against the 6x every other Codex-served model
 * carries — so the provider-wide weight understates its output exposure by a
 * quarter and inflates its coefficient by roughly a third on output-heavy
 * traffic. It has no recorded requests in this deployment today, which makes
 * this a trap that arms itself the first time the model is routed rather than a
 * live defect.
 *
 * `eq-tokens.test.ts` derives its expectations from this map, so an entry that
 * stops matching the bundled price table fails, and so does a NEW divergence
 * with no entry.
 */
export const OPENAI_MODEL_EQ_WEIGHT_OVERRIDES: Readonly<
	Record<string, EqTokenWeights>
> = {
	"gpt-5.3-codex-spark": { ...OPENAI_EQ_WEIGHTS, output: 8 },
	// GPT-6 Astra lists $10 in / $50 out, GPT-6 Sol $2 / $10, GPT-6 Luna
	// $0.10 / $0.50 and GPT-5.6 Sol $4 / $20: a 5x output ratio against the 6x
	// the rest of the tier carries. Cache read (0.1x) and cache write (1.25x)
	// match on all four.
	"gpt-6-astra": { ...OPENAI_EQ_WEIGHTS, output: 5 },
	"gpt-6-sol": { ...OPENAI_EQ_WEIGHTS, output: 5 },
	"gpt-6-luna": { ...OPENAI_EQ_WEIGHTS, output: 5 },
	// GPT-6.1 Sol keeps GPT-6 Sol's $2 / $10 but reads cache at $0.10: 0.05x.
	// GPT-6.2 Sol keeps those rates; GPT-6.2 Astra ($8 / $40 / $0.40) has the
	// same ratios.
	"gpt-6.1-sol": { ...OPENAI_EQ_WEIGHTS, output: 5, cacheRead: 0.05 },
	"gpt-6.2-sol": { ...OPENAI_EQ_WEIGHTS, output: 5, cacheRead: 0.05 },
	"gpt-6.2-astra": { ...OPENAI_EQ_WEIGHTS, output: 5, cacheRead: 0.05 },
	"gpt-5.6-sol": { ...OPENAI_EQ_WEIGHTS, output: 5 },
};

/** Provider axis the weights are selected on. */
export type EqTokenProvider = "anthropic" | "openai";

export const EQ_WEIGHTS: Readonly<Record<EqTokenProvider, EqTokenWeights>> = {
	anthropic: ANTHROPIC_EQ_WEIGHTS,
	openai: OPENAI_EQ_WEIGHTS,
};

/**
 * Map an account provider string onto the axis to weigh it on. `codex`
 * accounts serve OpenAI models; everything else is weighed on the Anthropic
 * axis, which is what the account-level windows this module fits belong to.
 */
export function eqTokenProviderFor(
	accountProvider: string | null | undefined,
): EqTokenProvider {
	return accountProvider === "codex" || accountProvider === "openai"
		? "openai"
		: "anthropic";
}

/**
 * Exposure for one set of token counts. Negative or non-finite counts are
 * treated as zero: a malformed row must not subtract exposure from a segment,
 * which would push a coefficient up.
 *
 * `modelKey` is the NORMALIZED model key the counts belong to, and it is looked
 * up on `provider`'s axis only: a Claude quota weight on the Anthropic axis, an
 * OpenAI override on the OpenAI axis. The argument is required rather than
 * optional because a forgotten key would silently fall back to the axis
 * defaults, which is exactly the bias the per-model tables exist to close.
 */
export function eqTokens(
	counts: Partial<TokenCounts>,
	provider: EqTokenProvider,
	modelKey: string,
): number {
	let w: EqTokenWeights;
	let modelWeight = 1;
	if (provider === "anthropic") {
		w = ANTHROPIC_EQ_WEIGHTS;
		if (Object.hasOwn(CLAUDE_MODEL_QUOTA_WEIGHTS, modelKey)) {
			modelWeight = CLAUDE_MODEL_QUOTA_WEIGHTS[modelKey];
		}
	} else {
		w = Object.hasOwn(OPENAI_MODEL_EQ_WEIGHT_OVERRIDES, modelKey)
			? OPENAI_MODEL_EQ_WEIGHT_OVERRIDES[modelKey]
			: OPENAI_EQ_WEIGHTS;
	}
	const writes = safe(counts.cacheCreationInputTokens);
	const oneHourWrites = Math.min(
		writes,
		safe(counts.cacheCreation1hInputTokens),
	);
	return (
		modelWeight *
		(safe(counts.inputTokens) * w.input +
			(writes - oneHourWrites) * w.cacheCreate +
			oneHourWrites * w.cacheCreate1h +
			safe(counts.cacheReadInputTokens) * w.cacheRead +
			safe(counts.outputTokens) * w.output)
	);
}

function safe(value: number | null | undefined): number {
	if (value == null || !Number.isFinite(value) || value < 0) return 0;
	return value;
}
