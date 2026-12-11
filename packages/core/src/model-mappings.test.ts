import { describe, expect, spyOn, test } from "bun:test";
import {
	codexAccountFitsRequest,
	codexAccountFitsRequestUnmargined,
	estimateContextWindowTokens,
	estimateRequestTokens,
	GATE_CHARS_PER_TOKEN,
	GATE_OUTPUT_RESERVE_CAP,
	getAllowedModelsMessage,
	getModelFamily,
	IMAGE_TOKEN_ESTIMATE,
	isValidClaudeModel,
	MODEL_CONTEXT_WINDOWS,
	measureBodyForEstimate,
	measureContentBlock,
	resolveModelContextWindow,
	resolveModelMaxContextWindow,
	SAFETY_MARGIN,
} from "@clankermux/core";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import type { Account, ContextComposition } from "@clankermux/types";

describe("Model Mapping", () => {});

describe("Model Validation Utilities", () => {
	test("getModelFamily detects opus models", () => {
		expect(getModelFamily("claude-opus-4-6")).toBe("opus");
		expect(getModelFamily("claude-opus-4-20250514")).toBe("opus");
		expect(getModelFamily("CLAUDE-OPUS-5-0")).toBe("opus"); // case insensitive
	});

	test("getModelFamily detects the bare claude-opus-5 id", () => {
		// Anthropic returns the bare id (no dated suffix) for Opus 5, so the
		// substring family match must cover the exact string routing sees.
		expect(getModelFamily("claude-opus-5")).toBe("opus");
		expect(isValidClaudeModel("claude-opus-5")).toBe(true);
	});

	test("getModelFamily detects sonnet models", () => {
		expect(getModelFamily("claude-sonnet-4-5-20250929")).toBe("sonnet");
		expect(getModelFamily("claude-sonnet-5-0")).toBe("sonnet");
	});

	test("getModelFamily detects haiku models", () => {
		expect(getModelFamily("claude-haiku-4-5-20251001")).toBe("haiku");
		expect(getModelFamily("claude-haiku-5-0")).toBe("haiku");
	});

	test("getModelFamily detects fable models", () => {
		expect(getModelFamily("claude-fable-5")).toBe("fable");
		expect(getModelFamily("CLAUDE-FABLE-5")).toBe("fable"); // case insensitive
	});

	test("getModelFamily maps mythos models to the fable family", () => {
		expect(getModelFamily("claude-mythos-5")).toBe("fable");
		expect(getModelFamily("claude-mythos-preview")).toBe("fable");
	});

	test("getModelFamily returns null for invalid models", () => {
		expect(getModelFamily("gpt-4")).toBeNull();
		expect(getModelFamily("invalid-model")).toBeNull();
		expect(getModelFamily("")).toBeNull();
	});

	test("isValidClaudeModel accepts valid patterns", () => {
		expect(isValidClaudeModel("claude-opus-4-6")).toBe(true);
		expect(isValidClaudeModel("claude-sonnet-4-5-20250929")).toBe(true);
		expect(isValidClaudeModel("claude-haiku-4-5-20251001")).toBe(true);
		expect(isValidClaudeModel("claude-fable-5")).toBe(true);
		expect(isValidClaudeModel("claude-mythos-5")).toBe(true);
		expect(isValidClaudeModel("claude-opus-5-0-future")).toBe(true); // future models
	});

	test("isValidClaudeModel rejects invalid patterns", () => {
		expect(isValidClaudeModel("gpt-4")).toBe(false);
		expect(isValidClaudeModel("invalid-model")).toBe(false);
		expect(isValidClaudeModel("")).toBe(false);
	});

	test("getAllowedModelsMessage returns user-friendly error", () => {
		const message = getAllowedModelsMessage();
		expect(message).toContain("opus");
		expect(message).toContain("sonnet");
		expect(message).toContain("haiku");
		expect(message).toContain("fable");
	});
});

// ── Context-window-aware routing tests ───────────────────────────────────────

function makeCodexAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		id: "codex-1",
		name: "codex-test",
		provider: "codex",
		refresh_token: "",
		created_at: Date.now(),
		priority: 20,
		...overrides,
	});
}

