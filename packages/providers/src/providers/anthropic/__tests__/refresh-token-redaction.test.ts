// Guards against a credential leak: the OAuth token-refresh path must never
// pass any part of a refresh token to the logger, not even a truncated preview,
// because journald is persistent. See
// packages/providers/src/providers/anthropic/provider.ts.
//
// We spy on the Logger methods directly and capture every argument they're
// called with — regardless of the configured log level or test ordering — so
// the guard holds even when the module-level logger was constructed at INFO by
// an earlier test file. (Asserting via `logBus` would be level-gated and go
// vacuously silent in that case.)
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Logger } from "@clankermux/logger";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import type { Account } from "@clankermux/types";
import { AnthropicProvider } from "../provider";

const SECRET =
	"sk-ant-ort01-THISISAVERYLONGSECRETREFRESHTOKENVALUE-0123456789abcdefABCDEF";

function makeAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		id: "test-id",
		name: "test-anthropic-account",
		provider: "claude-oauth",
		refresh_token: SECRET,
		access_token: "test-access-token",
		created_at: Date.now(),
		...overrides,
	});
}

describe("AnthropicProvider.refreshToken — refresh-token redaction", () => {
	const origFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = origFetch;
	});

	it("never passes any part of the refresh_token to the logger during a successful refresh", async () => {
		const logged: string[] = [];
		const levels = ["debug", "info", "warn", "error"] as const;
		const spies = levels.map((level) =>
			spyOn(Logger.prototype, level).mockImplementation(
				(message: string, data?: unknown) => {
					logged.push(
						`${message} ${data === undefined ? "" : JSON.stringify(data)}`,
					);
				},
			),
		);

		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					access_token: "new-access-token",
					expires_in: 3600,
					refresh_token: "sk-ant-ort01-NEWLY-ROTATED-REFRESH-TOKEN",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			)) as unknown as typeof fetch;

		try {
			await new AnthropicProvider().refreshToken(makeAccount(), "client-id");
		} finally {
			for (const spy of spies) spy.mockRestore();
		}

		const all = logged.join("\n");

		// Sanity: the refresh path did log (so the guard below isn't vacuous).
		expect(all).toContain("Token refresh attempt");
		expect(all).toContain(`"refreshTokenLength":${SECRET.length}`);

		// The actual guard: no fragment of either token past the public
		// `sk-ant-ort01-` prefix reaches the logger.
		expect(all).not.toContain("THISISAVERY");
		expect(all).not.toContain("NEWLY-ROTATED");
	});
});
