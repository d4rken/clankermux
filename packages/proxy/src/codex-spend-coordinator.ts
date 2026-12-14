import {
	hasUsageCeiling,
	PAUSE_REASON_NEEDS_REAUTH,
	PAUSE_REASON_SUBSCRIPTION_EXPIRED,
} from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import {
	CODEX_DEFAULT_ENDPOINT,
	CODEX_PING_MODEL,
	codexRateLimitResetCreditsCache,
	consumeCodexRateLimitResetCredit,
	fetchCodexRateLimitResetCredits,
	fetchCodexSubscription,
	fetchCodexUsageStatus,
	getProvider,
	readChatgptAccountId,
	renewalCadenceFromBillingPeriod,
	sendCodexNativePing,
	usageCache,
} from "@clankermux/providers";
import {
	type Account,
	type CodexRateLimitResetCreditConsumeRequest,
	type CodexRateLimitResetCreditConsumeResult,
	type CodexResetCreditEventStatus,
	type InternalDispatchSpendRow,
	usageCeilingsOf,
} from "@clankermux/types";
import { invalidateCodexObservations } from "./codex-observation-fence";
import {
	applyCodexObservation,
	applyCodexUsageStatus,
	type CodexObservationResult,
	type CodexObservationSource,
	type CodexRateLimitAction,
	type CodexRequestAccounting,
	clearCodexUsagePersistMemo,
} from "./handlers/codex-observation";
import type { ProxyContext } from "./handlers/proxy-types";
import {
	type CodexResetCreditConsumeDispatchOutcome,
	type CodexUsageRefreshOutcome,
	getValidAccessToken,
	refreshAccessTokenSafe,
} from "./handlers/token-manager";
import { isHeldAtUsageCeiling } from "./usage-ceiling";

const log = new Logger("CodexSpendCoordinator");

/**
 * How long a captured subscription stays fresh. The read is free, but the
 * usage poller runs on a 30s heartbeat and a billing period moves once a month
 * — six hours is four readings a day for a fact that changes twelve times a
 * year.
 */