describe("MODEL_CONTEXT_WINDOWS", () => {
	test("contains expected models with positive window sizes", () => {
		expect(MODEL_CONTEXT_WINDOWS["gpt-5.5"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-5.4"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-5.4-mini"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-5.3-codex-spark"]).toBe(128_000);
		// Astra's client default stays at 272K even though routing allows 872K.
		expect(MODEL_CONTEXT_WINDOWS["gpt-6-astra"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-6.3-astra"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-6.2-astra"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-6.2-sol"]).toBe(500_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-6.1-sol"]).toBe(500_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-6-sol"]).toBe(272_000);
		expect(MODEL_CONTEXT_WINDOWS["gpt-6-luna"]).toBe(272_000);
	});

	test("omits retired and experimental/compaction models", () => {
		expect(MODEL_CONTEXT_WINDOWS["gpt-5-codex"]).toBeUndefined();
		expect(MODEL_CONTEXT_WINDOWS["gpt-5.3-codex"]).toBeUndefined();
		expect(MODEL_CONTEXT_WINDOWS["gpt-5.2-codex"]).toBeUndefined();
	});
});

describe("resolveModelContextWindow", () => {
	test("returns window for known model", () => {
		expect(resolveModelContextWindow("gpt-5.5")).toBe(272_000);
	});

	test("returns undefined for unknown model", () => {
		expect(resolveModelContextWindow("gpt-5.2-codex")).toBeUndefined();
		expect(resolveModelContextWindow("unknown-model")).toBeUndefined();
	});

	test("falls back to the base window for a trailing dated suffix", () => {
		// A dated variant (e.g. the backend pins a release date) resolves to its
		// base model's window rather than being treated as unknown.
		expect(resolveModelContextWindow("gpt-5.6-sol-2026-05-13")).toBe(272_000);
		expect(resolveModelContextWindow("gpt-5.5-2026-01-01")).toBe(272_000);
		expect(resolveModelContextWindow("gpt-6-astra-2026-09-03")).toBe(272_000);
	});

	test("does not accept arbitrary (non-date) suffixes", () => {
		// Only a trailing YYYY-MM-DD suffix is stripped; anything else stays
		// unknown, so it fits (no false exclusion) rather than borrowing a window.
		expect(resolveModelContextWindow("gpt-5.6-sol-foo")).toBeUndefined();
		expect(resolveModelContextWindow("gpt-5.6-sol-2026-05")).toBeUndefined();
		expect(resolveModelContextWindow("gpt-5.6-sol-2026")).toBeUndefined();
	});

	test("exact keys are unchanged by the dated fallback", () => {
		expect(resolveModelContextWindow("gpt-5.6-sol")).toBe(272_000);
		expect(resolveModelContextWindow("gpt-5.4-mini")).toBe(272_000);
	});
});

describe("resolveModelMaxContextWindow", () => {
	// Codex models.json (openai/codex 6c0cee50; gpt-6.3-astra from 219674a39)
	// lists max_context_window 872000 for each of these, separate from its
	// context_window default.
	const CATALOGUE_872K = [
		"gpt-6.3-astra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.1-sol",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
	];

	test("admits the Codex catalogue maximum, separate from the client default", () => {
		for (const model of CATALOGUE_872K) {
			expect(resolveModelMaxContextWindow(model)).toBe(872_000);
			expect(resolveModelMaxContextWindow(`${model}-2026-09-03`)).toBe(872_000);
			expect(resolveModelContextWindow(model)).toBe(
				MODEL_CONTEXT_WINDOWS[model],
			);
		}
		expect(resolveModelContextWindow("gpt-6.3-astra")).toBe(272_000);
		expect(resolveModelContextWindow("gpt-6.2-astra")).toBe(272_000);
		expect(resolveModelContextWindow("gpt-6.2-sol")).toBe(500_000);
	});

	test("falls back to the client default where the catalogue lists no larger maximum", () => {
		expect(resolveModelMaxContextWindow("gpt-5.5")).toBe(272_000);
		expect(resolveModelMaxContextWindow("gpt-5.4-mini")).toBe(272_000);
		expect(resolveModelMaxContextWindow("gpt-5.3-codex-spark")).toBe(128_000);
		expect(resolveModelMaxContextWindow("gpt-6-astra-foo")).toBeUndefined();
		expect(resolveModelMaxContextWindow("unknown-model")).toBeUndefined();
	});
});

describe("estimateRequestTokens", () => {
	test("returns 0 for null/undefined body", () => {
		expect(estimateRequestTokens(null)).toBe(0);
		expect(estimateRequestTokens(undefined)).toBe(0);
	});

	test("estimate is monotonically increasing with body size", () => {
		const small = { messages: [{ role: "user", content: "hi" }] };
		const medium = {
			messages: [{ role: "user", content: "a".repeat(1000) }],
		};
		const large = {
			messages: [{ role: "user", content: "a".repeat(100_000) }],
		};

		const estSmall = estimateRequestTokens(small);
		const estMedium = estimateRequestTokens(medium);
		const estLarge = estimateRequestTokens(large);

		expect(estSmall).toBeGreaterThan(0);
		expect(estMedium).toBeGreaterThan(estSmall);
		expect(estLarge).toBeGreaterThan(estMedium);
	});

	test("includes max_tokens reserve", () => {
		const body = { messages: [{ role: "user", content: "hello" }] };
		const bodyWithMax = { ...body, max_tokens: 4096 };

		const estWithout = estimateRequestTokens(body);
		const estWith = estimateRequestTokens(bodyWithMax);

		// Adding max_tokens reserves at least max_tokens extra (the serialized
		// "max_tokens":4096 also adds a few input chars, so it's >= not ==).
		expect(estWith).toBeGreaterThanOrEqual(estWithout + 4096);
	});

	test("ignores non-numeric max_tokens (no reserve added)", () => {
		const bodyWithBadMax = {
			messages: [{ role: "user", content: "hello" }],
			max_tokens: "not a number",
		};
		// A non-numeric max_tokens contributes no output reserve; the estimate
		// is purely the input-char estimate (no +Number jump).
		const est = estimateRequestTokens(
			bodyWithBadMax as unknown as Record<string, unknown>,
		);
		const inputOnly = Math.ceil(JSON.stringify(bodyWithBadMax).length / 3.0);
		expect(est).toBe(inputOnly);
	});

	test("uses composition when provided (chars/4.0), giving a much lower estimate than fallback JSON.stringify/3.0", () => {
		// Simulate a large Claude Code session: lots of newlines and structural
		// JSON overhead inflate the raw JSON far beyond the actual token count.
		const largeContent = "line\n".repeat(200_000); // 200k newlines → inflate when JSON-encoded
		const body = {
			messages: [{ role: "user", content: largeContent }],
			max_tokens: 0,
		};
		const composition: ContextComposition = {
			systemChars: 0,
			toolsChars: 0,
			// context-composition.ts counts text.length (raw chars, not JSON-escaped)
			messagesChars: largeContent.length,
			messageCount: 1,
			toolResultChars: 0,
			largestToolResultChars: 0,
			largestToolName: null,
			toolCount: 0,
			imageCount: 0,
			imagePayloadChars: 0,
			documentPayloadChars: 0,
		};

		const withComposition = estimateRequestTokens(body, composition);
		const fallback = estimateRequestTokens(body); // old path, no composition

		// Composition path: raw text chars / 4.0 ≈ 250k tokens
		expect(withComposition).toBe(Math.ceil(largeContent.length / 4.0));
		// Fallback path counts JSON-escaped chars (each \n→\\n doubles newlines):
		// should be roughly 2× higher for newline-heavy content
		expect(fallback).toBeGreaterThan(withComposition * 1.5);
	});

	test("composition path includes max_tokens reserve", () => {
		const composition: ContextComposition = {
			systemChars: 4000,
			toolsChars: 0,
			messagesChars: 0,
			messageCount: 0,
			toolResultChars: 0,
			largestToolResultChars: 0,
			largestToolName: null,
			toolCount: 0,
			imageCount: 0,
			imagePayloadChars: 0,
			documentPayloadChars: 0,
		};
		const body = { messages: [], max_tokens: 8192 };
		const est = estimateRequestTokens(body, composition);
		expect(est).toBe(Math.ceil(4000 / 4.0) + 8192);
	});
});

describe("codexAccountFitsRequest", () => {
	test("returns true when estimate is under window * SAFETY_MARGIN", () => {
		// gpt-5.5: floor(272000 * 0.97) = 263840
		const account = makeCodexAccount({});
		expect(codexAccountFitsRequest(account, "gpt-5.5", 263_840)).toBe(true);
		expect(codexAccountFitsRequest(account, "gpt-5.5", 100_000)).toBe(true);
	});

	test("returns false when estimate exceeds window * SAFETY_MARGIN", () => {
		const account = makeCodexAccount({});
		// floor(272000 * 0.97) = 263840
		expect(codexAccountFitsRequest(account, "gpt-5.5", 263_841)).toBe(false);
		expect(codexAccountFitsRequest(account, "gpt-5.5", 500_000)).toBe(false);
	});

	test("returns true for unknown model (no false exclusion)", () => {
		// gpt-5.2-codex is intentionally omitted from the table
		const account = makeCodexAccount({});
		expect(codexAccountFitsRequest(account, "gpt-5.2-codex", 999_999)).toBe(
			true,
		);
	});

	test("uses the supplied resolved target", () => {
		// Stored mapping: opus→gpt-5.3-codex-spark (128K window)
		const account = makeCodexAccount({});
		// floor(128000 * 0.97) = 124160
		expect(
			codexAccountFitsRequest(account, "gpt-5.3-codex-spark", 124_160),
		).toBe(true);
		expect(
			codexAccountFitsRequest(account, "gpt-5.3-codex-spark", 124_161),
		).toBe(false);
	});

	test("gates the resolved default target", () => {
		// No account mapping → opus resolves to the gpt-5.6-sol family default
		// (272K window, threshold 263840), matching what the provider actually
		// sends, so an oversized request is correctly excluded (not "fits").
		const account = makeCodexAccount({});
		expect(codexAccountFitsRequest(account, "gpt-5.6-sol", 999_999)).toBe(
			false,
		);
		expect(codexAccountFitsRequest(account, "gpt-5.6-sol", 100_000)).toBe(true);
	});

	test("gates on the catalogue maximum rather than the default", () => {
		const account = makeCodexAccount({});
		for (const model of [
			"gpt-6-astra",
			"gpt-6.3-astra",
			"gpt-6.2-astra",
			"gpt-6.2-sol",
			"gpt-5.6-sol",
			"gpt-6-astra-2026-09-03",
		]) {
			expect(codexAccountFitsRequest(account, model, 273_764)).toBe(true);
			expect(codexAccountFitsRequest(account, model, 845_840)).toBe(true);
			expect(codexAccountFitsRequest(account, model, 845_841)).toBe(false);
			expect(codexAccountFitsRequestUnmargined(account, model, 872_000)).toBe(
				true,
			);
			expect(codexAccountFitsRequestUnmargined(account, model, 872_001)).toBe(
				false,
			);
		}
	});
});

describe("constants are calibrated", () => {
	test("gate constants hold their data-derived values", () => {
		expect(SAFETY_MARGIN).toBe(0.97);
		expect(GATE_CHARS_PER_TOKEN).toBe(3.0);
		expect(GATE_OUTPUT_RESERVE_CAP).toBe(4_000);
	});
});

describe("estimateContextWindowTokens", () => {
	const composition = (
		systemChars: number,
		toolsChars: number,
		messagesChars: number,
		binary?: Partial<
			Pick<
				ContextComposition,
				"imageCount" | "imagePayloadChars" | "documentPayloadChars"
			>
		>,
	): ContextComposition => ({
		systemChars,
		toolsChars,
		toolCount: 0,
		messagesChars,
		messageCount: 1,
		toolResultChars: 0,
		largestToolResultChars: 0,
		largestToolName: null,
		imageCount: 0,
		imagePayloadChars: 0,
		documentPayloadChars: 0,
		...binary,
	});

	test("null/undefined body → 0", () => {
		expect(estimateContextWindowTokens(null)).toBe(0);
		expect(estimateContextWindowTokens(undefined)).toBe(0);
	});

	test("composition path divides content chars by GATE_CHARS_PER_TOKEN (3.0)", () => {
		// 30,000 content chars → 10,000 tokens at 3.0; no max_tokens → no reserve.
		const body = { max_tokens: 0 };
		const comp = composition(6_000, 9_000, 15_000); // 30,000 chars
		expect(estimateContextWindowTokens(body, comp)).toBe(10_000);
	});

	test("caps the output reservation at GATE_OUTPUT_RESERVE_CAP (4,000)", () => {
		const comp = composition(0, 0, 30_000); // 10,000 input tokens
		// max_tokens 64,000 → reserve clamped to 4,000.
		expect(estimateContextWindowTokens({ max_tokens: 64_000 }, comp)).toBe(
			14_000,
		);
		// max_tokens 3,000 (< cap) → reserve only 3,000.
		expect(estimateContextWindowTokens({ max_tokens: 3_000 }, comp)).toBe(
			13_000,
		);
	});

	test("the incident request (~675k chars, max_tokens 64k) now fits gpt-5.6-sol", () => {
		// Reproduces the reported 400: old estimate was 232,859 = 675,436/4 + 64,000.
		const comp = composition(6_601, 134_827, 534_008); // 675,436 chars total
		const est = estimateContextWindowTokens({ max_tokens: 64_000 }, comp);
		// 675,436 / 3.0 = 225,146 (ceil) + min(64000, 4000) = 229,146.
		expect(est).toBe(229_146);
		const account = makeCodexAccount({});
		// Admitted by the gate (threshold floor(272000 * 0.97) = 263,840).
		expect(codexAccountFitsRequest(account, "gpt-5.6-sol", est)).toBe(true);
	});

	test("fallback path (no composition) caps the reserve too", () => {
		const body = { model: "x", max_tokens: 64_000 };
		const jsonLen = JSON.stringify(body).length;
		const expected = Math.ceil(jsonLen / 3.0) + GATE_OUTPUT_RESERVE_CAP;
		expect(estimateContextWindowTokens(body)).toBe(expected);
	});

	test("composition path prices images flat and keeps document payloads at chars/3", () => {
		// 30,000 text chars → 10,000 tokens, plus two images and a 9,000-char PDF.
		const comp = composition(0, 0, 30_000, {
			imageCount: 2,
			imagePayloadChars: 1_900_000,
			documentPayloadChars: 9_000,
		});
		expect(estimateContextWindowTokens({ max_tokens: 0 }, comp)).toBe(
			Math.ceil(39_000 / GATE_CHARS_PER_TOKEN) + 2 * IMAGE_TOKEN_ESTIMATE,
		);
	});

	test("the screenshot request (1.9MB base64 image + 140k text) no longer blows the window", () => {
		// The observed failure: one attached PNG estimated at 657,214 tokens on a
		// request whose real size was ~47k, rejected as context_window_exceeded.
		const imageData = "A".repeat(1_900_000);
		const text = "x".repeat(140_000);
		const body = {
			max_tokens: 32_000,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text },
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: imageData,
							},
						},
					],
				},
			],
		};
		// The production path: ingest walks the body, the gate reads the walk.
		const measured = measureBodyForEstimate(body);
		const comp = composition(0, 0, text.length, {
			imageCount: measured.imageCount,
			imagePayloadChars: measured.imagePayloadChars,
			documentPayloadChars: measured.documentPayloadChars,
		});
		const est = estimateContextWindowTokens(body, comp);
		expect(est).toBeLessThan(100_000);
		const account = makeCodexAccount({});
		expect(codexAccountFitsRequest(account, "gpt-5.6-sol", est)).toBe(true);

		// Same body through the no-composition fallback (e.g. count_tokens).
		const fallbackEst = estimateContextWindowTokens(body);
		expect(fallbackEst).toBeLessThan(100_000);
		expect(codexAccountFitsRequest(account, "gpt-5.6-sol", fallbackEst)).toBe(
			true,
		);
	});
});

