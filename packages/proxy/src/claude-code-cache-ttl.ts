import { Logger } from "@clankermux/logger";
import {
	type Account,
	getSdkBridgeInnerMetaContext,
	type RequestMeta,
} from "@clankermux/types";
import { isOfficialAnthropicProvider } from "./provider-overload-cooldown";
import type { RequestBodyContext } from "./request-body-context";

const log = new Logger("Proxy");

export const EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11";

const REQUEST_CLASS_HEADER = "x-claude-code-request-class";

export interface ClaudeCodeCacheTtlAttempt {
	config: { getClaudeCodeCacheTtl1h?: () => boolean };
	req: Request;
	path: string;
	account: Account;
	meta: RequestMeta;
}

function isEligible(attempt: ClaudeCodeCacheTtlAttempt): boolean {
	const { config, req, path, account, meta } = attempt;
	if (!(config.getClaudeCodeCacheTtl1h?.() ?? false)) return false;
	if (req.method !== "POST" || path !== "/v1/messages") return false;
	if (
		!isOfficialAnthropicProvider(account.provider) ||
		account.api_key ||
		account.custom_endpoint
	)
		return false;
	if (meta.officialAnthropicVia !== "direct") return false;
	if (meta.internal) return false;
	if (getSdkBridgeInnerMetaContext(meta) !== undefined) return false;
	return req.headers.get(REQUEST_CLASS_HEADER)?.trim() === "main";
}

type Block = Record<string, unknown>;

function isObject(value: unknown): value is Block {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ephemeralBreakpoint(block: unknown): Block | null {
	if (!isObject(block)) return null;
	const cacheControl = block.cache_control;
	return isObject(cacheControl) && cacheControl.type === "ephemeral"
		? cacheControl
		: null;
}

/** The content arrays that carry breakpoints: `system[]` and each `messages[].content[]`. */
function breakpointArrays(body: Readonly<Block>): unknown[][] {
	const arrays: unknown[][] = [];
	if (Array.isArray(body.system)) arrays.push(body.system);
	if (Array.isArray(body.messages))
		for (const message of body.messages)
			if (isObject(message) && Array.isArray(message.content))
				arrays.push(message.content);
	return arrays;
}

/** Breakpoints to promote, or 0 when the body must go out as sent. */
function promotableBreakpoints(body: Readonly<Block>): number {
	if (Object.hasOwn(body, "cache_control")) return 0;
	if (
		Array.isArray(body.tools) &&
		body.tools.some(
			(tool) => isObject(tool) && Object.hasOwn(tool, "cache_control"),
		)
	)
		return 0;
	let count = 0;
	for (const blocks of breakpointArrays(body))
		for (const block of blocks) {
			const breakpoint = ephemeralBreakpoint(block);
			if (!breakpoint) continue;
			if (Object.hasOwn(breakpoint, "ttl")) return 0;
			count++;
		}
	return count;
}

/** A new array with every ephemeral breakpoint at 1h, or null when it has none. */
function promoteBlocks(blocks: unknown[]): unknown[] | null {
	let changed = false;
	const promoted = blocks.map((block) => {
		const breakpoint = ephemeralBreakpoint(block);
		if (!breakpoint) return block;
		changed = true;
		return {
			...(block as Block),
			cache_control: { ...breakpoint, ttl: "1h" },
		};
	});
	return changed ? promoted : null;
}

/**
 * Writes a Claude Code main-conversation turn's prompt cache for an hour, as
 * Claude Code 2.1.280 and 2.1.332 do themselves for a subscriber on their
 * main-thread query sources (`x-claude-code-request-class: main`, sent only
 * under CLAUDE_CODE_GATEWAY_HINT_HEADERS=1). Only a direct attempt on an
 * official Anthropic OAuth account is rewritten, and only when the client left
 * every breakpoint at its default and none on tools or the body:
 *
 *   system:   [{"type":"text","text":"…","cache_control":{"type":"ephemeral"}}]
 *   becomes   [{"type":"text","text":"…","cache_control":{"type":"ephemeral","ttl":"1h"}}]
 *
 * Message content breakpoints change the same way. Returns whether this
 * attempt's body was rewritten, which is when it needs
 * {@link EXTENDED_CACHE_TTL_BETA}.
 */
export function bindClaudeCodeCacheTtl1h(
	context: RequestBodyContext,
	attempt: ClaudeCodeCacheTtlAttempt,
): boolean {
	if (!isEligible(attempt)) return false;
	const body = context.getParsedJson();
	if (!body) return false;
	const breakpoints = promotableBreakpoints(body);
	if (breakpoints === 0) return false;

	const system = Array.isArray(body.system) ? promoteBlocks(body.system) : null;
	const messages = Array.isArray(body.messages)
		? body.messages.map((message) => {
				if (!isObject(message) || !Array.isArray(message.content))
					return message;
				const content = promoteBlocks(message.content);
				return content ? { ...message, content } : message;
			})
		: null;
	// Replace, never mutate: a failover attempt's context is a shallow copy of
	// the base context (pinned by "leaves the base context and a sibling
	// attempt untouched" in claude-code-cache-ttl.test.ts).
	context.mutateParsedJson((parsed) => {
		if (system) parsed.system = system;
		if (messages) parsed.messages = messages;
	});
	log.debug(
		`Set a 1h prompt-cache TTL on ${breakpoints} breakpoint(s) of request ${attempt.meta.id} for account ${attempt.account.name}`,
	);
	return true;
}

/** Appends {@link EXTENDED_CACHE_TTL_BETA} to `anthropic-beta` once, last. */
export function appendExtendedCacheTtlBeta(headers: Headers): void {
	const current = headers.get("anthropic-beta")?.trim();
	if (!current) {
		headers.set("anthropic-beta", EXTENDED_CACHE_TTL_BETA);
		return;
	}
	if (
		current.split(",").some((beta) => beta.trim() === EXTENDED_CACHE_TTL_BETA)
	)
		return;
	headers.set("anthropic-beta", `${current},${EXTENDED_CACHE_TTL_BETA}`);
}
