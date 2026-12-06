import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLAUDE_CODE_VERSION } from "../claude-code-version";

function installedSdkManifest(): {
	version: string;
	claudeCodeVersion: string;
} {
	const entry = Bun.resolveSync(
		"@anthropic-ai/claude-agent-sdk",
		import.meta.dir,
	);
	return JSON.parse(
		readFileSync(join(dirname(entry), "package.json"), "utf8"),
	) as { version: string; claudeCodeVersion: string };
}

describe("CLAUDE_CODE_VERSION", () => {
	it("is the Claude Code version the installed Agent SDK bundles", () => {
		expect(CLAUDE_CODE_VERSION).toBe(installedSdkManifest().claudeCodeVersion);
	});

	it("matches the SDK pin in package.json", () => {
		const pkg = JSON.parse(
			readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"),
		) as { dependencies: Record<string, string> };
		expect(pkg.dependencies["@anthropic-ai/claude-agent-sdk"]).toBe(
			installedSdkManifest().version,
		);
	});
});