describe("estimateRequestTokens is unchanged (cache-warming promotion regression guard)", () => {
	test("composition path still divides by 4.0 and adds full max_tokens", () => {
		const comp: ContextComposition = {
			systemChars: 0,
			toolsChars: 0,
			toolCount: 0,
			messagesChars: 40_000,
			messageCount: 1,
			toolResultChars: 0,
			largestToolResultChars: 0,
			largestToolName: null,
			imageCount: 0,
			imagePayloadChars: 0,
			documentPayloadChars: 0,
		};
		// 40,000 / 4.0 = 10,000 + full 64,000 max_tokens = 74,000 (NOT capped).
		expect(estimateRequestTokens({ max_tokens: 64_000 }, comp)).toBe(74_000);
		// The gate estimator for the same input is materially different.
		expect(estimateContextWindowTokens({ max_tokens: 64_000 }, comp)).not.toBe(
			74_000,
		);
	});

	test("fallback path on a text-only body is byte-identical to the old formula", () => {
		const body = {
			max_tokens: 8_192,
			messages: [
				{ role: "user", content: [{ type: "text", text: "y".repeat(50_000) }] },
				{ role: "assistant", content: "ok" },
			],
			tools: [{ name: "bash", input_schema: { type: "object" } }],
		};
		const old = Math.ceil(JSON.stringify(body).length / 3.0) + 8_192;
		expect(estimateRequestTokens(body)).toBe(old);
	});

	test("an attached screenshot no longer inflates the promotion estimate", () => {
		// Transport bytes used to push a screenshot session past the 100k
		// promotion threshold and buy the 2x 1h-cache-write premium.
		const body = {
			max_tokens: 0,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "look at this" },
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "A".repeat(1_900_000),
							},
						},
					],
				},
			],
		};
		expect(estimateRequestTokens(body)).toBeLessThan(10_000);
	});
});

