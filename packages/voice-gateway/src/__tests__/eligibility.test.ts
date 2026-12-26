import { describe, expect, it } from "bun:test";
import { selectVoiceAccount, type VoiceCandidate } from "../eligibility";

function candidate(
	accountId: string,
	overrides: Partial<VoiceCandidate> = {},
): VoiceCandidate {
	return {
		accountId,
		accountName: `name-${accountId}`,
		provider: "codex",
		voiceEnabled: true,
		available: true,
		ceilingHeld: false,
		weeklyUsedPct: 50,
		...overrides,
	};
}

const none = new Set<string>();

describe("selectVoiceAccount", () => {
	it("takes the lowest weekly utilisation, unknown last", () => {
		expect(
			selectVoiceAccount(
				[
					candidate("a", { weeklyUsedPct: 40 }),
					candidate("b", { weeklyUsedPct: 12 }),
					candidate("c", { weeklyUsedPct: null }),
				],
				{ exclude: none },
			),
		).toEqual({ accountId: "b", accountName: "name-b" });
		expect(
			selectVoiceAccount([candidate("c", { weeklyUsedPct: null })], {
				exclude: none,
			}),
		).toEqual({ accountId: "c", accountName: "name-c" });
	});

	it("prefers the key's previous account while it is eligible", () => {
		const pool = [
			candidate("a", { weeklyUsedPct: 90 }),
			candidate("b", { weeklyUsedPct: 10 }),
		];
		expect(
			selectVoiceAccount(pool, { exclude: none, preferAccountId: "a" }),
		).toMatchObject({ accountId: "a" });
		expect(
			selectVoiceAccount(pool, {
				exclude: new Set(["a"]),
				preferAccountId: "a",
			}),
		).toMatchObject({ accountId: "b" });
	});

	it("only considers codex accounts enabled for voice", () => {
		expect(
			selectVoiceAccount(
				[
					candidate("a", { provider: "anthropic" }),
					candidate("b", { voiceEnabled: false }),
				],
				{ exclude: none },
			),
		).toEqual({ error: "no_voice_accounts" });
		expect(selectVoiceAccount([], { exclude: none })).toEqual({
			error: "no_voice_accounts",
		});
	});

	it("answers no_capacity when every enabled account is busy or unusable", () => {
		expect(
			selectVoiceAccount(
				[
					candidate("a"),
					candidate("b", { available: false }),
					candidate("c", { ceilingHeld: true }),
				],
				{ exclude: new Set(["a"]) },
			),
		).toEqual({ error: "no_capacity", retryAfterS: 60 });
	});

	it("honours a key pinned to one account", () => {
		const pool = [
			candidate("a", { weeklyUsedPct: 1 }),
			candidate("b", { weeklyUsedPct: 99 }),
		];
		expect(
			selectVoiceAccount(pool, { exclude: none, pinnedAccountId: "b" }),
		).toMatchObject({ accountId: "b" });
		expect(
			selectVoiceAccount(pool, { exclude: none, pinnedAccountId: "zzz" }),
		).toEqual({ error: "no_voice_accounts" });
	});
});
