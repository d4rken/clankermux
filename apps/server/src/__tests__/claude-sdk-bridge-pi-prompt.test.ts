/**
 * pi's system prompt through the public /wire/openai endpoints to the options
 * Claude Code starts with. pi sends its prompt as one leading instruction
 * message; the Responses and Chat adapters turn it into the Messages
 * `system`, and the bridge strips pi's head. The cases assert the exact
 * `append`, so an adapter that trimmed or rewrapped the text would fail here
 * rather than shift what is forwarded. The last block is another client's
 * prompt on /wire/anthropic, which the bridge appends whole or drops.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_PI_PROMPT_VERSIONS } from "@clankermux/types";
import {
	resultMessage,
	streamedMessage,
} from "../../../../packages/claude-sdk-bridge/src/__tests__/fixtures/fake-sdk";
import { startMockUpstream } from "../../../../packages/claude-sdk-bridge/src/__tests__/fixtures/mock-upstream";
import {
	expectedAppend,
	loadPiPromptFixture,
	type PiPromptFixture,
} from "../../../../packages/claude-sdk-bridge/src/__tests__/fixtures/pi-prompt-fixtures";
import { fakeQueryFn } from "./fixtures/scripted-claude-code";
import { type Gateway, startGateway } from "./fixtures/sdk-bridge-gateway";

const MODEL = "claude-sonnet-5";
/** pi 0.87's user agent through its clankermux provider, as recorded live. */
const PI_USER_AGENT = "pi (linux 6.12.101+deb13-amd64; x64)";
/** Detailed client identity per layout (pi-ai `formatUserAgent` of 1.5.2 and 1.8.0). */
const PI_IDENTITY_USER_AGENTS: Partial<Record<string, string>> = {
	"1.5": "pi/1.5.2 (linux; node/v24.3.0; x64)",
	"1.8": "pi/1.8.0 (linux; node/v24.3.0; x64)",
};
/** Layouts whose fixtures still model claude-context's retired section hook. */
const SECTION_HOOK_LAYOUTS = ["0.87", "0.99", "1.0", "1.2"];

const mock = startMockUpstream();
afterAll(() => mock.stop());

type Endpoint = "responses" | "chat";

interface Harness {
	gw: Gateway;
	sdk: ReturnType<typeof fakeQueryFn>;
	root: string;
}

let current: Harness | null = null;
afterEach(async () => {
	if (!current) return;
	const { gw, root } = current;
	current = null;
	await gw.stop();
	expect(gw.blockedEgress.filter((h) => /anthropic|claude/i.test(h))).toEqual(
		[],
	);
	rmSync(root, { recursive: true, force: true });
});

async function harness(): Promise<Harness> {
	const sdk = fakeQueryFn();
	const root = mkdtempSync(join(tmpdir(), "cmx-bridge-pi-prompt-"));
	const n = crypto.randomUUID().slice(0, 8);
	const gw = await startGateway({
		root,
		upstreamUrl: mock.url,
		accounts: [
			{
				id: `acct-a-${n}`,
				name: `claude-a-${n}`,
				token: `sk-ant-oat01-ACCT-A-${n}`,
			},
		],
		models: [MODEL],
		bridge: {
			queryFn: sdk.fn,
			claudeExecutablePath: "/opt/fake/claude",
			timing: {
				headHoldMs: 2_000,
				pingIntervalMs: 500,
				settleWaitMs: 500,
				idleTimeoutMs: 20_000,
				exitGraceMs: 50,
			},
		},
	});
	current = { gw, sdk, root };
	return current;
}

/**
 * The request pi makes: its prompt as one leading instruction message. pi's
 * clankermux provider has no mid-conversation system messages, so pi-ai
 * collapses every system message into that one before sending.
 */