describe("codexAccountFitsRequestUnmargined (last-resort, no margin)", () => {
	test("admits up to the FULL window (the margin band is re-admitted)", () => {
		const account = makeCodexAccount({}); // opus→gpt-5.5
		// In the (floor(272000*0.97)=263840, 272000] band: margined gate rejects,
		// unmargined admits.
		expect(codexAccountFitsRequest(account, "gpt-5.5", 270_000)).toBe(false);
		expect(codexAccountFitsRequestUnmargined(account, "gpt-5.5", 270_000)).toBe(
			true,
		);
		// Exactly at the window: admitted.
		expect(codexAccountFitsRequestUnmargined(account, "gpt-5.5", 272_000)).toBe(
			true,
		);
	});

	test("rejects beyond the full window", () => {
		const account = makeCodexAccount({});
		expect(codexAccountFitsRequestUnmargined(account, "gpt-5.5", 272_001)).toBe(
			false,
		);
	});

	test("unknown model → fits (no false exclusion), matching the margined gate", () => {
		const account = makeCodexAccount({});
		expect(
			codexAccountFitsRequestUnmargined(account, "gpt-5.2-codex", 9_999_999),
		).toBe(true);
	});

	test("respects the 128k spark window", () => {
		const account = makeCodexAccount({});
		expect(
			codexAccountFitsRequestUnmargined(
				account,
				"gpt-5.3-codex-spark",
				128_000,
			),
		).toBe(true);
		expect(
			codexAccountFitsRequestUnmargined(
				account,
				"gpt-5.3-codex-spark",
				128_001,
			),
		).toBe(false);
	});
});

