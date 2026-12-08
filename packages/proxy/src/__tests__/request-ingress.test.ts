/**
 * Unit tests for `ingestProxyRequest` — the request-ingest prologue extracted
 * from handleProxy. These call the function directly (no routing, no upstream)
 * and assert the EXACT values it hands back, so the contract of every returned
 * field is pinned independently of the proxy pipeline that consumes it.
 */

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import * as core from "@clankermux/core";
import {
	GATE_CHARS_PER_TOKEN,
	GATE_OUTPUT_RESERVE_CAP,
	NETWORK,
} from "@clankermux/core";
import {
	getChatContext,
	getNativeResponsesMetaContext,
	getSdkBridgeInnerMetaContext,
	setChatContext,
	setNativeResponsesRequestContext,
	setSdkBridgeInnerRequestContext,
} from "@clankermux/types";
import type { ProxyContext } from "../handlers";
import {
	hashCreditToken,
	refusalFallbackRegistry,
} from "../refusal-fallback-registry";
import { ingestProxyRequest } from "../request-ingress";
import { sessionProjectCache } from "../session-project-cache";
import { sessionPromotionTracker } from "../session-promotion";

const MODEL = "claude-sonnet-4-5";

let idCounter = 0;
function uniqueId(prefix: string): string {
	idCounter++;
	return `${prefix}-${idCounter}`;
}

interface CtxOptions {
	canHandle?: (path: string) => boolean;
	cacheWarmingEnabled?: boolean;
	cacheWarmingMinTokens?: number;
	timeout?: (req: unknown, seconds: unknown) => void;
	withServer?: boolean;
}

/**
 * Minimal ProxyContext: the prologue only reads `provider.canHandle`, the two
 * cache-warming config getters, and the optional `server.timeout`.
 */
function makeCtx(options: CtxOptions = {}): ProxyContext {
	return {
		provider: {
			name: "anthropic",
			canHandle: options.canHandle ?? (() => true),
		} as never,
		config: {
			getCacheWarmingEnabled: () => options.cacheWarmingEnabled === true,
			getCacheWarmingMinTokens: () => options.cacheWarmingMinTokens ?? 100_000,
		} as never,
		server:
			options.withServer === false
				? undefined
				: ({ timeout: mock(options.timeout ?? (() => {})) } as never),
		// Required by `ProxyContext`; the prologue reads none of them.
		strategy: {} as never,
		dbOps: {} as never,
		runtime: {} as never,
		refreshInFlight: new Map<string, Promise<string>>(),
		asyncWriter: {} as never,
		requestRecorder: {} as never,
	} as ProxyContext;
}

function serverTimeoutMock(ctx: ProxyContext): ReturnType<typeof mock> {
	return (ctx.server as unknown as { timeout: ReturnType<typeof mock> })
		.timeout;
}