function send(
	gw: Gateway,
	endpoint: Endpoint,
	f: PiPromptFixture,
	headers: Record<string, string> = { "x-clankermux-pi-prompt": "0.87" },
): Promise<Response> {
	const history =
		endpoint === "chat"
			? [
					{ role: "system", content: f.system },
					{ role: "user", content: "hello" },
				]
			: [
					{ type: "message", role: "developer", content: f.system },
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "hello" }],
					},
				];
	return fetch(
		`${gw.url}/wire/openai/v1/${endpoint === "chat" ? "chat/completions" : "responses"}`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${gw.apiKey}`,
				"content-type": "application/json",
				"user-agent": PI_USER_AGENT,
				...headers,
			},
			body: JSON.stringify({
				model: MODEL,
				stream: false,
				...(endpoint === "chat" ? { messages: history } : { input: history }),
			}),
		},
	);
}

const byName = (name: string, version = "0.87"): PiPromptFixture =>
	loadPiPromptFixture(version, name);

async function turnRow(gw: Gateway) {
	const [row] = await gw.query<{
		status: string;
		system_prompt_policy: string;
		system_prompt_detail: string | null;
	}>(
		"SELECT status, system_prompt_policy, system_prompt_detail FROM sdk_bridge_turns",
	);
	return row;
}

for (const endpoint of ["responses", "chat"] as const)
	describe(`pi's system prompt at /wire/openai ${endpoint}`, () => {
		for (const version of SUPPORTED_PI_PROMPT_VERSIONS)
			for (const name of [
				"stock-all",
				"context-verbatim",
				"subagent-persona",
				"subagent-append",
				"forced-prompt",
				"stock-extension-section",
				"forced-claude-context",
				"forced-claude-context-and-agents",
				...(SECTION_HOOK_LAYOUTS.includes(version)
					? ["claude-context-section"]
					: []),
				"herdr-child",
				"collapsed-tools-change",
				"collapsed-section-update",
				"collapsed-extension-section-update",
			])
				it(`pi ${version} ${name}: Claude Code starts with pi's prompt minus its head appended, byte for byte`, async () => {
					const h = await harness();
					const f = byName(name, version);
					const pending = send(h.gw, endpoint, f, {
						"x-clankermux-pi-prompt": version,
						...(PI_IDENTITY_USER_AGENTS[version]
							? { "user-agent": PI_IDENTITY_USER_AGENTS[version] }
							: {}),
					});
					const query = await h.sdk.next();
					expect(query.options.systemPrompt).toEqual({
						type: "preset",
						preset: "claude_code",
						append: expectedAppend(f) as string,
						snapshot: false,
					});
					query.emit(
						...streamedMessage([{ type: "text", text: "ok" }]),
						resultMessage(),
					);
					query.end();
					expect((await pending).status).toBe(200);
					const row = await turnRow(h.gw);
					expect(row?.system_prompt_policy).toBe("pi-head-v1");
					expect(JSON.parse(row?.system_prompt_detail ?? "null")).toMatchObject(
						{ outcome: "forwarded", version },
					);
				});

		it("refuses a pi turn without the layout header with a named 400", async () => {
			const h = await harness();
			const f = byName("stock-all");
			const response = await send(h.gw, endpoint, f, {});
			expect(response.status).toBe(400);
			const body = (await response.json()) as {
				error: { type: string; code: string; message: string };
			};
			expect(body.error).toMatchObject({
				type: "invalid_request_error",
				code: "sdk_bridge_prompt_unsupported",
			});
			expect(body.error.message).toContain("x-clankermux-pi-prompt");
			expect(h.sdk.queries).toEqual([]);
			const row = await turnRow(h.gw);
			expect(row).toMatchObject({
				status: "rejected",
				system_prompt_policy: "pi-head-v1",
			});
			expect(JSON.parse(row?.system_prompt_detail ?? "null")).toMatchObject({
				outcome: "refused",
				reason: "missing_version",
				promptLength: f.system.length,
			});
			expect(row?.system_prompt_detail).not.toContain("expert coding");
		});

		for (const version of [
			"1.3.0",
			"v1.3",
			"1.3, 1.2",
			"1.4",
			"1.1",
			"1.5.2",
			"1.6",
			"1.8.0",
		])
			it(`refuses layout header ${version} before starting the SDK`, async () => {
				const h = await harness();
				const response = await send(h.gw, endpoint, byName("stock-all"), {
					"x-clankermux-pi-prompt": version,
				});
				expect(response.status).toBe(400);
				expect(
					((await response.json()) as { error: { code: string } }).error.code,
				).toBe("sdk_bridge_prompt_unsupported");
				expect(h.sdk.queries).toEqual([]);
			});

		it("refuses a malformed pi prompt with its code", async () => {
			const h = await harness();
			const response = await send(
				h.gw,
				endpoint,
				byName("context-closes-docs"),
			);
			expect(response.status).toBe(400);
			expect(
				((await response.json()) as { error: { code: string } }).error.code,
			).toBe("sdk_bridge_prompt_malformed");
			expect(h.sdk.queries).toEqual([]);
		});
	});

describe("another client's system prompt on a key declaring no agent", () => {
	const SYSTEM = "You write release notes.\n\nAnswer in German.";

	async function messages(userAgent: string) {
		const h = await harness();
		const pending = fetch(`${h.gw.url}/wire/anthropic/v1/messages`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${h.gw.apiKey}`,
				"content-type": "application/json",
				"user-agent": userAgent,
			},
			body: JSON.stringify({
				model: MODEL,
				max_tokens: 64,
				system: SYSTEM,
				messages: [{ role: "user", content: "hello" }],
			}),
		});
		const query = await h.sdk.next();
		const systemPrompt = query.options.systemPrompt;
		query.emit(
			...streamedMessage([{ type: "text", text: "ok" }]),
			resultMessage(),
		);
		query.end();
		expect((await pending).status).toBe(200);
		return { systemPrompt, row: await turnRow(h.gw) };
	}

	for (const userAgent of ["curl/8.5.0", "Go-http-client/2.0"])
		it(`is appended for ${userAgent}`, async () => {
			const { systemPrompt, row } = await messages(userAgent);
			expect(systemPrompt).toEqual({
				type: "preset",
				preset: "claude_code",
				append: SYSTEM,
				snapshot: false,
			});
			expect(row?.system_prompt_policy).toBe("append-v1");
			expect(JSON.parse(row?.system_prompt_detail ?? "null")).toEqual({
				outcome: "appended",
				bytes: SYSTEM.length,
			});
		});

	it("is dropped for a known agent harness", async () => {
		const { systemPrompt, row } = await messages("opencode/1.14.0");
		expect(systemPrompt).toEqual({
			type: "preset",
			preset: "claude_code",
			snapshot: false,
		});
		expect(row?.system_prompt_policy).toBe("drop");
	});
});
