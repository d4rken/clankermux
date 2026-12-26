/**
 * What the voice gateway needs from the proxy's account machinery: access
 * tokens, the quota pipeline for call-create responses, ChatGPT's Cloudflare
 * cookies, and the facts its account picker ranks on. Each object is shaped
 * to the matching `@clankermux/voice-gateway` interface without importing it;
 * the server wiring assigns them, which is where the shapes are checked.
 */
import {
	isAccountAllowedByPin,
	isAccountAvailable,
	PAUSE_REASON_NEEDS_REAUTH,
	type RoutingPin,
} from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import {
	getFreshRoutingUsage,
	getProvider,
	USAGE_CACHE_TTL_MS,
	type UsageData,
	usageCache,
} from "@clankermux/providers";
import { targetsChatGptCodexBackend } from "@clankermux/providers/codex";
import type { Account } from "@clankermux/types";
import { chatGptCloudflareCookieJar } from "./chatgpt-cloudflare-cookies";
import { getCodexObservationEpoch } from "./codex-observation-fence";
import { applyCodexObservation } from "./handlers/codex-observation";
import type { ProxyContext } from "./handlers/proxy-types";
import {
	getValidAccessToken,
	refreshAccessTokenSafe,
} from "./handlers/token-manager";
import { isHeldAtUsageCeiling } from "./usage-ceiling";

const log = new Logger("VoiceAccountServices");

export interface VoiceAccountFacts {
	accountId: string;
	accountName: string;
	provider: string;
	voiceEnabled: boolean;
	available: boolean;
	ceilingHeld: boolean;
	weeklyUsedPct: number | null;
}

async function loadAccount(
	ctx: ProxyContext,
	accountId: string,
): Promise<Account> {
	const account = await ctx.dbOps.getAccount(accountId);
	if (!account) throw new Error(`account ${accountId} no longer exists`);
	return account;
}

/** Tokens are read from the account row on every call, never cached here. */
export function createVoiceTokenSource(ctx: ProxyContext) {
	return {
		async getAccessToken(accountId: string): Promise<string> {
			return getValidAccessToken(await loadAccount(ctx, accountId), ctx);
		},
		/**
		 * One forced rotation. Only a token that differs from the rejected one is
		 * returned, and an account waiting for re-authentication is not
		 * refreshed: its refresh token is the thing that was rejected.
		 */
		async refreshAfter401(
			accountId: string,
			staleToken: string,
		): Promise<string | null> {
			const account = await loadAccount(ctx, accountId);
			if (account.paused && account.pause_reason === PAUSE_REASON_NEEDS_REAUTH)
				return null;
			try {
				const fresh = await refreshAccessTokenSafe(account, ctx);
				return fresh && fresh !== staleToken ? fresh : null;
			} catch (error) {
				log.warn(
					`Voice token refresh after a 401 failed for '${account.name}': ${error instanceof Error ? error.message : String(error)}`,
				);
				return null;
			}
		},
	};
}

/**
 * Feeds every call-create response into the Codex observation pipeline, so
 * voice calls move the usage cache, rate-limit state and 429 cooldowns the
 * same way a manual usage refresh does. The reset epoch and issue instant
 * are captured when the request is sent.
 */
export function createVoiceQuotaSink(ctx: ProxyContext) {
	return {
		beginCallCreate(accountId: string) {
			const observationEpoch = getCodexObservationEpoch(accountId);
			const observationStartedAtMs = Date.now();
			return (status: number, headers: Headers): void => {
				// `new Response` refuses informational statuses.
				if (status < 200 || status > 599) return;
				const provider = getProvider("codex");
				if (!provider) return;
				void (async () => {
					const account = await ctx.dbOps.getAccount(accountId);
					if (!account) return;
					const response = new Response(null, { status, headers });
					applyCodexObservation(account, response, ctx, {
						source: "manual-refresh",
						observationEpoch,
						rateLimitInfo: provider.parseRateLimit(response),
						requestAccounting: "none",
						rateLimitAction:
							status === 429 ? { kind: "apply" } : { kind: "skip" },
						successRecovery: "standard",
						observationStartedAtMs,
					});
				})().catch((error) =>
					log.warn(`Voice quota observation failed for ${accountId}`, error),
				);
			};
		},
	};
}

/** `fetch` with ChatGPT's Cloudflare cookies, as the proxy's own upstream calls carry them. */
export async function voiceChatGptFetch(
	url: string,
	init: RequestInit,
): Promise<Response> {
	const headers = new Headers(init.headers);
	chatGptCloudflareCookieJar.applyCookieHeader(url, headers);
	const response = await fetch(url, { ...init, headers });
	chatGptCloudflareCookieJar.captureFromResponse(url, response);
	return response;
}

function weeklyUsedPct(account: Account, now: number): number | null {
	const usage = getFreshRoutingUsage(
		usageCache,
		account.id,
		account.provider,
		now,
		USAGE_CACHE_TTL_MS,
	) as UsageData | null;
	const pct = usage?.seven_day?.utilization;
	return typeof pct === "number" && Number.isFinite(pct) ? pct : null;
}

/**
 * The accounts `apiKeyId` may be served from, with the facts voice selection
 * ranks on. A key whose pin cannot be read or parsed gets none: routing
 * fails closed on such a pin too.
 */
export async function listVoiceAccountFacts(
	ctx: ProxyContext,
	apiKeyId: string,
	now: number = Date.now(),
): Promise<VoiceAccountFacts[]> {
	const [accounts, rawPin] = await Promise.all([
		ctx.dbOps.getAllAccounts(),
		ctx.dbOps.getApiKeyPin(apiKeyId),
	]);
	if (!rawPin || rawPin.malformed) return [];
	const pin: RoutingPin = {
		accountId: rawPin.pinnedAccountId,
		providers: rawPin.pinnedProviders,
		excludedProviders: rawPin.excludedProviders ?? null,
	};
	return accounts
		.filter((account) => isAccountAllowedByPin(pin, account))
		.map((account) => ({
			accountId: account.id,
			accountName: account.name,
			provider: account.provider,
			// Voice calls are created on the ChatGPT backend, so a flag left on
			// after the endpoint moved elsewhere does not count.
			voiceEnabled:
				account.voice_enabled && targetsChatGptCodexBackend(account),
			available: isAccountAvailable(account, now),
			ceilingHeld: isHeldAtUsageCeiling(account, null, now),
			weeklyUsedPct: weeklyUsedPct(account, now),
		}));
}