function jsonRequest(
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
): Request {
	return new Request(`https://proxy.local${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

function urlFor(path: string): URL {
	return new URL(`https://proxy.local${path}`);
}

function resetSingletons(): void {
	refusalFallbackRegistry.reset();
	sessionPromotionTracker.setMode("off");
	sessionPromotionTracker.clear();
	sessionProjectCache.clear();
}

describe("ingestProxyRequest", () => {
	beforeEach(resetSingletons);
	afterEach(resetSingletons);

	describe("§0 internal-endpoint short-circuit", () => {
		for (const path of [
			"/api/event_logging/batch",
			"/api/system/package-manager",
		]) {
			it(`answers ${path} with a 200 {success:true} response result`, async () => {
				const result = await ingestProxyRequest(
					jsonRequest(path, { events: [] }),
					urlFor(path),
					makeCtx(),
					null,
					false,
				);

				expect(result.kind).toBe("response");
				if (result.kind !== "response") throw new Error("unreachable");
				expect(result.response.status).toBe(200);
				expect(result.response.headers.get("Content-Type")).toBe(
					"application/json",
				);
				expect(await result.response.json()).toEqual({ success: true });
			});
		}
	});

	describe("§3a /v1/messages validation", () => {
		it("returns the exact 400 invalid_request_error body for a body without messages", async () => {
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", {
					model: MODEL,
					event_type: "tengu_api_query",
					event_data: { event_name: "startup" },
				}),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			expect(result.kind).toBe("response");
			if (result.kind !== "response") throw new Error("unreachable");
			expect(result.response.status).toBe(400);
			expect(result.response.headers.get("Content-Type")).toBe(
				"application/json",
			);
			expect(await result.response.json()).toEqual({
				type: "error",
				error: {
					type: "invalid_request_error",
					message:
						"messages: Field required for /v1/messages endpoint. Internal events should not be proxied.",
				},
			});
		});
	});

	describe("the returned context", () => {
		const SYSTEM_TEXT = "Primary working directory: /home/tester/ingressproj";
		const USER_TEXT = "hello there";
		const MAX_TOKENS = 32_000;
		const CONTENT_CHARS = SYSTEM_TEXT.length + USER_TEXT.length;

		function contextBody(sessionId?: string): Record<string, unknown> {
			const body: Record<string, unknown> = {
				model: MODEL,
				system: [{ type: "text", text: SYSTEM_TEXT }],
				messages: [{ role: "user", content: USER_TEXT }],
				max_tokens: MAX_TOKENS,
			};
			if (sessionId) {
				body.metadata = {
					user_id: JSON.stringify({
						device_id: "device-1",
						account_uuid: "",
						session_id: sessionId,
					}),
				};
			}
			return body;
		}

		it("reports the context-window estimate, not the promotion estimate", async () => {
			// The two estimators must provably disagree on this fixture, or the
			// assertion below could not tell them apart: the gate divides content by
			// 3.0 and caps its output reservation at 4k, the promotion path divides
			// by 4.0 and adds the full max_tokens.
			const expectedGate =
				Math.ceil(CONTENT_CHARS / GATE_CHARS_PER_TOKEN) +
				Math.min(MAX_TOKENS, GATE_OUTPUT_RESERVE_CAP);
			const promotionEstimate = Math.ceil(CONTENT_CHARS / 4.0) + MAX_TOKENS;
			expect(expectedGate).not.toBe(promotionEstimate);

			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", contextBody()),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			expect(result.kind).toBe("context");
			if (result.kind !== "context") throw new Error("unreachable");
			expect(result.context.gateTokenEstimate).toBe(expectedGate);
		});

		it("resolves the model, project, and attribution source", async () => {
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", contextBody()),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.effectiveRequestModel).toBe(MODEL);
			expect(result.context.project).toBe("ingressproj");
			expect(result.context.projectAttributionSource).toBe("wd_primary");
			expect(result.context.requestMeta.project).toBe("ingressproj");
			expect(result.context.requestMeta.projectAttributionSource).toBe(
				"wd_primary",
			);
			expect(result.context.requestMeta.requestedModel).toBe(MODEL);
		});

		it("marks a request carrying a fallback credit token and forwards it verbatim", async () => {
			const body = {
				...contextBody(),
				fallback_credit_token: "fbc_opaque_token",
			};
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", body),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.fallbackCreditClaimed).toBe(true);
			expect(result.context.requestMeta.fallbackCreditIssuer).toBeNull();
			// The proxy re-encodes the body from the parsed JSON, so the token the
			// provider has to see must survive that round trip untouched.
			const forwarded = JSON.parse(
				new TextDecoder().decode(result.context.finalBodyBuffer as ArrayBuffer),
			) as { fallback_credit_token?: string };
			expect(forwarded.fallback_credit_token).toBe("fbc_opaque_token");
		});

		for (const [label, token] of [
			["absent", undefined],
			["empty", ""],
			["a non-string", 42],
		] as const) {
			it(`leaves the mark false when the credit token is ${label}`, async () => {
				const body: Record<string, unknown> = { ...contextBody() };
				if (token !== undefined) body.fallback_credit_token = token;
				const result = await ingestProxyRequest(
					jsonRequest("/v1/messages", body),
					urlFor("/v1/messages"),
					makeCtx(),
					null,
					false,
				);

				if (result.kind !== "context") throw new Error("expected a context");
				expect(result.context.requestMeta.fallbackCreditClaimed).toBe(false);
				expect(result.context.requestMeta.fallbackFromModel).toBeNull();
				expect(result.context.requestMeta.fallbackCreditIssuer).toBeNull();
			});
		}

		it("resolves the refused model from the registry and consumes the entry", async () => {
			refusalFallbackRegistry.noteRefusal(hashCreditToken("fbc_seen"), {
				model: "claude-fable-5-1",
				category: "cyber",
				at: Date.now(),
				accountId: "acc-issuer",
				identityExternalId: "org-issuer",
			});

			const ingest = () =>
				ingestProxyRequest(
					jsonRequest("/v1/messages", {
						...contextBody(),
						fallback_credit_token: "fbc_seen",
					}),
					urlFor("/v1/messages"),
					makeCtx(),
					null,
					false,
				);

			const first = await ingest();
			if (first.kind !== "context") throw new Error("expected a context");
			expect(first.context.requestMeta.fallbackFromModel).toBe(
				"claude-fable-5-1",
			);
			expect(first.context.requestMeta.fallbackCreditIssuer).toEqual({
				accountId: "acc-issuer",
				identityExternalId: "org-issuer",
			});

			// The credit is redeemed once: a replay resolves no origin.
			const second = await ingest();
			if (second.kind !== "context") throw new Error("expected a context");
			expect(second.context.requestMeta.fallbackCreditClaimed).toBe(true);
			expect(second.context.requestMeta.fallbackFromModel).toBeNull();
			expect(second.context.requestMeta.fallbackCreditIssuer).toBeNull();
		});

		it("records a null origin for a credit token this process never saw refused", async () => {
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", {
					...contextBody(),
					fallback_credit_token: "fbc_unknown",
				}),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.fallbackCreditClaimed).toBe(true);
			expect(result.context.requestMeta.fallbackFromModel).toBeNull();
			expect(result.context.requestMeta.fallbackCreditIssuer).toBeNull();
		});

		it("captures sessionKey and cachePrefixHashes on the request meta", async () => {
			const body = contextBody("11111111-2222-3333-4444-555555555555");
			(body.system as Record<string, unknown>[])[0].cache_control = {
				type: "ephemeral",
			};
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", body),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.sessionKey).toBe(
				"anon:11111111-2222-3333-4444-555555555555",
			);
			const capture = result.context.requestMeta.cachePrefixHashes;
			expect(capture?.v).toBe(3);
			expect(capture?.bp).toHaveLength(1);
			expect(capture?.bp[0]).toMatch(/^[0-9a-f]{16}$/);
			expect(capture?.n).toBe(1);
			expect(capture?.tail).toHaveLength(1);
		});

		it("records null hashes for a breakpoint-less body but keeps the session key", async () => {
			const result = await ingestProxyRequest(
				jsonRequest(
					"/v1/messages",
					contextBody("11111111-2222-3333-4444-555555555555"),
				),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.sessionKey).toBe(
				"anon:11111111-2222-3333-4444-555555555555",
			);
			expect(result.context.requestMeta.cachePrefixHashes).toBeNull();
		});

		it("derives the request metadata from the api key, headers, and internal flag", async () => {
			const apiKeyId = uniqueId("key");
			const sessionId = uniqueId("session");
			const req = jsonRequest("/v1/messages", contextBody(), {
				"x-claude-code-session-id": sessionId,
				"x-clankermux-deny-official-anthropic": "1",
			});

			const result = await ingestProxyRequest(
				req,
				urlFor("/v1/messages"),
				makeCtx(),
				apiKeyId,
				true,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			const meta = result.context.requestMeta;
			expect(meta.method).toBe("POST");
			expect(meta.path).toBe("/v1/messages");
			expect(meta.internal).toBe(true);
			expect(meta.affinityKey).toBe(sessionId);
			expect(meta.affinityScope).toBe("claude_session");
			expect(meta.affinityPartition).toBe(`api_key:${apiKeyId}`);
			// Resolved after ingestion, from the key's profile
			// (`resolveOfficialAnthropicFloor`).
			expect(meta.officialAnthropicVia).toBeUndefined();
		});

		for (const [label, model] of [
			["missing", undefined],
			["null", null],
			["number", 7],
			["boolean", false],
			["array", []],
			["object", {}],
			["coercion-hostile object", { toString: null, valueOf: null }],
			["empty string", ""],
			["whitespace", "   "],
		] as const) {
			it(`rejects a ${label} native Responses model before routing`, async () => {
				const req = jsonRequest("/v1/messages", contextBody());
				setNativeResponsesRequestContext(req, {
					nativeBody: JSON.stringify({ model, input: "hello" }),
				});
				const result = await ingestProxyRequest(
					req,
					urlFor("/v1/messages"),
					makeCtx(),
					null,
					false,
				);
				expect(result.kind).toBe("response");
				if (result.kind !== "response") throw new Error("expected a rejection");
				expect(result.response.status).toBe(400);
				expect(await result.response.json()).toEqual({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: "Invalid native Responses body or model",
					},
				});
			});
		}

		it("carries the adapters' and the bridge's in-process contexts onto the metadata", async () => {
			const responses = jsonRequest("/v1/messages", contextBody());
			setNativeResponsesRequestContext(responses, {
				nativeBody: JSON.stringify({ model: "claude-sonnet-4-5" }),
				denyDirectOfficialAnthropic: true,
			});
			const chat = jsonRequest("/v1/messages", contextBody());
			setChatContext(chat, {
				requirements: { fields: [] },
				defaultMaxTokens: 1024,
				denyDirectOfficialAnthropic: true,
			});
			const inner = jsonRequest("/v1/messages", contextBody());
			setNativeResponsesRequestContext(inner, {
				nativeBody: JSON.stringify({ model: "claude-sonnet-4-5" }),
				denyDirectOfficialAnthropic: true,
			});
			setSdkBridgeInnerRequestContext(inner, {
				turnId: "turn-1",
				legId: "leg-1",
				plan: {
					turnId: "turn-1",
					routeSnapshot: null,
					candidates: [],
					preferredAccountId: "a",
					apiKeyId: null,
					apiKeyName: null,
				},
				apiKeyId: null,
				apiKeyName: null,
				clientHarness: "pi",
				project: null,
				deadlineAt: Date.now() + 60_000,
			});

			const via = async (req: Request) => {
				const result = await ingestProxyRequest(
					req,
					urlFor("/v1/messages"),
					makeCtx(),
					null,
					false,
				);
				if (result.kind !== "context") throw new Error("expected a context");
				return result.context.requestMeta;
			};

			expect(
				getNativeResponsesMetaContext(await via(responses))
					?.denyDirectOfficialAnthropic,
			).toBe(true);
			expect(getChatContext(await via(chat))?.denyDirectOfficialAnthropic).toBe(
				true,
			);
			const innerMeta = await via(inner);
			expect(getSdkBridgeInnerMetaContext(innerMeta)?.turnId).toBe("turn-1");
			expect(innerMeta.sdkBridgeTurnId).toBe("turn-1");
			expect(innerMeta.sdkBridgeLegId).toBe("leg-1");
		});

		function responsesRequest(
			headers: Record<string, string>,
			promptCacheKey: string,
		): Request {
			const req = jsonRequest("/v1/messages", contextBody(), headers);
			setNativeResponsesRequestContext(req, {
				nativeBody: JSON.stringify({
					model: "gpt-5.5",
					prompt_cache_key: promptCacheKey,
				}),
				reasoningEffort: null,
				promptCacheKey,
			});
			return req;
		}

		it("keys a Pi Responses request on its prompt_cache_key", async () => {
			const sessionId = uniqueId("pi-session");
			const result = await ingestProxyRequest(
				responsesRequest(
					{
						"user-agent": "pi (linux 6.12.101+deb13-amd64; x64)",
						"x-client-request-id": sessionId,
					},
					sessionId,
				),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.affinityKey).toBe(sessionId);
			expect(result.context.requestMeta.affinityScope).toBe("client_session");
		});

		it("keeps a Codex Responses request on its thread id", async () => {
			const result = await ingestProxyRequest(
				responsesRequest(
					{ originator: "codex-tui", "thread-id": "codex-thread" },
					"codex-cache-key",
				),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.affinityKey).toBe("codex-thread");
			expect(result.context.requestMeta.affinityScope).toBe("codex_thread");
		});

		it("leaves the affinity partition and the official-Anthropic floor unset without them", async () => {
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", contextBody()),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			const meta = result.context.requestMeta;
			expect(meta.internal).toBe(false);
			expect(meta.affinityKey).toBeNull();
			expect(meta.affinityScope).toBeNull();
			expect(meta.affinityPartition).toBeNull();
			expect(meta.officialAnthropicVia).toBeUndefined();
		});

		it("opens no session for an internal auto-refresh probe", async () => {
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", contextBody(), {
					"x-claude-code-session-id": uniqueId("probe-session"),
					"x-clankermux-auto-refresh": "true",
				}),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				true,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.affinityKey).toBeNull();
			expect(result.context.requestMeta.affinityScope).toBeNull();
		});

		it("keeps the affinity of an external request that sets the auto-refresh header", async () => {
			const sessionId = uniqueId("session");
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", contextBody(), {
					"x-claude-code-session-id": sessionId,
					"x-clankermux-auto-refresh": "true",
				}),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.requestMeta.affinityKey).toBe(sessionId);
			expect(result.context.requestMeta.affinityScope).toBe("claude_session");
		});

		it("carries the Claude Code device_id of an external CLI request only", async () => {
			const device = "e01ccdf3".repeat(8);
			const body = {
				...contextBody(),
				metadata: {
					user_id: JSON.stringify({
						device_id: device,
						account_uuid: "",
						session_id: "11111111-2222-3333-4444-555555555555",
					}),
				},
			};
			const deviceOf = async (
				headers: Record<string, string>,
				isInternal: boolean,
			) => {
				const result = await ingestProxyRequest(
					jsonRequest("/v1/messages", body, headers),
					urlFor("/v1/messages"),
					makeCtx(),
					null,
					isInternal,
				);
				if (result.kind !== "context") throw new Error("expected a context");
				return result.context.requestMeta.claudeDeviceId;
			};
			const cli = { "user-agent": "claude-cli/2.1.280 (external, cli)" };

			expect(await deviceOf(cli, false)).toBe(device);
			expect(await deviceOf(cli, true)).toBeNull();
			expect(
				await deviceOf(
					{
						"user-agent":
							"claude-cli/2.1.280 (external, sdk-ts, agent-sdk/0.3.280)",
					},
					false,
				),
			).toBeNull();
		});

		it('returns a finalBodyBuffer carrying the injected ttl:"1h" once the session is promoted', async () => {
			// Promotion preconditions: the feature switch on, no token floor, the
			// tracker in its production (turn-count) mode, and a session-keyed
			// request with ephemeral cache breakpoints to rewrite.
			sessionPromotionTracker.setMode("dynamic");
			const ctx = makeCtx({
				cacheWarmingEnabled: true,
				cacheWarmingMinTokens: 0,
			});
			const sessionId = uniqueId("session");
			const cacheableBody = {
				model: MODEL,
				system: [
					{
						type: "text",
						text: "you are helpful",
						cache_control: { type: "ephemeral" },
					},
				],
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: USER_TEXT,
								cache_control: { type: "ephemeral" },
							},
						],
					},
				],
				max_tokens: 16,
			};

			const buffers: Array<string> = [];
			for (let turn = 0; turn < 3; turn++) {
				const result = await ingestProxyRequest(
					jsonRequest("/v1/messages", cacheableBody, {
						"x-claude-code-session-id": sessionId,
					}),
					urlFor("/v1/messages"),
					ctx,
					null,
					false,
				);
				if (result.kind !== "context") throw new Error("expected a context");
				const buffer = result.context.finalBodyBuffer;
				expect(buffer).not.toBeNull();
				buffers.push(new TextDecoder().decode(buffer as ArrayBuffer));
			}

			// Turns 1–2 are below the promotion threshold; turn 3 promotes, and the
			// mutation is visible in the BYTES the caller forwards upstream.
			expect(buffers[0]).not.toContain('"ttl":"1h"');
			expect(buffers[1]).not.toContain('"ttl":"1h"');
			const promoted = JSON.parse(buffers[2]) as {
				system: Array<{ cache_control: { ttl?: string } }>;
				messages: Array<{
					content: Array<{ cache_control: { ttl?: string } }>;
				}>;
			};
			expect(promoted.system[0].cache_control.ttl).toBe("1h");
			expect(promoted.messages[0].content[0].cache_control.ttl).toBe("1h");
		});
	});

	describe("finalCreateBodyStream", () => {
		it("hands out a fresh, independently readable stream on every call", async () => {
			const body = {
				model: MODEL,
				messages: [{ role: "user", content: "hello" }],
				max_tokens: 16,
			};
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", body),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			const first = result.context.finalCreateBodyStream();
			const second = result.context.finalCreateBodyStream();
			expect(first).toBeDefined();
			expect(second).toBeDefined();
			expect(first).not.toBe(second);

			const firstBytes = await new Response(first).text();
			const secondBytes = await new Response(second).text();
			const expected = new TextDecoder().decode(
				result.context.finalBodyBuffer as ArrayBuffer,
			);
			expect(firstBytes).toBe(expected);
			expect(secondBytes).toBe(expected);
		});

		it("returns undefined for a request with no body", async () => {
			const result = await ingestProxyRequest(
				new Request("https://proxy.local/v1/models", { method: "GET" }),
				urlFor("/v1/models"),
				makeCtx(),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(result.context.finalBodyBuffer).toBeNull();
			expect(result.context.finalCreateBodyStream()).toBeUndefined();
		});
	});

	describe("provider-path validation", () => {
		it("THROWS (does not return a response) when the provider cannot handle the path", async () => {
			await expect(
				ingestProxyRequest(
					jsonRequest("/v1/unsupported", { model: MODEL }),
					urlFor("/v1/unsupported"),
					makeCtx({ canHandle: () => false }),
					null,
					false,
				),
			).rejects.toThrow("Provider cannot handle path: /v1/unsupported");
		});
	});

	describe("bumpIdleTimeout", () => {
		it("re-arms the idle timer with the exact request and timeout constant", async () => {
			const ctx = makeCtx();
			const req = jsonRequest("/v1/messages", {
				model: MODEL,
				messages: [{ role: "user", content: "hello" }],
				max_tokens: 16,
			});

			const result = await ingestProxyRequest(
				req,
				urlFor("/v1/messages"),
				ctx,
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			const timeout = serverTimeoutMock(ctx);
			expect(timeout).not.toHaveBeenCalled();
			result.context.bumpIdleTimeout();
			expect(timeout).toHaveBeenCalledTimes(1);
			expect(timeout).toHaveBeenLastCalledWith(
				req,
				NETWORK.SERVER_IDLE_TIMEOUT_SECONDS,
			);
		});

		it("swallows a throwing server.timeout", async () => {
			const ctx = makeCtx({
				timeout: () => {
					throw new Error("not a tracked connection");
				},
			});

			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", {
					model: MODEL,
					messages: [{ role: "user", content: "hello" }],
					max_tokens: 16,
				}),
				urlFor("/v1/messages"),
				ctx,
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(() => {
				result.context.bumpIdleTimeout();
			}).not.toThrow();
			expect(serverTimeoutMock(ctx)).toHaveBeenCalledTimes(1);
		});

		it("is a no-op when the context has no server", async () => {
			const result = await ingestProxyRequest(
				jsonRequest("/v1/messages", {
					model: MODEL,
					messages: [{ role: "user", content: "hello" }],
					max_tokens: 16,
				}),
				urlFor("/v1/messages"),
				makeCtx({ withServer: false }),
				null,
				false,
			);

			if (result.kind !== "context") throw new Error("expected a context");
			expect(() => {
				result.context.bumpIdleTimeout();
			}).not.toThrow();
		});
	});
});

