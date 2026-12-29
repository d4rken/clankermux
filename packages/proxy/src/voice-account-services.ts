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
	isCodexSubscriptionLapse,
	PAUSE_REASON_NEEDS_REAUTH,
	PAUSE_REASON_SUBSCRIPTION_EXPIRED,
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
import { resolveLiveCodexAccountQuota429 } from "./handlers/codex-account-quota";
import {
	applyCodexObservation,
	type CodexRateLimitAction,
} from "./handlers/codex-observation";
import {
	capResidualRung429Cooldown,
	extractCooldownUntil,
} from "./handlers/proxy-operations";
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

/** What the voice gateway reports of one call-create response. */
export interface VoiceCallCreateEvidence {
	status: number;
	headers: Headers;
	error: { code: string | null; type: string | null } | null;
}

/**
 * What a call-create 429 does to the account, by the agent path's own rules:
 *
 *   `usage_not_included` (code or type)  -> pause subscription_expired, no cooldown
 *   x-codex-* window at 100%             -> that window's reason, its reset or none
 *   anything else                        -> model_fallback_429, a capped
 *                                           retry header or none
 *
 * "None" is `noReset`: the adaptive ramp, never a synthesized deadline.
 */
function codex429Action(
	account: Account,
	response: Response,
	now: number,
): CodexRateLimitAction {
	const quota = resolveLiveCodexAccountQuota429(account, response, now);
	if (quota) {
		return quota.resetTime === undefined
			? { kind: "apply", reason: quota.reason, noReset: true }
			: { kind: "apply", reason: quota.reason, cooldownUntil: quota.resetTime };
	}
	const extracted = extractCooldownUntil(
		response,
		account.id,
		usageCache.getRateLimitedUntil.bind(usageCache),
	);
	const capped = capResidualRung429Cooldown(
		account,
		response,
		extracted.until,
		now,
	);
	if (capped === null) return { kind: "skip" };
	return extracted.source === "header"
		? { kind: "apply", reason: "model_fallback_429", cooldownUntil: capped }
		: { kind: "apply", reason: "model_fallback_429", noReset: true };
}

/**
 * Feeds every call-create response into the Codex observation pipeline, so
 * voice calls move the usage cache, rate-limit state, 429 cooldowns and the
 * subscription pause the way agent traffic does. The reset epoch and issue
 * instant are captured when the request is sent.
 */
export function createVoiceQuotaSink(ctx: ProxyContext) {
	return {
		beginCallCreate(accountId: string) {
			const observationEpoch = getCodexObservationEpoch(accountId);
			const observationStartedAtMs = Date.now();
			return (evidence: VoiceCallCreateEvidence): void => {
				const { status, headers } = evidence;
				// `new Response` refuses informational statuses.
				if (status < 200 || status > 599) return;
				const provider = getProvider("codex");
				if (!provider) return;
				void (async () => {
					const account = await ctx.dbOps.getAccount(accountId);
					if (!account) return;
					if (
						status === 429 &&
						isCodexSubscriptionLapse({ error: evidence.error })
					) {
						await pauseForSubscriptionLapse(ctx, account);
						return;
					}
					const response = new Response(null, { status, headers });
					applyCodexObservation(account, response, ctx, {
						source: "manual-refresh",
						observationEpoch,
						rateLimitInfo: provider.parseRateLimit(response),
						requestAccounting: "none",
						rateLimitAction:
							status === 429
								? codex429Action(account, response, Date.now())
								: { kind: "skip" },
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

/** Compare-and-set, so an operator's resume while the call was placed stands. */
async function pauseForSubscriptionLapse(
	ctx: ProxyContext,
	account: Account,
): Promise<void> {
	try {
		if (
			await ctx.dbOps.pauseAccountIfActive(
				account.id,
				PAUSE_REASON_SUBSCRIPTION_EXPIRED,
			)
		) {
			log.warn(
				`Paused account ${account.name}: a voice call-create said its plan does not include Codex`,
			);
		}
	} catch {
		log.warn(
			`Could not pause account ${account.name} after a subscription lapse`,
		);
	}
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