const CODEX_SUBSCRIPTION_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Why a Codex spend (a single quota-consuming native `/responses` ping) is being
 * requested. Deliberately a CLOSED union — there is no "telemetry" or generic
 * string cause.
 *
 *   - `"scheduled-prime"`: the auto-refresh scheduler priming a dormant/aging
 *     window. This is the ONE production spend cause: the native POST is the
 *     operation that actually STARTS a new 5h window (a free read cannot). Gated
 *     on the account's `auto_refresh_enabled` flag and counted against the
 *     account's request tally (`count-only`).
 *   - `"manual-refresh"`: an always-allowed (ignores `auto_refresh_enabled`),
 *     uncounted (`none`) spend primitive. NOTE: the dashboard's "Refresh usage"
 *     button no longer routes here — it now uses the FREE `GET /wham/usage` read
 *     ({@link CodexSpendCoordinator.readUsageStatus}) so a manual refresh costs
 *     zero quota. This cause is retained for {@link CodexSpendCoordinator.observe}
 *     as a general spend option (and exercises observe's always-allowed branch).
 */
export type CodexSpendCause = "scheduled-prime" | "manual-refresh";

/**
 * Discriminated outcome of {@link CodexSpendCoordinator.observe}. Scheduled and
 * manual successes are NOT collapsed into one boolean: `completed` carries the
 * raw {@link CodexObservationResult} plus the transport status so each caller
 * (scheduler vs manual-refresh endpoint) applies its own interpretation.
 *
 *   - `completed`: the native ping was issued and the observation applied.
 *     `responseOk`/`responseStatus` describe the transport; `observation`
 *     carries usage/credits/rate-limit bookkeeping. A `completed` result with a
 *     429 or a null `observation.usage` is still `completed` — success/failure
 *     interpretation belongs to the caller.
 *   - `skipped`: no spend happened (account gone / not codex / no tokens /
 *     scheduled prime suppressed because auto-refresh is off). `reason` is a
 *     human-readable explanation.
 *   - `failed`: a spend was attempted but the token refresh or native transport
 *     threw. `message` is a human-readable error. There is NO fallback to a
 *     translated/`/v1/messages` request — the native ping is the only transport.
 */
export type CodexSpendResult =
	| {
			status: "completed";
			responseOk: boolean;
			responseStatus: number;
			accountName: string;
			observation: CodexObservationResult;
	  }
	| { status: "skipped"; reason: string }
	| { status: "failed"; message: string };

/**
 * Per-account in-flight spend. Concurrent {@link CodexSpendCoordinator.observe}
 * callers for the same account share ONE physical native request and ONE
 * applicator call by joining this entry; `causes` accumulates every intent that
 * joined before the request is issued (drives the last-moment scheduled gate and
 * the request-accounting tie-break).
 */
interface InflightSpend {
	causes: Set<CodexSpendCause>;
	promise: Promise<CodexSpendResult>;
}

/**
 * Injectable policy/transport dependencies for {@link CodexSpendCoordinator}.
 * Every field is OPTIONAL and defaults to the real free-function import, so
 * production callers construct the coordinator with just `new
 * CodexSpendCoordinator(ctx)` and get unchanged behavior. Unit tests pass test
 * doubles here instead of relying on global `mock.module` registrations (which
 * bun does NOT undo between files and would leak into the rest of the suite).
 */
export interface CodexSpendCoordinatorDeps {
	getValidAccessToken?: typeof getValidAccessToken;
	refreshAccessTokenSafe?: typeof refreshAccessTokenSafe;
	applyCodexObservation?: typeof applyCodexObservation;
	applyCodexUsageStatus?: typeof applyCodexUsageStatus;
	sendCodexNativePing?: typeof sendCodexNativePing;
	fetchCodexUsageStatus?: typeof fetchCodexUsageStatus;
	fetchCodexSubscription?: typeof fetchCodexSubscription;
	readChatgptAccountId?: typeof readChatgptAccountId;
	fetchCodexRateLimitResetCredits?: typeof fetchCodexRateLimitResetCredits;
	consumeCodexRateLimitResetCredit?: typeof consumeCodexRateLimitResetCredit;
	getProvider?: typeof getProvider;
}

/** The scheduled poll read a free read in flight belongs to, if any. */
interface UsageReadOrigin {
	pollRead: symbol | null;
}

/**
 * The single authority for Codex usage acquisition. Two distinct transports:
 *
 *   - SPEND ({@link observe} → native `/responses` ping): autonomous
 *     scheduled-prime window-priming. Owns the per-cause gate, concurrent
 *     de-duplication, the last-moment scheduled re-check, one rate-limit parse,
 *     and one {@link applyCodexObservation} call. NEVER falls back to a
 *     translated `/v1/messages` request — the native ping is the only spend
 *     transport.
 *   - FREE READ ({@link readUsageStatus} → `GET /wham/usage`): the manual
 *     "Refresh usage" click ({@link refreshManual}). Zero quota; deduped by a
 *     SEPARATE in-flight map so it can never join or authorize a spend; on
 *     failure it keeps the prior cache and reports the failure (no ping
 *     fallback).
 *
 * Both transports funnel their observation through the SHARED bookkeeping in
 * `codex-observation.ts` ({@link applyCodexObservation} for headers,
 * {@link applyCodexUsageStatus} for JSON) so cache/credits-carry-forward/window-
 * roll/reset-persist behave identically.
 */
export class CodexSpendCoordinator {
	private readonly ctx: ProxyContext;
	private readonly inflight = new Map<string, InflightSpend>();
	private readonly getValidAccessToken: typeof getValidAccessToken;
	private readonly refreshAccessTokenSafe: typeof refreshAccessTokenSafe;
	private readonly applyCodexObservation: typeof applyCodexObservation;
	private readonly applyCodexUsageStatus: typeof applyCodexUsageStatus;
	private readonly sendCodexNativePing: typeof sendCodexNativePing;
	private readonly fetchCodexUsageStatus: typeof fetchCodexUsageStatus;
	private readonly fetchCodexSubscription: typeof fetchCodexSubscription;
	private readonly readChatgptAccountId: typeof readChatgptAccountId;
	private readonly fetchCodexRateLimitResetCredits: typeof fetchCodexRateLimitResetCredits;
	private readonly consumeCodexRateLimitResetCredit: typeof consumeCodexRateLimitResetCredit;
	private readonly getProvider: typeof getProvider;
	private readonly resetCreditsInflight = new Map<
		string,
		Promise<CodexUsageRefreshOutcome>
	>();
	/**
	 * Per-account in-flight FREE usage READ (`GET /wham/usage`). Deliberately a
	 * SEPARATE map from {@link inflight} (which dedups quota-spending native
	 * pings): a concurrent manual read must never join, suppress, or authorize a
	 * scheduled-prime SPEND. Reads dedup only against other reads.
	 */
	private readonly readInflight = new Map<
		string,
		{ promise: Promise<CodexUsageRefreshOutcome>; origin: UsageReadOrigin }
	>();
	/**
	 * Per-account monotonic ISSUE counter for the cross-transport application
	 * ordering guard (SF1). Each COORDINATOR-driven observation — a free-GET usage
	 * read ({@link runUsageStatusRead}) or a native-ping spend
	 * ({@link runSharedSpend}) — reserves the next value the instant its network
	 * call is issued ({@link reserveApplicationSeq}). Values only ever increase.
	 * A reset-credit redemption that changed the upstream windows
	 * ({@link consumeResetCredit}) reserves AND claims a value the instant its
	 * outcome is known, so every observation issued before it is superseded.
	 */
	private readonly applicationSeqCounter = new Map<string, number>();
	/**
	 * Per-account highest ISSUE sequence whose observation has already been
	 * APPLIED to the usage cache / DB. An observation may apply only when its
	 * reserved sequence is strictly greater ({@link claimApplication}); an older
	 * read that returns AFTER a newer spend already applied is skipped rather than
	 * overwriting the fresher window/reset state (or clearing a cooldown the newer
	 * spend just set). Real-traffic {@link applyCodexObservation} calls made by the
	 * response pipeline do NOT flow through the coordinator and deliberately do NOT
	 * participate in this guard — they have their own reset-generation fence,
	 * captured per request attempt.
	 */
	private readonly lastAppliedSeq = new Map<string, number>();

	constructor(ctx: ProxyContext, deps: CodexSpendCoordinatorDeps = {}) {
		this.ctx = ctx;
		this.getValidAccessToken = deps.getValidAccessToken ?? getValidAccessToken;
		this.refreshAccessTokenSafe =
			deps.refreshAccessTokenSafe ?? refreshAccessTokenSafe;
		this.applyCodexObservation =
			deps.applyCodexObservation ?? applyCodexObservation;
		this.applyCodexUsageStatus =
			deps.applyCodexUsageStatus ?? applyCodexUsageStatus;
		this.sendCodexNativePing = deps.sendCodexNativePing ?? sendCodexNativePing;
		this.fetchCodexUsageStatus =
			deps.fetchCodexUsageStatus ?? fetchCodexUsageStatus;
		this.fetchCodexSubscription =
			deps.fetchCodexSubscription ?? fetchCodexSubscription;
		this.readChatgptAccountId =
			deps.readChatgptAccountId ?? readChatgptAccountId;
		this.fetchCodexRateLimitResetCredits =
			deps.fetchCodexRateLimitResetCredits ?? fetchCodexRateLimitResetCredits;
		this.consumeCodexRateLimitResetCredit =
			deps.consumeCodexRateLimitResetCredit ?? consumeCodexRateLimitResetCredit;
		this.getProvider = deps.getProvider ?? getProvider;
	}

	/**
	 * Attach an in-flight-map cleanup that runs on BOTH settle branches WITHOUT
	 * leaking an unhandled rejection (SF3). `promise.finally(cleanup)` returns a
	 * NEW promise that rejects whenever `promise` rejects; because that returned
	 * promise is never awaited or caught, a rejecting in-flight body (whose awaited
	 * copy the HTTP caller already handles) still surfaces as an
	 * `unhandledRejection`. `then(cleanup, cleanup)` runs the cleanup on the
	 * fulfilled AND the rejected branch and resolves the cleanup copy to
	 * `undefined`, so nothing escapes. Callers keep awaiting the ORIGINAL
	 * `promise` — its semantics are unchanged.
	 */
	private settleInflight<T>(promise: Promise<T>, cleanup: () => void): void {
		void promise.then(cleanup, cleanup);
	}

	/**
	 * Reserve the next application sequence for `accountId`, called at the instant
	 * a coordinator-driven network call (free-GET read or native-ping spend) is
	 * ISSUED. Monotonic per account; two observations issued before either applies
	 * receive distinct, increasing values so their relative issue order is
	 * preserved.
	 */
	private reserveApplicationSeq(accountId: string): number {
		const next = (this.applicationSeqCounter.get(accountId) ?? 0) + 1;
		this.applicationSeqCounter.set(accountId, next);
		return next;
	}

	/**
	 * Decide whether the observation reserved at `seq` may APPLY, and if so record
	 * it as the newest applied for `accountId`. Returns `false` when a
	 * later-issued observation already applied — this one is stale and must not
	 * overwrite the newer cache / rate_limit_reset (nor clear a cooldown a newer
	 * spend set).
	 */
	private claimApplication(accountId: string, seq: number): boolean {
		const lastApplied = this.lastAppliedSeq.get(accountId) ?? 0;
		if (seq <= lastApplied) return false;
		this.lastAppliedSeq.set(accountId, seq);
		return true;
	}

	/**
	 * True when the account is paused specifically because its OAuth refresh token
	 * was rejected. Such an account cannot produce a working token: forcing a
	 * refresh after a 401 would only replay the same invalid_grant against the
	 * provider. The 401 recovery below is suppressed for it, and the operator is
	 * told what actually has to happen (re-authentication).
	 */
	private needsReauth(account: Account): boolean {
		return (
			Boolean(account.paused) &&
			account.pause_reason === PAUSE_REASON_NEEDS_REAUTH
		);
	}

	/**
	 * Force ONE token rotation after a free read was answered 401.
	 *
	 * `getValidAccessToken` only refreshes an EXPIRED token, so an unexpired token
	 * the provider has begun rejecting (observed after a ChatGPT plan upgrade)
	 * would be handed out unchanged forever. `refreshAccessTokenSafe` performs the
	 * rotation with the shared single-flight/backoff handling.
	 *
	 * `token` is returned ONLY when the refresh produced a token that DIFFERS from
	 * the rejected one — retrying with the same token would just 401 again (the
	 * refresh may legitimately serve a coalesced cached value). `failureReason`
	 * carries the sanitized Error.message (never token material) so the caller can
	 * tell the operator WHY recovery failed.
	 */
	private async forceTokenRefreshAfter401(
		account: Account,
		rejectedToken: string,
	): Promise<{ token: string | null; failureReason: string | null }> {
		try {
			const refreshed = await this.refreshAccessTokenSafe(account, this.ctx);
			return {
				token: refreshed && refreshed !== rejectedToken ? refreshed : null,
				failureReason: null,
			};
		} catch (error) {
			const failureReason =
				error instanceof Error ? error.message : String(error);
			log.warn(
				`Forced token refresh after a 401 failed for '${account.name}': ${failureReason}`,
			);
			return { token: null, failureReason };
		}
	}

	/**
	 * Absolute write time (epoch ms) of the account's usage-cache entry, or
	 * -Infinity when there is none (so a missing entry can never read as
	 * "advanced"). Read through the non-evicting `peekWrittenAt()`, which reports
	 * the stored timestamp DIRECTLY, so this observation neither mutates cache
	 * state nor drifts: reconstructing the instant as `Date.now() - peekAge()`
	 * costs two clock reads and returns `timestamp - δ`, and a δ that differs
	 * between the before- and after-call evaluations made the supersession guard
	 * fire on a write that never happened.
	 */
	private usageCacheWrittenAt(accountId: string): number {
		return usageCache.peekWrittenAt(accountId) ?? Number.NEGATIVE_INFINITY;
	}

	/**
	 * Book a consume attempt into the `codex_reset_credit_events` ledger. Auto
	 * attempts (request.autoApply) resolve their pre-claimed pending row;
	 * manual attempts insert a one-shot resolved event. A FAILED auto attempt
	 * deliberately writes NOTHING — the pending row must stay pending so the
	 * next scheduler tick retries with the SAME idempotency key. Ledger writes
	 * must never break the consume flow, so every error is swallowed and logged.
	 */
	private async recordResetCreditLedger(
		accountId: string,
		accountName: string,
		request: CodexRateLimitResetCreditConsumeRequest,
		status: Exclude<CodexResetCreditEventStatus, "pending">,
		windowsReset: number | null,
		errorMessage: string | null,
	): Promise<void> {
		try {
			if (request.autoApply) {
				// Transport/validation failures keep the pending auto row for a
				// same-key retry; only business outcomes resolve it.
				if (status === "failed") return;
				await this.ctx.dbOps.resolveCodexResetCreditAttempt(
					request.autoApply.ledgerRowId,
					status,
					windowsReset,
					null,
				);
			} else {
				await this.ctx.dbOps.recordManualCodexResetCreditEvent({
					accountId,
					accountName,
					creditId: request.creditId ?? null,
					idempotencyKey: request.idempotencyKey,
					status,
					windowsReset,
					errorMessage,
				});
			}
		} catch (error) {
			log.error(
				`Failed to record reset-credit ledger event for '${accountName}' (status ${status}):`,
				error,
			);
		}
	}

	/**
	 * Record a failed consume attempt (manual only — auto rows stay pending)
	 * and produce the failed dispatch outcome.
	 */
	private async failResetCreditConsume(
		accountId: string,
		accountName: string,
		request: CodexRateLimitResetCreditConsumeRequest,
		message: string,
	): Promise<CodexResetCreditConsumeDispatchOutcome> {
		await this.recordResetCreditLedger(
			accountId,
			accountName,
			request,
			"failed",
			null,
			message,
		);
		return { status: "failed", message };
	}

	/**
	 * Consume one earned reset credit for a Codex account. This is the only
	 * coordinator method that performs the state-changing reset action.
	 */
	async consumeResetCredit(
		accountId: string,
		request: CodexRateLimitResetCreditConsumeRequest,
	): Promise<CodexResetCreditConsumeDispatchOutcome> {
		const account = await this.ctx.dbOps.getAccount(accountId);
		if (!account || account.disabled) {
			return this.failResetCreditConsume(
				accountId,
				accountId,
				request,
				`Account ${accountId} not found`,
			);
		}
		if (account.provider !== "codex") {
			return this.failResetCreditConsume(
				accountId,
				account.name,
				request,
				`Account '${account.name}' is not a Codex account`,
			);
		}
		if (!account.access_token && !account.refresh_token) {
			return this.failResetCreditConsume(
				accountId,
				account.name,
				request,
				`Account '${account.name}' has no tokens — please re-authenticate`,
			);
		}

		let accessToken: string;
		try {
			accessToken = await this.getValidAccessToken(account, this.ctx);
		} catch (error) {
			return this.failResetCreditConsume(
				accountId,
				account.name,
				request,
				`Could not refresh access token for '${account.name}': ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		// Do not let a metadata read begun before the mutation finish afterward and
		// overwrite the post-consume cache with a stale pre-consume snapshot.
		const metadataRead = this.resetCreditsInflight.get(accountId);
		if (metadataRead) {
			try {
				await metadataRead;
			} catch {
				// The consume attempt remains valid even if the preceding read failed.
			}
		}

		// Last look before the mutation, after every await above: an account
		// given a usage ceiling meanwhile never auto-applies. Nothing has been
		// sent, so the applier may withdraw a fresh claim.
		if (request.autoApply) {
			const current = await this.ctx.dbOps.getAccount(accountId);
			if (current && hasUsageCeiling(usageCeilingsOf(current))) {
				return {
					status: "failed",
					message: `Auto-apply is off for '${account.name}' while it has a usage ceiling`,
					notSent: true,
				};
			}
		}

		let result: CodexRateLimitResetCreditConsumeResult;
		try {
			result = await this.consumeCodexRateLimitResetCredit(
				accessToken,
				request,
			);
		} catch (error) {
			return this.failResetCreditConsume(
				accountId,
				account.name,
				request,
				`Failed to apply a banked reset for '${account.name}': ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		const windowsRestored =
			result.outcome === "reset" || result.outcome === "alreadyRedeemed";
		if (windowsRestored) {
			// The upstream windows just changed. Every coordinator observation
			// ISSUED before this instant (a free-GET read or a native-ping spend
			// still on the wire) carries the PRE-reset snapshot — weekly 100% — and
			// must not apply when it returns: the cache delete below drives the
			// cache write-time guard to -Infinity, which never reads as "advanced",
			// so the sequence guard is the only thing that can stop it.
			// Reserve-and-claim the next sequence so those older reads fail
			// `claimApplication` and are skipped, while reads issued after this
			// point apply normally. Without this a stale exhausted reading could
			// resurface and authorize a second redemption (the weekly-limit trigger
			// reads it, and the pool-availability check treats this account as
			// still exhausted). Both happen SYNCHRONOUSLY, the instant the outcome
			// is known and before any await: a read issued during the ledger write
			// below is genuinely post-reset and must keep its higher sequence, and
			// a read that applies between the claim and the delete would only be
			// wiped again. The separate reset generation fences real traffic and
			// queued snapshot writes, which do not use the coordinator's sequence.
			this.claimApplication(accountId, this.reserveApplicationSeq(accountId));
			invalidateCodexObservations(accountId);
			clearCodexUsagePersistMemo(accountId);
			usageCache.delete(accountId);
		}

		// A business outcome (reset/nothingToReset/noCredit/alreadyRedeemed) is
		// definitive: resolve the auto row / book the manual event now, before the
		// best-effort cleanup below.
		await this.recordResetCreditLedger(
			accountId,
			account.name,
			request,
			result.outcome,
			result.windowsReset,
			null,
		);

		let localRateLimitStateCleared = false;
		if (windowsRestored) {
			try {
				localRateLimitStateCleared =
					await this.ctx.dbOps.forceResetAccountRateLimit(accountId);
			} catch (error) {
				log.error(
					`Reset was consumed for '${account.name}', but local rate-limit state could not be cleared:`,
					error,
				);
			}
		}
		if (result.outcome === "reset") {
			// The proxy pauses a Codex account with reason 'overage' the moment a
			// response bills paid credits past the spent weekly window. The restored
			// window removes that pause's only reason, and the two automatic resumers
			// (the auto-refresh prime, the load balancer's elapsed-deadline check)
			// both key on a reset deadline the redemption just cleared and the next
			// free read re-stamps a week out — so neither lifts it in time. Lift it
			// here, from the redemption itself. The SQL predicate re-checks the row,
			// so a manual pause applied meanwhile (any other reason) is kept.
			//
			// `reset` ONLY, not `alreadyRedeemed`: that outcome says the windows
			// were restored by an EARLIER attempt whose response was lost, and the
			// account may have spent the restored week since. A pending replay can
			// surface it long after the fact — resuming on it would route a
			// re-exhausted account onto paid credits until the recorder re-pauses it.
			try {
				if (await this.ctx.dbOps.resumeAccountIfOveragePaused(accountId)) {
					log.info(
						`Resumed '${account.name}' from its overage pause: a reset credit restored its usage windows`,
					);
				}
			} catch (error) {
				log.error(
					`Reset was consumed for '${account.name}', but its overage pause could not be lifted:`,
					error,
				);
			}
		}

		let resetMetadataRefreshed = false;
		let availableResetCount: number | null = null;
		try {
			codexRateLimitResetCreditsCache.markAttempt(accountId);
			const { summary } =
				await this.fetchCodexRateLimitResetCredits(accessToken);
			if (summary) {
				codexRateLimitResetCreditsCache.set(accountId, summary);
				resetMetadataRefreshed = true;
				availableResetCount = summary.availableCount;
			}
		} catch (error) {
			log.warn(
				`Reset-credit metadata refresh after consume failed for '${account.name}':`,
				error,
			);
		}

		return {
			status: "completed",
			accountName: account.name,
			result,
			resetMetadataRefreshed,
			availableResetCount,
			localRateLimitStateCleared,
		};
	}

	/**
	 * Refresh the read-only earned-reset summary for one Codex account. This is
	 * deliberately separate from observe(): it sends no model request and has no
	 * consume/redeem capability. Non-forced background callers are TTL/retry
	 * gated; manual usage refreshes force a fresh read.
	 */
	async refreshResetCredits(
		accountId: string,
		force = false,
	): Promise<CodexUsageRefreshOutcome> {
		const existing = this.resetCreditsInflight.get(accountId);
		if (existing) return existing;

		if (!force && !codexRateLimitResetCreditsCache.needsRefresh(accountId)) {
			const cached = codexRateLimitResetCreditsCache.get(accountId);
			return cached
				? {
						success: true,
						message: `Codex banked resets are still fresh (${cached.summary.availableCount} available).`,
					}
				: {
						success: false,
						message:
							"Codex banked-reset refresh is waiting for its retry window.",
					};
		}

		const promise = this.runResetCreditsRefresh(accountId);
		this.resetCreditsInflight.set(accountId, promise);
		this.settleInflight(promise, () => {
			if (this.resetCreditsInflight.get(accountId) === promise) {
				this.resetCreditsInflight.delete(accountId);
			}
		});
		return promise;
	}

	private async runResetCreditsRefresh(
		accountId: string,
	): Promise<CodexUsageRefreshOutcome> {
		const account = await this.ctx.dbOps.getAccount(accountId);
		if (!account || account.disabled) {
			return {
				success: false,
				message: account?.disabled
					? "Account is disabled"
					: `Account ${accountId} not found`,
			};
		}
		if (account.provider !== "codex") {
			return {
				success: false,
				message: `Account '${account.name}' is not a Codex account`,
			};
		}
		if (!account.access_token && !account.refresh_token) {
			return {
				success: false,
				message: `Account '${account.name}' has no tokens — please re-authenticate`,
			};
		}
		// Before ANY network call: a reauth-paused account's refresh token is known
		// rejected, so both the read and its 401 recovery would be wasted traffic.
		if (this.needsReauth(account)) {
			return {
				success: false,
				message: `Codex banked-reset refresh skipped for '${account.name}': the account needs re-authentication.`,
			};
		}

		let accessToken: string;
		try {
			accessToken = await this.getValidAccessToken(account, this.ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				success: false,
				message: `Could not refresh access token for '${account.name}': ${message}`,
			};
		}

		codexRateLimitResetCreditsCache.markAttempt(accountId);
		let { summary, status } =
			await this.fetchCodexRateLimitResetCredits(accessToken);

		// A 401 means THIS token was rejected (not that the account has no
		// metadata): force one rotation and retry exactly once.
		let refreshFailureReason: string | null = null;
		if (!summary && status === 401) {
			const refresh = await this.forceTokenRefreshAfter401(
				account,
				accessToken,
			);
			refreshFailureReason = refresh.failureReason;
			if (refresh.token) {
				({ summary } = await this.fetchCodexRateLimitResetCredits(
					refresh.token,
				));
			}
		}

		if (!summary) {
			const base = `Codex returned no banked-reset status for '${account.name}'`;
			return {
				success: false,
				message: refreshFailureReason
					? `${base}; token refresh failed: ${refreshFailureReason}`
					: base,
			};
		}

		codexRateLimitResetCreditsCache.set(accountId, summary);
		return {
			success: true,
			message: `Banked resets refreshed for '${account.name}' (${summary.availableCount} available).`,
		};
	}

	/**
	 * Observe (and, when authorized, issue) a Codex spend for `accountId` under
	 * `cause`. Concurrent calls for the same account collapse onto one physical
	 * ping + one applicator call; the returned result is shared by all joiners.
	 */
	async observe(
		accountId: string,
		cause: CodexSpendCause,
	): Promise<CodexSpendResult> {
		// 1. Load the fresh full account.
		const account = await this.ctx.dbOps.getAccount(accountId);
		if (!account || account.disabled) {
			return {
				status: "skipped",
				reason: account?.disabled
					? "Account is disabled"
					: `Account ${accountId} not found`,
			};
		}

		// 2. Validate provider + token presence.
		if (account.provider !== "codex") {
			return {
				status: "skipped",
				reason: `Account '${account.name}' is not a Codex account`,
			};
		}
		if (!account.access_token && !account.refresh_token) {
			return {
				status: "skipped",
				reason: `Account '${account.name}' has no tokens — please re-authenticate`,
			};
		}

		// 3. Per-cause gate. A scheduled prime is only allowed while the account
		//    has auto-refresh enabled; manual refresh ignores that flag entirely.
		if (cause === "scheduled-prime" && !account.auto_refresh_enabled) {
			return {
				status: "skipped",
				reason: `Scheduled priming skipped for '${account.name}': auto-refresh disabled`,
			};
		}

		// 4. Join or establish the account's in-flight spend. Everything from the
		//    map lookup to the map.set below runs synchronously (no await), so two
		//    concurrent callers can never both establish — the later one always
		//    joins the shared physical request and shares its result.
		const existing = this.inflight.get(accountId);
		if (existing) {
			existing.causes.add(cause);
			return existing.promise;
		}

		const causes = new Set<CodexSpendCause>([cause]);
		const promise = this.runSharedSpend(accountId, account, causes);
		const entry: InflightSpend = { causes, promise };
		this.inflight.set(accountId, entry);
		// Clear the entry once settled, guarded by identity so a superseding entry
		// (should one ever exist) is never deleted out from under itself.
		this.settleInflight(promise, () => {
			if (this.inflight.get(accountId) === entry) {
				this.inflight.delete(accountId);
			}
		});
		return promise;
	}

	/**
	 * Manual "refresh usage" click. ZERO-COST: it reads the FREE
	 * `GET /wham/usage` status ({@link readUsageStatus}) and the separate free
	 * reset-credit summary — it NEVER issues a quota-spending native ping, and it
	 * NEVER falls back to one on failure. On a read failure the prior usage cache
	 * is left untouched and the failure is reported to the caller.
	 *
	 * The two free reads run concurrently; the usage read LEADS the returned
	 * {@link CodexUsageRefreshOutcome} (matching the dashboard contract), while the
	 * reset-credit read keeps its own detailed metadata cache warm (its per-credit
	 * expiries are needed for auto-apply and are NOT derivable from the usage
	 * summary count).
	 *
	 * BOTH halves determine `success`: a discarded reset-credit failure used to be
	 * reported to the operator as a clean refresh, hiding exactly the 401 this
	 * method now recovers from.
	 */
	async refreshManual(accountId: string): Promise<CodexUsageRefreshOutcome> {
		const [usage, credits] = await Promise.all([
			this.readUsageStatus(accountId),
			this.refreshResetCredits(accountId, true),
		]);

		if (usage.success && credits.success) return usage;
		if (usage.success) {
			return {
				success: false,
				message: `${usage.message} — banked-reset refresh failed: ${credits.message}`,
			};
		}
		return {
			success: false,
			message: credits.success
				? usage.message
				: `${usage.message} — banked-reset refresh also failed: ${credits.message}`,
		};
	}

	/**
	 * Read the FREE `GET /wham/usage` status for `accountId` and apply it to the
	 * usage cache. Concurrent callers for the same account share ONE physical GET
	 * via {@link readInflight} (a SEPARATE map from the spend dedup — a read can
	 * never join or authorize a native-ping spend). Never spends quota.
	 *
	 * `pollRead` names a scheduled poll's read; the reading this read writes
	 * carries it to the usage cache. A poll that joins an unnamed read in
	 * flight names it: the poll re-arms after it.
	 */
	async readUsageStatus(
		accountId: string,
		pollRead: symbol | null = null,
	): Promise<CodexUsageRefreshOutcome> {
		const existing = this.readInflight.get(accountId);
		if (existing) {
			if (pollRead !== null && existing.origin.pollRead === null)
				existing.origin.pollRead = pollRead;
			return existing.promise;
		}

		const origin: UsageReadOrigin = { pollRead };
		const promise = this.runUsageStatusRead(accountId, origin);
		this.readInflight.set(accountId, { promise, origin });
		this.settleInflight(promise, () => {
			if (this.readInflight.get(accountId)?.promise === promise) {
				this.readInflight.delete(accountId);
			}
		});
		return promise;
	}

	private async runUsageStatusRead(
		accountId: string,
		origin: UsageReadOrigin,
	): Promise<CodexUsageRefreshOutcome> {
		const account = await this.ctx.dbOps.getAccount(accountId);
		if (!account || account.disabled) {
			return {
				success: false,
				message: account?.disabled
					? "Account is disabled"
					: `Account ${accountId} not found`,
			};
		}
		if (account.provider !== "codex") {
			return {
				success: false,
				message: `Account '${account.name}' is not a Codex account`,
			};
		}
		if (!account.access_token && !account.refresh_token) {
			return {
				success: false,
				message: `Account '${account.name}' has no tokens — please re-authenticate`,
			};
		}

		// Every access-token GENERATION this read legitimately spans, used by the
		// guard below to reject a result that outlived its own credentials. The
		// PRE-call token belongs in the set too: a rotation updates the live account
		// object immediately but persists fire-and-forget, so the stored row may
		// still hold this value long after the rotation. It is seeded
		// UNCONDITIONALLY — for a refresh-token-only account (accepted above) the
		// pre-call generation IS the absence of a stored token, and dropping it
		// would make that account's own lagging row look like a foreign change.
		const tokenGenerations = new Set<string | null>();
		tokenGenerations.add(account.access_token ?? null);

		let accessToken: string;
		try {
			accessToken = await this.getValidAccessToken(account, this.ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				success: false,
				message: `Could not refresh access token for '${account.name}': ${message}`,
			};
		}
		tokenGenerations.add(accessToken);

		const reauthPaused = this.needsReauth(account);
		let chatgptAccountId = this.readChatgptAccountId(accessToken);
		// Reserve this read's application sequence at the moment its network call is
		// ISSUED — pairs with the native-ping spend's reservation so a read that
		// BEGAN before a later spend APPLIED cannot overwrite the newer state. The
		// ORIGINAL reservation is kept across a 401 retry: the retry is the same
		// logical read, and re-reserving would let it jump ahead of an observation
		// issued while the first attempt was in flight.
		const applicationSeq = this.reserveApplicationSeq(accountId);
		// Absolute write time of the cache entry this read is about to supersede.
		const writtenAtBefore = this.usageCacheWrittenAt(accountId);
		// Issue instant, captured BEFORE the network round-trip: the recovery
		// stale-guard bound. A real-traffic 429 landing while this GET is in
		// flight must never be cleared by this (older) observation. Like the
		// application sequence above it is NOT re-captured for the 401 retry — the
		// retry is the same logical read, and the FIRST issue instant is the
		// conservative bound.
		const issuedAtMs = Date.now();
		// The token the read actually used. The 401 path below passes
		// `refresh.token` straight into the retry and never assigns it back to
		// `accessToken`, so the local variable can still hold the token the
		// provider just rejected — useless to anything that runs afterwards.
		let usedAccessToken = accessToken;
		let status = await this.fetchCodexUsageStatus({
			accessToken,
			chatgptAccountId,
		});

		// A 401 on a token that has not expired means the token itself was rejected
		// (observed after a ChatGPT plan upgrade). Force ONE rotation and retry
		// exactly once — but never for an account already paused for reauth, whose
		// refresh token the provider has itself rejected.
		let refreshFailureReason: string | null = null;
		if (!status.ok && status.status === 401 && !reauthPaused) {
			const refresh = await this.forceTokenRefreshAfter401(
				account,
				accessToken,
			);
			refreshFailureReason = refresh.failureReason;
			if (refresh.token) {
				// This read's OWN rotation is not a foreign credential change: record
				// the new token as one more generation the result may be measured
				// against (the previous ones stay valid — this rotation's durable write
				// is also fire-and-forget).
				tokenGenerations.add(refresh.token);
				chatgptAccountId = this.readChatgptAccountId(refresh.token);
				usedAccessToken = refresh.token;
				status = await this.fetchCodexUsageStatus({
					accessToken: refresh.token,
					chatgptAccountId,
				});
			}
		}

		// Fail-clean: any non-200 / parse error / network throw keeps the prior
		// cache untouched and reports failure. NO native-ping fallback (that would
		// spend quota and defeat the point of the free read).
		if (!status.ok) {
			const base = `Codex usage read failed for '${account.name}' (status ${
				status.status ?? "network error"
			})`;
			if (status.status === 401 && reauthPaused) {
				return {
					success: false,
					message: `${base}; the account needs re-authentication.`,
				};
			}
			return {
				success: false,
				message: refreshFailureReason
					? `${base}; token refresh failed: ${refreshFailureReason}`
					: `${base}.`,
			};
		}
		// A read that yielded NO windows is still applied: recovery from a cooldown
		// is driven by `allowed`/`limit_reached`, not by the windows, and it is the
		// only channel an idle account has. The window-less outcome is reported
		// AFTER the applicator has run (see below), so the poller's back-off
		// semantics are unchanged while the recovery is not lost.

		// Supersession guards. Two independent channels can have written fresher
		// state while this GET (and its 401 retry) was in flight:
		//
		//  - Another COORDINATOR observation (SF1): a scheduled prime that opened a
		//    NEW 5h window reserves a higher sequence; claimApplication rejects this
		//    older read.
		//  - A REAL-TRAFFIC response: applyCodexObservation on the request pipeline
		//    deliberately does NOT participate in the sequence guard, so it is only
		//    visible as a newer cache write time.
		//
		// Either way, applying this now-stale snapshot would clobber the fresher
		// cache + persisted rate_limit_reset and could clear a cooldown the newer
		// observation just set. Skip the application but still report a successful
		// read (the GET itself succeeded). The cache check runs FIRST because it has
		// no side effects, whereas claimApplication records the claim.
		if (
			this.usageCacheWrittenAt(accountId) > writtenAtBefore ||
			!this.claimApplication(accountId, applicationSeq)
		) {
			return {
				success: true,
				message: `Usage read for '${account.name}' superseded by a newer observation; kept the fresher state.`,
			};
		}

		// A THIRD channel that neither check above can see: re-authentication. It
		// installs new credentials and deliberately DELETES the usage cache entry and
		// the persisted columns — and a delete drives `usageCacheWrittenAt` to
		// -Infinity, which never reads as "advanced". Applying now would repopulate
		// exactly the state the reauth cleared, from a read issued under credentials
		// that no longer exist. The row's ACCESS token is the generation marker,
		// NULL included: for a refresh-token-only account an absent stored token is
		// itself a valid pre-rotation generation, not a missing one. It is matched
		// against EVERY generation this read legitimately spanned — not just the
		// latest one: the durable write of a rotation is enqueued fire-and-forget
		// (see refreshAccessTokenSafe in token-manager), so the row lags the
		// in-memory account by design and a lagging row is NOT a credential change. Only a token this read never saw may void it — re-authentication
		// writes its credentials to the DB synchronously, so a reauthed row can
		// never carry one of ours. A row that vanished (account deleted mid-read) is
		// treated the same way.
		const currentAccount = await this.ctx.dbOps.getAccount(accountId);
		if (
			!currentAccount ||
			currentAccount.disabled ||
			!tokenGenerations.has(currentAccount.access_token ?? null)
		) {
			return {
				success: true,
				message: `Usage read for '${account.name}' superseded by a credential change; kept the fresher state.`,
			};
		}
		// The account re-read above yielded the event loop AFTER this read claimed
		// its sequence. A reset-credit redemption that completed in that gap
		// claimed a higher one (see consumeResetCredit) — this snapshot predates
		// the restored windows and would re-store the exhausted reading the reset
		// just cleared. Re-validate the claim before the synchronous apply.
		if (this.lastAppliedSeq.get(accountId) !== applicationSeq) {
			return {
				success: true,
				message: `Usage read for '${account.name}' superseded by a newer observation; kept the fresher state.`,
			};
		}

		const observation = this.applyCodexUsageStatus(account, status, this.ctx, {
			requestAccounting: "none",
			observationStartedAtMs: issuedAtMs,
			pollRead: origin.pollRead,
		});

		// Strictly additive metadata, on the credentials this read just proved
		// work. It never fails the usage read and never touches credential
		// health; `currentAccount` is the row re-read under the supersession
		// guards above, so the throttle sees the freshest checked-at.
		await this.captureSubscription(
			currentAccount,
			usedAccessToken,
			chatgptAccountId,
		);

		if (observation.usage == null) {
			return {
				success: false,
				message: `Codex returned no usage windows for '${account.name}' (status ${status.status}).`,
			};
		}
		const fiveHour = observation.usage?.five_hour?.utilization ?? 0;
		const sevenDay = observation.usage?.seven_day?.utilization ?? 0;
		// The read succeeded even when the account is exhausted (the payload is what
		// we wanted); the message just must not celebrate an exhausted account.
		const message = observation.isRateLimited
			? `Usage refreshed for '${account.name}' — account is rate limited (5h: ${fiveHour}%, 7d: ${sevenDay}%).`
			: `Usage refreshed for '${account.name}' (5h: ${fiveHour}%, 7d: ${sevenDay}%).`;
		return { success: true, message };
	}

	/**
	 * Capture the account's subscription period, at most once per
	 * {@link CODEX_SUBSCRIPTION_CHECK_INTERVAL_MS}.
	 *
	 * The throttle gates on `identity_subscription_checked_at` and nothing else,
	 * and every ATTEMPT stamps it — success, failure and the 404 "this workspace
	 * has no subscription record" alike. Gating on the captured period instead
	 * would re-issue the GET on every 30s poll for an account whose subscription
	 * endpoint 404s, and `identity_captured_at` is unusable because any identity
	 * write advances it, including a token refresh carrying JWT identity.
	 *
	 * Never throws: a fetch or persistence failure is not a usage-read failure,
	 * and it must not touch credential health.
	 */
	private async captureSubscription(
		account: Account,
		accessToken: string,
		chatgptAccountId: string | null,
	): Promise<void> {
		const now = Date.now();
		const checkedAt = account.identity_subscription_checked_at;
		if (
			checkedAt != null &&
			now - checkedAt < CODEX_SUBSCRIPTION_CHECK_INTERVAL_MS
		)
			return;
		// No workspace id means no callable endpoint (it answers 200 with a detail
		// body). Left unstamped deliberately: this costs no request, and a later
		// token rotation may supply the claim.
		if (!chatgptAccountId) return;

		try {
			const subscription = await this.fetchCodexSubscription({
				accessToken,
				chatgptAccountId,
			});

			if (!subscription.ok && !subscription.unsupported) {
				// A failed read states nothing about the period, so only the
				// throttle advances — writing the empty state would erase what an
				// earlier successful read observed.
				await this.ctx.dbOps.touchAccountSubscriptionCheck(account.id, now);
				return;
			}

			// `unsupported` is a reachable negative answer: the absence IS the
			// reading, so it is stored rather than merged away.
			await this.ctx.dbOps.setAccountSubscriptionState(account.id, {
				endsAtMs: subscription.activeUntilMs,
				willRenew: subscription.willRenew,
				graceEndsAtMs: subscription.graceEndsAtMs,
				checkedAtMs: now,
			});

			if (subscription.ok) {
				await this.ctx.dbOps.syncProviderRenewalAnchor(account.id, {
					endsAtMs: subscription.activeUntilMs,
					cadence: renewalCadenceFromBillingPeriod(subscription.billingPeriod),
					graceEndsAtMs: subscription.graceEndsAtMs,
				});
			}

			// An active, non-delinquent subscription is the evidence that lifts a
			// pause the request path set. Scoped to that one reason, so a manual or
			// overage pause is never lifted here.
			//
			// Every clause demands a POSITIVE reading: `ok` means only that the
			// body parsed, so an unknown delinquency and a missing period end are
			// silence, not an all-clear. A partial `{"plan_type":"team"}` — which
			// the parser accepts by design — must leave the pause standing; an
			// operator can always resume by hand.
			const isActive =
				subscription.ok &&
				subscription.isDelinquent === false &&
				subscription.activeUntilMs !== null &&
				subscription.activeUntilMs > now;
			if (isActive) {
				const resumed = await this.ctx.dbOps.resumeAccountIfPausedWithReason(
					account.id,
					PAUSE_REASON_SUBSCRIPTION_EXPIRED,
				);
				if (resumed) {
					log.info(
						`Resumed '${account.name}': the provider reports an active subscription again`,
					);
				}
			}
		} catch (error) {
			log.warn(
				`Could not capture the subscription for '${account.name}':`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	/**
	 * Record ONE native ping as an `internal_dispatch_spend` row.
	 *
	 * The ping is a real quota spend — it is the operation that STARTS a 5h window
	 * — but it never touches `forwardToClient`, so the response-handler's probe
	 * spend sink (the only other producer of these rows) cannot see it. Without
	 * this call every auto-refresh prime is missing from the series that exists to
	 * account for the proxy's own burn, which is exactly the gap the series was
	 * added to close.
	 *
	 * A synthetic `crypto.randomUUID()` id, because this dispatch has no
	 * `forwardToClient` request id to key on and nothing else in the database
	 * refers to it.
	 *
	 * Every token field is NULL, and that is a reading rather than a gap:
	 * `sendCodexNativePing` deliberately cancels the response body to bound
	 * generation, so no usage is ever parsed and there is nothing to report. A
	 * zero would claim the provider said zero.
	 */
	private recordNativePingSpend(
		account: Account,
		httpStatus: number,
		startedAt: number,
		completedAt: number,
	): void {
		const row: InternalDispatchSpendRow = {
			id: crypto.randomUUID(),
			accountId: account.id,
			source: "auto-refresh",
			model: CODEX_PING_MODEL,
			httpStatus,
			startedAt,
			completedAt,
			inputTokens: null,
			outputTokens: null,
			cacheReadInputTokens: null,
			cacheCreationInputTokens: null,
		};
		const accepted = this.ctx.asyncWriter.enqueue(() =>
			this.ctx.dbOps.saveInternalDispatchSpend(row),
		);
		if (!accepted) {
			log.warn(
				`Dropped internal dispatch spend row for request ${row.id} ` +
					`(account=${account.name}, source=auto-refresh): the metadata write queue is at capacity`,
			);
		}
	}

	/**
	 * The shared spend body: token → last-moment scheduled gate → single native
	 * ping → single rate-limit parse → single applicator call. Runs once per
	 * in-flight entry; every joined cause observes its result.
	 */
	private async runSharedSpend(
		accountId: string,
		account: Account,
		causes: Set<CodexSpendCause>,
	): Promise<CodexSpendResult> {
		// 5. Obtain a valid access token (may perform a network refresh).
		let accessToken: string;
		try {
			accessToken = await this.getValidAccessToken(account, this.ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				status: "failed",
				message: `Could not refresh access token for '${account.name}': ${message}`,
			};
		}

		// 6. Last-moment scheduled gate. If the only authorizing cause is a
		//    scheduled prime, re-read the account: the operator may have disabled
		//    auto-refresh during the (possibly slow) token refresh, in which case
		//    the prime must be suppressed WITHOUT issuing a request. A joined
		//    manual-refresh cause is explicit operator consent and authorizes the
		//    single request even if scheduling was disabled meanwhile.
		//    The same consent overrides the usage ceiling, which holds back
		//    automatic spends only.
		if (!causes.has("manual-refresh")) {
			const fresh = await this.ctx.dbOps.getAccount(accountId);
			if (fresh?.disabled || !fresh?.auto_refresh_enabled) {
				return {
					status: "skipped",
					reason: `Scheduled priming suppressed for '${account.name}': auto-refresh disabled`,
				};
			}
			if (isHeldAtUsageCeiling(fresh)) {
				return {
					status: "skipped",
					reason: `Scheduled priming suppressed for '${account.name}': held at its usage ceiling`,
				};
			}
		}

		// 7. Issue the single native ping (the ONLY transport — no translated
		//    fallback on failure).
		const endpoint = account.custom_endpoint ?? CODEX_DEFAULT_ENDPOINT;
		// Reserve this spend's application sequence at the instant its native ping
		// is ISSUED — pairs with the free-GET read's reservation so whichever
		// observation was issued LATER wins the cache/DB (see claimApplication).
		const applicationSeq = this.reserveApplicationSeq(accountId);
		// Issue instant, captured BEFORE the network round-trip: the recovery
		// stale-guard bound (see the free-GET path above).
		const issuedAtMs = Date.now();
		let response: Response;
		try {
			response = await this.sendCodexNativePing(accessToken, endpoint);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				status: "failed",
				message: `Codex request failed for '${account.name}': ${message}`,
			};
		}
		// Booked BEFORE any of the interpretation below, and outside every guard
		// that follows: the quota was spent the moment the ping was answered, so no
		// supersession check, cooldown decision or applicator skip may suppress the
		// record of it. `issuedAtMs` is the pre-call clock read this row wants; the
		// body is already fully cancelled inside the transport, so "now" is the
		// completion instant. A transport THROW is deliberately not recorded — there
		// is no status, and no evidence the request reached the backend.
		this.recordNativePingSpend(
			account,
			response.status,
			issuedAtMs,
			Date.now(),
		);

		// 8. Parse rate-limit ONCE with the codex provider.
		const provider = this.getProvider("codex");
		if (!provider) {
			return {
				status: "failed",
				message: "Codex provider is not registered",
			};
		}
		const rateLimitInfo = provider.parseRateLimit(response);

		// 9. Apply the observation ONCE. Scheduled priming wins the accounting
		//    tie-break so a shared prime+manual spend is counted exactly once
		//    (count-only); a manual-only spend is never counted (none). The
		//    applicator owns the 429 cooldown and (for these non-real-traffic
		//    sources) the success-cooldown recovery. On a success (non-429) we
		//    MUST skip the cooldown action — applyRateLimitCooldown keys off the
		//    upstream reset time, which is always future on a healthy Codex
		//    response, so applying it would wrongly cool down a live account.
		const hasScheduled = causes.has("scheduled-prime");
		const source: CodexObservationSource = hasScheduled
			? "scheduled-prime"
			: "manual-refresh";
		const requestAccounting: CodexRequestAccounting = hasScheduled
			? "count-only"
			: "none";
		const rateLimitAction: CodexRateLimitAction =
			response.status === 429 ? { kind: "apply" } : { kind: "skip" };

		// Cross-transport ordering guard (SF1): if a newer observation for this
		// account already applied while this ping was in flight, skip the ENTIRE
		// application (cache/reset persistence, 429 cooldown, and success recovery)
		// so a stale snapshot cannot overwrite the fresher state. The transport
		// status is still reported to the caller. Skipping also drops this spend's
		// request-count increment — an accepted one-request undercount in this rare
		// reverse-completion race, in exchange for never clobbering newer state.
		if (!this.claimApplication(accountId, applicationSeq)) {
			log.debug(
				`Codex spend for '${account.name}' [${[...causes].join("+")}] superseded by a newer observation (status=${response.status}); skipped application.`,
			);
			return {
				status: "completed",
				responseOk: response.ok,
				responseStatus: response.status,
				accountName: account.name,
				observation: {
					usage: null,
					effectiveCredits: null,
					earliestResetMs: null,
					windowRolledOver: false,
					isRateLimited: rateLimitInfo.isRateLimited,
					responseStatus: response.status,
				},
			};
		}

		const observation = this.applyCodexObservation(
			account,
			response,
			this.ctx,
			{
				source,
				rateLimitInfo,
				requestAccounting,
				rateLimitAction,
				successRecovery: "scheduled-prime",
				observationStartedAtMs: issuedAtMs,
			},
		);

		log.debug(
			`Codex spend for '${account.name}' [${[...causes].join("+")}]: status=${response.status}, 5h=${observation.usage?.five_hour?.utilization ?? "n/a"}%, 7d=${observation.usage?.seven_day?.utilization ?? "n/a"}%`,
		);

		// 10. Return the raw observation for caller-specific interpretation.
		return {
			status: "completed",
			responseOk: response.ok,
			responseStatus: response.status,
			accountName: account.name,
			observation,
		};
	}
}