describe("ingestProxyRequest blocking-phase attribution", () => {
	it("notes its synchronous section with the request id and body size", async () => {
		const note = spyOn(core, "noteBlockingPhase");
		try {
			const body = JSON.stringify({
				model: MODEL,
				max_tokens: 16,
				messages: [{ role: "user", content: "hi" }],
			});
			const result = await ingestProxyRequest(
				new Request("https://proxy.local/v1/messages", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body,
				}),
				urlFor("/v1/messages"),
				makeCtx(),
				null,
				false,
			);
			if (result.kind !== "context") throw new Error("expected a context");
			expect(note).toHaveBeenCalledTimes(1);
			const [phase, startedAt, requestId, bytes] = note.mock.calls[0] ?? [];
			expect(phase).toBe("ingest");
			expect(startedAt).toBeLessThanOrEqual(performance.now());
			expect(requestId).toBe(result.context.requestMeta.id);
			expect(bytes).toBe(Buffer.byteLength(body));
		} finally {
			note.mockRestore();
		}
	});

	it("notes it on a 400 rejection too, without a request id", async () => {
		const rejected = [
			() =>
				new Request("https://proxy.local/v1/messages", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ model: MODEL, event_type: "x" }),
				}),
			() => {
				const req = new Request("https://proxy.local/v1/messages", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						model: MODEL,
						messages: [{ role: "user", content: "hi" }],
					}),
				});
				setNativeResponsesRequestContext(req, {
					nativeBody: JSON.stringify({ model: "", input: "hello" }),
				});
				return req;
			},
		];
		for (const build of rejected) {
			const note = spyOn(core, "noteBlockingPhase");
			try {
				const req = build();
				const bytes = Buffer.byteLength(await req.clone().text());
				const result = await ingestProxyRequest(
					req,
					urlFor("/v1/messages"),
					makeCtx(),
					null,
					false,
				);
				expect(result.kind).toBe("response");
				expect(note).toHaveBeenCalledTimes(1);
				expect(note.mock.calls[0]?.[0]).toBe("ingest");
				expect(note.mock.calls[0]?.[2]).toBe("-");
				expect(note.mock.calls[0]?.[3]).toBe(bytes);
			} finally {
				note.mockRestore();
			}
		}
	});
});
