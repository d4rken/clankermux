/**
 * `/api/config/claude-code-cache-ttl` — the 1-hour cache switch for Claude Code
 * main turns, read and written through a real `Config` on a temp file.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "@clankermux/config";
import { createConfigHandlers } from "../config";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(): {
	config: Config;
	path: string;
	handlers: ReturnType<typeof createConfigHandlers>;
} {
	const dir = mkdtempSync(join(tmpdir(), "clankermux-cache-ttl-api-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "config.json");
	const config = new Config(path);
	const handlers = createConfigHandlers(config, {
		port: 8080,
		tlsEnabled: false,
	});
	return { config, path, handlers };
}

function postRaw(
	handlers: ReturnType<typeof createConfigHandlers>,
	body: string,
): Promise<Response> {
	return handlers.setClaudeCodeCacheTtl(
		new Request("http://localhost/api/config/claude-code-cache-ttl", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
		}),
	);
}

describe("claude-code-cache-ttl settings", () => {
	it("reports off by default", async () => {
		const { handlers } = setup();

		const response = handlers.getClaudeCodeCacheTtl();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ enabled: false });
	});

	it("turns on, answers the stored value, and persists it", async () => {
		const { config, path, handlers } = setup();

		const response = await postRaw(handlers, JSON.stringify({ enabled: true }));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ enabled: true });
		expect(await handlers.getClaudeCodeCacheTtl().json()).toEqual({
			enabled: true,
		});
		expect(config.getClaudeCodeCacheTtl1h()).toBe(true);
		expect(new Config(path).getClaudeCodeCacheTtl1h()).toBe(true);
	});

	it("turns back off", async () => {
		const { path, handlers } = setup();
		await postRaw(handlers, JSON.stringify({ enabled: true }));

		const response = await postRaw(
			handlers,
			JSON.stringify({ enabled: false }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ enabled: false });
		expect(new Config(path).getClaudeCodeCacheTtl1h()).toBe(false);
	});

	it("ignores extra properties", async () => {
		const { config, handlers } = setup();

		const response = await postRaw(
			handlers,
			JSON.stringify({ enabled: true, ttl: "5m" }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ enabled: true });
		expect(config.getClaudeCodeCacheTtl1h()).toBe(true);
	});

	const invalidBodies: Array<[string, string]> = [
		["malformed JSON", "{enabled: true"],
		["an empty body", ""],
		["null", "null"],
		["an array", "[true]"],
		["a scalar", "true"],
		["a missing enabled", JSON.stringify({ on: true })],
		["a string enabled", JSON.stringify({ enabled: "true" })],
		["a numeric enabled", JSON.stringify({ enabled: 1 })],
		["a null enabled", JSON.stringify({ enabled: null })],
	];

	for (const [label, body] of invalidBodies) {
		it(`rejects ${label} with 400 and leaves the setting unchanged`, async () => {
			for (const initial of [false, true]) {
				const { config, path, handlers } = setup();
				config.setClaudeCodeCacheTtl1h(initial);

				const response = await postRaw(handlers, body);

				expect(response.status).toBe(400);
				expect(config.getClaudeCodeCacheTtl1h()).toBe(initial);
				expect(new Config(path).getClaudeCodeCacheTtl1h()).toBe(initial);
			}
		});
	}
});