describe("codex gates apply the dated-suffix window fallback", () => {
	test("margined gate resolves a dated target to its base window", () => {
		// Account maps opus → a dated variant of gpt-5.5 (272k window). The
		// gate must resolve it via resolveModelContextWindow, not treat it as an
		// unknown model (which would falsely "fit" any size).
		const account = makeCodexAccount({});
		// floor(272000 * 0.97) = 263840 is the margined bound.
		expect(
			codexAccountFitsRequest(account, "gpt-5.5-2026-01-01", 263_840),
		).toBe(true);
		expect(
			codexAccountFitsRequest(account, "gpt-5.5-2026-01-01", 263_841),
		).toBe(false);
	});

	test("unmargined gate resolves a dated target to its base window", () => {
		const account = makeCodexAccount({});
		expect(
			codexAccountFitsRequestUnmargined(account, "gpt-5.5-2026-01-01", 272_000),
		).toBe(true);
		expect(
			codexAccountFitsRequestUnmargined(account, "gpt-5.5-2026-01-01", 272_001),
		).toBe(false);
	});

	test("a non-date suffix stays unknown → fits (no false exclusion)", () => {
		const account = makeCodexAccount({});
		expect(codexAccountFitsRequest(account, "gpt-5.6-sol-foo", 9_999_999)).toBe(
			true,
		);
		expect(
			codexAccountFitsRequestUnmargined(account, "gpt-5.6-sol-foo", 9_999_999),
		).toBe(true);
	});
});

