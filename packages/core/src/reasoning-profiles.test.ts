import { expect, it } from "bun:test";
import type { AliasReasoningEffort } from "@clankermux/types";
import {
	ALIAS_ADVERTISED_EFFORTS,
	aliasEffortClampsToClaudeFamily,
	aliasEffortReachesProvider,
	clampEffortToModel,
	claudeModelTakesEffort,
	getAliasReasoningEfforts,
	resolveTargetReasoningProfile,
} from "./reasoning-profiles";

it("requires matching adapter and model families", () => {
	expect(getAliasReasoningEfforts("gpt-6-astra", "codex")).toEqual([
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	for (const model of [
		"gpt-6.3-astra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.1-sol",
		"gpt-6-sol",
		"gpt-6-luna",
	])
		expect(getAliasReasoningEfforts(model, "codex")).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	expect(getAliasReasoningEfforts("gpt-5.4-mini", "openai-compatible")).toEqual(
		["low", "medium"],
	);
	for (const provider of ["unknown", "qwen", "zai", "ollama", "anthropic"])
		expect(getAliasReasoningEfforts("gpt-6-astra", provider)).toBeNull();
	expect(getAliasReasoningEfforts("mystery", "codex")).toBeNull();
	expect(resolveTargetReasoningProfile("gpt-6-astra", "unknown").status).toBe(
		"unknown",
	);
});
it("knows which Claude models take an effort: Opus 4.5, and 4.6 on", () => {
	for (const model of [
		"claude-opus-4-5",
		"claude-opus-4-5-20251101",
		"claude-opus-4-6",
		"claude-sonnet-4-6",
		"claude-opus-4-8",
		"claude-opus-5",
		"claude-opus-5-5",
		"claude-opus-5-5[1m]",
		"claude-fable-5-1",
		"claude-mythos-5",
		"claude-sonnet-5",
		"claude-sonnet-5-20260101",
		"claude-haiku-5",
		"anthropic/claude-opus-5-5",
	])
		expect([model, claudeModelTakesEffort(model)]).toEqual([model, true]);
	for (const model of [
		"claude-haiku-4-5",
		"claude-sonnet-4-5",
		"claude-sonnet-4-5-20250929",
		"claude-opus-4-1",
		"claude-opus-4-1-latest",
		"claude-opus-4",
		"claude-3-5-haiku-20241022",
		"claude-3-7-sonnet-20250219",
		"claude-3-opus-20240229",
		// Outside the measured 1M set a suffixed id is a literal of its own.
		"claude-opus-5[1m]",
		"opus",
		"gpt-6-astra",
	])
		expect([model, claudeModelTakesEffort(model)]).toEqual([model, false]);
});
it("profiles Claude models that take an effort on every official Anthropic provider", () => {
	const full: AliasReasoningEffort[] = [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	];
	for (const provider of ["anthropic", "claude-oauth", "claude-console-api"]) {
		for (const model of [
			"claude-opus-5-5",
			"claude-fable-5-1",
			"claude-sonnet-5",
			"claude-opus-4-8",
			"claude-opus-4-5",
			"claude-sonnet-4-6",
			"claude-mythos-5",
			"claude-haiku-5-5",
			"anthropic/claude-opus-5-5",
		])
			expect(resolveTargetReasoningProfile(model, provider)).toEqual({
				status: "known",
				efforts: full,
			});
		for (const model of [
			"claude-haiku-4-5",
			"claude-3-5-haiku-20241022",
			"claude-sonnet-4-5-20250929",
			"claude-opus-4-1-latest",
		])
			expect(getAliasReasoningEfforts(model, provider)).toBeNull();
	}
});
it("profiles a Claude model only on an official Anthropic provider", () => {
	for (const provider of [
		"anthropic-compatible",
		"openrouter",
		"zai",
		"codex",
		"openai-compatible",
	])
		expect(getAliasReasoningEfforts("claude-opus-5-5", provider)).toBeNull();
	// Not a Claude model id, though it names a family.
	for (const model of ["opus", "gpt-opus-5", "claude-gpt-6-astra"])
		expect(getAliasReasoningEfforts(model, "anthropic")).toBeNull();
});
it("profiles GPT-5.6 with what the backend accepts, not the catalogue's max", () => {
	// The 5.x backend rejects `max` (backend-params.ts), so the published list
	// stops where the request path clamps.
	for (const model of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"])
		expect(getAliasReasoningEfforts(model, "codex")).toEqual([
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
		]);
});
it("advertises one fixed range for every alias", () => {
	expect([...ALIAS_ADVERTISED_EFFORTS]).toEqual([
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
});
it("forwards an alias effort only to providers that handle it", () => {
	for (const provider of [
		"codex",
		"anthropic",
		"claude-console-api",
		"zai",
		"devin",
	])
		expect(aliasEffortReachesProvider(provider)).toBe(true);
	// Their converter reads only `reasoning.effort`, so an alias request's
	// `output_config.effort` would be dropped without a word.
	for (const provider of [
		"openai-compatible",
		"qwen",
		"kilo",
		"openrouter",
		"ollama",
		"minimax",
		"mimo",
		"grok-subscription",
		"anthropic-compatible",
	])
		expect(aliasEffortReachesProvider(provider)).toBe(false);
});
it("clamps an alias effort to the Claude family only on Claude providers", () => {
	for (const provider of ["anthropic", "claude-console-api"])
		expect(aliasEffortClampsToClaudeFamily(provider)).toBe(true);
	for (const provider of ["anthropic-compatible", "zai", "codex", "devin"])
		expect(aliasEffortClampsToClaudeFamily(provider)).toBe(false);
});
it("clamps an effort to the nearest level the model accepts at or below it", () => {
	expect(clampEffortToModel("claude-haiku-5-5", "max")).toBe("max");
	expect(clampEffortToModel("claude-haiku-5-5", "minimal")).toBe("low");
	expect(clampEffortToModel("claude-opus-4-8", "max")).toBe("max");
	expect(clampEffortToModel("claude-sonnet-5", "max")).toBe("max");
	expect(clampEffortToModel("claude-sonnet-5", "minimal")).toBe("low");
	// Below the lowest listed level: the lowest one.
	expect(clampEffortToModel("claude-opus-4-8", "minimal")).toBe("low");
	// Unknown model or a value outside the vocabulary: unchanged.
	expect(clampEffortToModel("primary-model", "max")).toBe("max");
	expect(clampEffortToModel("claude-haiku-5-5", "ultra")).toBe("ultra");
});
it("retains the original verified GPT-5.5 profile", () => {
	expect(getAliasReasoningEfforts("gpt-5.5", "codex")).toEqual([
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
	]);
	expect(getAliasReasoningEfforts("gpt-5.5-future", "codex")).toBeNull();
});
it("preserves narrow profiles on dated variants", () => {
	expect(getAliasReasoningEfforts("gpt-5.4-mini-2026-09-01", "codex")).toEqual([
		"low",
		"medium",
	]);
});
