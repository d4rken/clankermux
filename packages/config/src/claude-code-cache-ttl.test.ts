/*
 * Copyright (c) 2026 Gili Tzabari. All rights reserved.
 *
 * Licensed under the CAT Commercial License.
 * See LICENSE.md in the project root for license terms.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "./index";

function makeConfig(fileContents?: Record<string, unknown>): {
	config: Config;
	path: string;
	cleanup: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), "clankermux-config-"));
	const path = join(dir, "config.json");
	if (fileContents) writeFileSync(path, JSON.stringify(fileContents));
	return {
		config: new Config(path),
		path,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

describe("claude_code_cache_ttl_1h", () => {
	it("defaults to off", () => {
		const { config, cleanup } = makeConfig();
		try {
			expect(config.getClaudeCodeCacheTtl1h()).toBe(false);
			expect(config.getAllSettings().claude_code_cache_ttl_1h).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("honours a boolean file value", () => {
		for (const value of [true, false]) {
			const { config, cleanup } = makeConfig({
				claude_code_cache_ttl_1h: value,
			});
			try {
				expect(config.getClaudeCodeCacheTtl1h()).toBe(value);
				expect(config.getAllSettings().claude_code_cache_ttl_1h).toBe(value);
			} finally {
				cleanup();
			}
		}
	});

	it("ignores a non-boolean file value", () => {
		for (const value of ["true", 1, null, { on: true }]) {
			const { config, cleanup } = makeConfig({
				claude_code_cache_ttl_1h: value,
			});
			try {
				expect(config.getClaudeCodeCacheTtl1h()).toBe(false);
			} finally {
				cleanup();
			}
		}
	});

	it("persists the setter across a reload", () => {
		const { config, path, cleanup } = makeConfig();
		try {
			config.setClaudeCodeCacheTtl1h(true);
			expect(config.getClaudeCodeCacheTtl1h()).toBe(true);
			expect(new Config(path).getClaudeCodeCacheTtl1h()).toBe(true);

			config.setClaudeCodeCacheTtl1h(false);
			expect(new Config(path).getClaudeCodeCacheTtl1h()).toBe(false);
		} finally {
			cleanup();
		}
	});

	it("leaves cache warming off", () => {
		const { config, cleanup } = makeConfig();
		try {
			config.setClaudeCodeCacheTtl1h(true);
			expect(config.getCacheWarmingMode()).toBe("off");
		} finally {
			cleanup();
		}
	});
});