describe("resolved Codex target boundary", () => {
	test("SAFETY_MARGIN is 0.97", () => {
		expect(SAFETY_MARGIN).toBe(0.97);
	});

	test("boundary: exactly at floor(window * SAFETY_MARGIN) is accepted", () => {
		// gpt-5.3-codex-spark: 128K * 0.85 = 108800 exactly
		const account = makeCodexAccount({});
		const boundary = Math.floor(128_000 * SAFETY_MARGIN);
		expect(
			codexAccountFitsRequest(account, "gpt-5.3-codex-spark", boundary),
		).toBe(true);
		expect(
			codexAccountFitsRequest(account, "gpt-5.3-codex-spark", boundary + 1),
		).toBe(false);
	});
});

describe("claude-opus-5 routing", () => {
	test("stays capped at the Codex backend window despite a 1M source model", () => {
		// Opus 5 advertises a 1M context window, but the gate scores the model the
		// account will actually send. With a literal rule targeting gpt-5.5 the
		// bound is the CODEX backend window (272K), not the source model's.
		const account = makeCodexAccount({});
		const boundary = Math.floor(272_000 * SAFETY_MARGIN);
		expect(codexAccountFitsRequest(account, "gpt-5.5", boundary)).toBe(true);
		expect(codexAccountFitsRequest(account, "gpt-5.5", boundary + 1)).toBe(
			false,
		);
		expect(codexAccountFitsRequestUnmargined(account, "gpt-5.5", 272_000)).toBe(
			true,
		);
		expect(codexAccountFitsRequestUnmargined(account, "gpt-5.5", 272_001)).toBe(
			false,
		);
	});
});

