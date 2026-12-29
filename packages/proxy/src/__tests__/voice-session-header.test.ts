import { describe, expect, it } from "bun:test";
import {
	extractVoiceSessionId,
	VOICE_SESSION_HEADER,
	VOICE_SESSION_ID_MAX_CHARS,
	validateVoiceSessionId,
} from "../voice-session-header";

describe("validateVoiceSessionId", () => {
	it("accepts a gateway-minted id unchanged", () => {
		expect(validateVoiceSessionId("vs_0123456789abcdefghjkmnpqrs")).toBe(
			"vs_0123456789abcdefghjkmnpqrs",
		);
	});

	it("accepts the url-safe alphabet up to the length bound", () => {
		const max = `vs_${"Az09-_".repeat(20)}`.slice(
			0,
			VOICE_SESSION_ID_MAX_CHARS,
		);
		expect(max).toHaveLength(VOICE_SESSION_ID_MAX_CHARS);
		expect(validateVoiceSessionId(max)).toBe(max);
	});

	it("refuses one past the length bound instead of truncating it", () => {
		const over = `vs_${"a".repeat(VOICE_SESSION_ID_MAX_CHARS - 2)}`;
		expect(over).toHaveLength(VOICE_SESSION_ID_MAX_CHARS + 1);
		expect(validateVoiceSessionId(over)).toBeNull();
	});

	it("refuses a missing prefix, a bare prefix and other characters", () => {
		for (const bad of [
			"abc",
			"VS_abc",
			"vs_",
			"vs_a b",
			"vs_a.b",
			"vs_a/b",
			"vs_café",
			" vs_abc",
			"",
		]) {
			expect(validateVoiceSessionId(bad)).toBeNull();
		}
		expect(validateVoiceSessionId(undefined)).toBeNull();
		expect(validateVoiceSessionId(null)).toBeNull();
	});
});

describe("extractVoiceSessionId", () => {
	it("reads the header case-insensitively", () => {
		expect(
			extractVoiceSessionId({
				"content-type": "application/json",
				"X-ClankerMux-Voice-Session": "vs_abc",
			}),
		).toBe("vs_abc");
		expect(extractVoiceSessionId({ [VOICE_SESSION_HEADER]: "vs_abc" })).toBe(
			"vs_abc",
		);
	});

	it("returns null when absent or invalid", () => {
		expect(extractVoiceSessionId({ "content-type": "text/plain" })).toBeNull();
		expect(
			extractVoiceSessionId({ [VOICE_SESSION_HEADER]: "nope" }),
		).toBeNull();
	});
});