describe("measureContentBlock (binary-payload aware block measurement)", () => {
	const jsonLen = (value: unknown) => JSON.stringify(value).length;

	test("base64 image: payload chars stripped from chars and reported", () => {
		const data = "A".repeat(50_000);
		const block = {
			type: "image",
			source: { type: "base64", media_type: "image/png", data },
		};
		const measured = measureContentBlock(block);
		expect(measured.imageCount).toBe(1);
		expect(measured.imagePayloadChars).toBe(50_000);
		expect(measured.documentPayloadChars).toBe(0);
		expect(measured.chars).toBe(jsonLen(block) - 50_000);
		// The envelope survives — only the payload is gone.
		expect(measured.chars).toBeGreaterThan(0);
		expect(measured.chars).toBeLessThan(200);
	});

	test("url image: counted, but carries no payload to strip", () => {
		const block = {
			type: "image",
			source: { type: "url", url: "https://example.test/a.png" },
		};
		const measured = measureContentBlock(block);
		expect(measured.imageCount).toBe(1);
		expect(measured.imagePayloadChars).toBe(0);
		expect(measured.chars).toBe(jsonLen(block));
	});

	test("image nested in a tool_result content array is recognised", () => {
		const data = "B".repeat(30_000);
		const block = {
			type: "tool_result",
			tool_use_id: "toolu_1",
			content: [
				{ type: "text", text: "screenshot captured" },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data },
				},
			],
		};
		const measured = measureContentBlock(block);
		expect(measured.imageCount).toBe(1);
		expect(measured.imagePayloadChars).toBe(30_000);
		expect(measured.chars).toBe(jsonLen(block) - 30_000);
	});

	test("base64 document payload is tallied separately from images", () => {
		const data = "C".repeat(10_000);
		const block = {
			type: "document",
			source: { type: "base64", media_type: "application/pdf", data },
		};
		const measured = measureContentBlock(block);
		expect(measured.imageCount).toBe(0);
		expect(measured.imagePayloadChars).toBe(0);
		expect(measured.documentPayloadChars).toBe(10_000);
		expect(measured.chars).toBe(jsonLen(block) - 10_000);
	});

	test("text-source document is real prompt text and keeps its full count", () => {
		const block = {
			type: "document",
			source: {
				type: "text",
				media_type: "text/plain",
				data: "D".repeat(5_000),
			},
		};
		const measured = measureContentBlock(block);
		expect(measured.documentPayloadChars).toBe(0);
		expect(measured.chars).toBe(jsonLen(block));
	});

	test("malformed image block (non-string data) falls back to the full length", () => {
		const block = {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: { oops: true } },
		};
		const measured = measureContentBlock(block);
		expect(measured.imageCount).toBe(0);
		expect(measured.imagePayloadChars).toBe(0);
		expect(measured.chars).toBe(jsonLen(block));
	});

	test("a plain text block is measured as JSON, with no tallies", () => {
		const block = { type: "text", text: "hello" };
		const measured = measureContentBlock(block);
		expect(measured).toEqual({
			chars: jsonLen(block),
			imageCount: 0,
			imagePayloadChars: 0,
			documentPayloadChars: 0,
		});
	});

	test("a payload's JSON escapes (MIME line breaks) are payload, not chars", () => {
		const data = `${"QUJD".repeat(19)}\n${"REVG".repeat(19)}\r\n`;
		const image = (payload: string) => ({
			type: "tool_result",
			content: [
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: payload },
				},
			],
		});
		const measured = measureContentBlock(image(data));
		expect(measured.imagePayloadChars).toBe(data.length);
		expect(measured.chars).toBe(jsonLen(image("")));
	});

	test("a tool_result nested in a tool_result is still recognised", () => {
		const data = "E".repeat(20_000);
		const block = {
			type: "tool_result",
			content: [
				{
					type: "tool_result",
					content: [
						{ type: "image", source: { type: "url", url: "https://x.test" } },
						{
							type: "document",
							source: { type: "base64", media_type: "application/pdf", data },
						},
					],
				},
			],
		};
		const measured = measureContentBlock(block);
		expect(measured).toEqual({
			chars: jsonLen(block) - data.length,
			imageCount: 1,
			imagePayloadChars: 0,
			documentPayloadChars: data.length,
		});
	});

	test("a block JSON.stringify cannot serialise measures 0 chars", () => {
		const block = {
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "QUJD" },
			extra: 1n,
		};
		expect(measureContentBlock(block).chars).toBe(0);
	});

	// The ingest walk runs this on every block of every request.
	test("never serialises a base64 payload", () => {
		const data = "F".repeat(100_000);
		const image = {
			type: "image",
			source: { type: "base64", media_type: "image/png", data },
		};
		const document = {
			type: "document",
			source: { type: "base64", media_type: "application/pdf", data },
		};
		const blocks = [
			image,
			document,
			{ type: "tool_result", content: [{ type: "text", text: "s" }, image] },
		];
		const stringify = spyOn(JSON, "stringify");
		try {
			for (const block of blocks) measureContentBlock(block);
			expect(stringify).toHaveBeenCalled();
			const longest = Math.max(
				...stringify.mock.results.map((r) =>
					typeof r.value === "string" ? r.value.length : 0,
				),
			);
			expect(longest).toBeLessThan(data.length);
		} finally {
			stringify.mockRestore();
		}
	});
});

describe("measureBodyForEstimate (semantic-position payload stripping)", () => {
	const jsonLen = (value: unknown) => JSON.stringify(value).length;

	test("a body with no messages array measures byte-identically to stringify", () => {
		const body = { model: "claude-opus-4-8", max_tokens: 64_000, system: "hi" };
		const measured = measureBodyForEstimate(body);
		expect(measured).toEqual({
			textChars: jsonLen(body),
			imageCount: 0,
			imagePayloadChars: 0,
			documentPayloadChars: 0,
		});
	});

	test("message image payloads are excluded from textChars", () => {
		const data = "A".repeat(100_000);
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "look" },
						{
							type: "image",
							source: { type: "base64", media_type: "image/png", data },
						},
					],
				},
			],
		};
		const measured = measureBodyForEstimate(body);
		expect(measured.imageCount).toBe(1);
		expect(measured.imagePayloadChars).toBe(100_000);
		expect(measured.textChars).toBe(jsonLen(body) - 100_000);
	});

	test("an image-shaped object inside tool_use.input is NOT stripped", () => {
		const data = "A".repeat(20_000);
		const body = {
			messages: [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "toolu_1",
							name: "write_file",
							input: {
								// Model-visible text that merely LOOKS like an image block.
								block: { type: "image", source: { type: "base64", data } },
							},
						},
					],
				},
			],
		};
		const measured = measureBodyForEstimate(body);
		expect(measured.imageCount).toBe(0);
		expect(measured.imagePayloadChars).toBe(0);
		expect(measured.textChars).toBe(jsonLen(body));
	});

	test("an image-shaped object inside a tool definition is NOT stripped", () => {
		const data = "A".repeat(20_000);
		const body = {
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			tools: [
				{
					name: "render",
					input_schema: {
						type: "object",
						properties: {
							example: { type: "image", source: { type: "base64", data } },
						},
					},
				},
			],
		};
		const measured = measureBodyForEstimate(body);
		expect(measured.imageCount).toBe(0);
		expect(measured.textChars).toBe(jsonLen(body));
	});

	test("measurement never mutates the measured body", () => {
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "A".repeat(1_000),
							},
						},
					],
				},
			],
		};
		const before = structuredClone(body);
		measureBodyForEstimate(body);
		expect(body).toEqual(before);
	});

	test("agrees with measureContentBlock on a payload's JSON escapes", () => {
		const withData = (data: string) => ({
			model: "m",
			messages: [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							content: [
								{
									type: "image",
									source: { type: "base64", media_type: "image/png", data },
								},
							],
						},
					],
				},
			],
		});
		const data = `${"QUJD".repeat(19)}\n${"REVG".repeat(19)}\r\n`;
		const measured = measureBodyForEstimate(withData(data));
		expect(measured.imagePayloadChars).toBe(data.length);
		expect(measured.textChars).toBe(jsonLen(withData("")));
	});

	test("never serialises a base64 payload", () => {
		const data = "F".repeat(100_000);
		const body = {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: { type: "base64", media_type: "image/png", data },
						},
					],
				},
			],
		};
		const stringify = spyOn(JSON, "stringify");
		try {
			measureBodyForEstimate(body);
			expect(stringify).toHaveBeenCalled();
			for (const result of stringify.mock.results)
				expect(String(result.value).length).toBeLessThan(data.length);
		} finally {
			stringify.mockRestore();
		}
	});

	test("a stringify failure still propagates", () => {
		expect(() => measureBodyForEstimate({ messages: [], extra: 1n })).toThrow();
		// The same through the stripped copy, which only a payload causes.
		expect(() =>
			measureBodyForEstimate({
				extra: 1n,
				messages: [
					{
						role: "user",
						content: [
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: "QQ==",
								},
								extra: 2n,
							},
						],
					},
				],
			}),
		).toThrow();
	});
});

describe("prototype-named models", () => {
	for (const model of ["__proto__", "constructor"]) {
		test(`returns no context capacity for ${model}, including dated variants`, () => {
			for (const name of [model, `${model}-2026-09-01`]) {
				expect(resolveModelContextWindow(name)).toBeUndefined();
				expect(resolveModelMaxContextWindow(name)).toBeUndefined();
			}
		});
	}
});
