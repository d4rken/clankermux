/**
 * Codex reset-credit auto-applier — opt-in per-account automation that redeems
 * an earned usage-limit reset credit shortly before it expires, backed by the
 * durable `codex_reset_credit_events` claim/resolve ledger.
 *
 * Design notes:
 *  - Two independent per-account OPT-IN triggers:
 *      EXPIRY (`codex_auto_apply_reset_credits_enabled`) — redeem a credit
 *      shortly before it expires; and
 *      WEEKLY-LIMIT (`codex_auto_apply_reset_on_weekly_limit_enabled`) —
 *      redeem a credit when the cached 7-day usage window is exhausted
 *      (>= 100%) and no other usable Codex account has quota available or
 *      unknown usage,
 *      rate-limited by a 1h cooldown anchored on the last auto
 *      resolution (reset/alreadyRedeemed/nothingToReset) so stale usage data
 *      can't drain credits back-to-back and a stuck 100% reading can't hammer
 *      the redeem endpoint every tick. When both
 *      triggers apply to the same credit the audit cause is "expiry" (the
 *      more urgent reason — the credit was about to be lost anyway).
 *    A redemption starts a fresh 7-day window, forfeiting the natural reset,
 *    so a credit gains only the time until that reset. The weekly trigger
 *    therefore needs at least {@link RESET_CREDIT_WEEKLY_LIMIT_MIN_GAIN_MS} of
 *    it, and a tick redeems for at most one weekly-exhausted account: the one
 *    whose natural reset is farthest away.
 *    Expiry protection includes paused accounts. Weekly redemption skips any
 *    pause the restored window cannot lift — everything except an overage
 *    pause that auto-resume will clear (see {@link weeklyResetCanLiftPause}).
 *    Disabled and needs-reauth accounts are excluded from both triggers.
 *  - Two-phase tick per candidate: DISCOVERY runs on the cheap TTL-gated cache
 *    read; only when discovery says "consume" does CONFIRMATION force a fresh
 *    metadata read and re-run every gate (last-moment toggle flip, credit
 *    vanished/redeemed elsewhere) before touching the ledger.
 *  - The ledger claim happens BEFORE the dispatch so a crash mid-consume
 *    retries with the SAME idempotency key (the pending row is reused). The
 *    applier never resolves ledger rows — the spend coordinator does that when
 *    the consume yields a business outcome; a dispatch failure/throw leaves the
 *    row pending on purpose. The one exception is a fresh claim the registry
 *    refused before sending (`notSent`): nothing is uncertain, so the claim is
 *    withdrawn instead of replayed past every gate.
 *  - One fresh claim per account per tick: the next near-expiry credit is
 *    picked up on a later tick once the first attempt resolves. A pending
 *    attempt is replayed first; after it, only a different credit's expiry may
 *    claim, and a pending weekly-limit attempt holds the tick's weekly slot
 *    even when a failed reconcile read defers its replay.
 *  - Everything is injectable ({@link CodexResetCreditApplyDeps}) so tests use
 *    plain doubles + a fake clock — no mock.module.
 */

import {
	hasUsageCeiling,
	intervalManager,
	PAUSE_REASON_NEEDS_REAUTH,
} from "@clankermux/core";
import type {
	CodexResetCreditAutoClaim,
	CodexResetCreditEventRow,
	DatabaseOperations,
} from "@clankermux/database";
import { Logger } from "@clankermux/logger";
import {
	type CodexRateLimitResetCredit,
	type CodexRateLimitResetCreditsCacheEntry,
	codexRateLimitResetCreditsCache,
	getAccountCapacitySignal,
	type UsageData,
	usageCache,
} from "@clankermux/providers";
import {
	type Account,
	type CodexRateLimitResetCreditConsumeRequest,
	usageCeilingsOf,
} from "@clankermux/types";
import { cooldownRulesOutAlternative } from "./banked-reset-alternative";
import {
	type CodexResetCreditConsumeDispatchOutcome,
	consumeCodexResetCreditForAccount,
} from "./handlers/token-manager";
import { isHeldAtUsageCeiling, resolveUsageCeiling } from "./usage-ceiling";

const log = new Logger("CodexResetCreditApplier");

/** Apply window: act once a credit is within 10 minutes of expiring. */
export const RESET_CREDIT_AUTO_APPLY_LEAD_MS = 10 * 60 * 1_000;
/** Tick cadence (1 min) — comfortably inside the 10-minute lead window. */
export const RESET_CREDIT_AUTO_APPLY_TICK_MS = 60_000;
/**
 * Weekly-limit trigger cooldown: after ANY cooldown-anchoring auto resolution
 * (`reset`/`alreadyRedeemed`/`nothingToReset`), the weekly-limit trigger stays
 * quiet for an hour. The 7-day used percent it consumes is a cache that may
 * lag the applied reset, so without this floor a stale "100%" reading would
 * drain a second (and third…) credit back-to-back — and a `nothingToReset`
 * outcome (which re-arms the claim) would otherwise retry the redeem endpoint
 * every tick while weekly usage stays >= 100%. Gates ONLY the weekly-limit
 * trigger; the EXPIRY trigger ignores it entirely.
 */
export const RESET_CREDIT_WEEKLY_LIMIT_COOLDOWN_MS = 60 * 60 * 1_000;
/**
 * Weekly-limit trigger minimum gain: skip redemption when the account's own
 * weekly window resets naturally within 12h. The credit is kept for a later
 * exhaustion (or the expiry trigger) instead of buying a few hours.
 */
export const RESET_CREDIT_WEEKLY_LIMIT_MIN_GAIN_MS = 12 * 60 * 60 * 1_000;

/** Why a consume fired: the ledger's audit `cause`. */
export type ResetCreditApplyCause = "expiry" | "weekly-limit";

/**
 * What the applier should do for one account right now. `expiresAt` is the
 * credit's expiry in unix SECONDS (the ledger's `credit_expires_at` unit);
 * null = a non-expiring credit (only reachable via the weekly-limit trigger).
 */
export type ResetCreditApplyDecision =
	| {
			action: "consume";
			creditId: string;
			expiresAt: number | null;
			cause: ResetCreditApplyCause;
	  }
	| {
			action: "skip";
			reason:
				| "account-disabled"
				| "toggle-disabled"
				| "not-codex"
				| "needs-reauth"
				| "no-tokens"
				| "usage-ceiling"
				| "no-credit-near-expiry"
				| "weekly-not-exhausted"
				| "weekly-reset-unknown"
				| "natural-reset-soon"
				| "other-account-available"
				| "pending-attempt"
				| "paused"
				| "cooldown"
				| "no-credit-available"
				| "already-resolved";
	  };

type ResetCreditSkip = Extract<ResetCreditApplyDecision, { action: "skip" }>;

/**
 * Whether a restored weekly window can lift this account's pause.
 *
 * Only the proxy's OWN overage pause qualifies: `auto_pause_on_overage_enabled`
 * AND `pause_reason` IN (NULL, 'overage') — the rule the auto-refresh
 * scheduler's post-prime resume applies. The account was paused because a
 * response billed paid credits past its spent week; the reset un-spends the
 * week, and the redemption itself lifts that pause
 * (`CodexSpendCoordinator.consumeResetCredit` →
 * `resumeAccountIfOveragePaused`), so the credit buys routing within the
 * minute. Every other pause — manual, failure threshold, subscription expiry,
 * a reason this code has never seen — keeps the account out of routing after
 * the reset, and the credit is better kept for the expiry trigger or a later
 * exhaustion. Unpaused accounts pass.
 */
export function weeklyResetCanLiftPause(
	account: Pick<
		Account,
		"paused" | "pause_reason" | "auto_pause_on_overage_enabled"
	>,
): boolean {
	if (!account.paused) return true;
	return (
		Boolean(account.auto_pause_on_overage_enabled) &&
		(account.pause_reason == null || account.pause_reason === "overage")
	);
}

/**
 * Pure decision function — no I/O, injectable clock. Shared gates run first:
 * at least one opt-in toggle → codex provider → not needs-reauth (a dead
 * refresh token means no consume can succeed) → holds a refresh token → no
 * usage ceiling (the owner's reserve is never auto-spent). Then each enabled
 * trigger is evaluated, EXPIRY first so a credit that satisfies both is
 * audited under the more urgent cause:
 *
 *  - EXPIRY: `available` credits whose expiry is in the future but within
 *    {@link RESET_CREDIT_AUTO_APPLY_LEAD_MS}, soonest-first.
 *  - WEEKLY-LIMIT: fires only when the cached 7-day used percent is a known
 *    number >= 100 (null/unknown FAILS CLOSED), any pause is one the reset
 *    can lift ({@link weeklyResetCanLiftPause}), the natural weekly reset is a
 *    known time at least {@link RESET_CREDIT_WEEKLY_LIMIT_MIN_GAIN_MS} away,
 *    and no cooldown-anchoring auto resolution happened within
 *    {@link RESET_CREDIT_WEEKLY_LIMIT_COOLDOWN_MS}.
 *    Any
 *    unexpired `available` credit qualifies, soonest-expiring first with
 *    non-expiring credits eligible last.
 *
 * In both triggers, ids the ledger has terminally resolved are skipped (their
 * automation is done). When neither trigger fires, the more specific skip
 * reason wins: an expiry "already-resolved" beats a weekly reason, otherwise
 * the weekly reason (weekly-not-exhausted/cooldown/…) beats the generic
 * "no-credit-near-expiry".
 */
export function decideResetCreditAction(inputs: {
	account: Pick<
		Account,
		| "provider"
		| "disabled"
		| "codex_auto_apply_reset_credits_enabled"
		| "codex_auto_apply_reset_on_weekly_limit_enabled"
		| "pause_reason"
		| "paused"
		| "auto_pause_on_overage_enabled"
		| "refresh_token"
		| "access_token"
		| "usage_ceiling_5h_pct"
		| "usage_ceiling_weekly_pct"
	>;
	credits: CodexRateLimitResetCredit[] | null;
	terminallyResolvedCreditIds: ReadonlySet<string>;
	/** Cached 7-day used percent; null = unknown → weekly trigger stays off. */
	weeklyUsedPercent: number | null;
	/** Cached natural 7-day reset (ms); null = unknown → weekly trigger stays off. */
	weeklyResetsAt: number | null;
	/**
	 * MAX resolved_at (ms) of cooldown-anchoring auto resolutions
	 * (reset/alreadyRedeemed/nothingToReset); null = never. Gates ONLY the
	 * weekly-limit trigger.
	 */
	autoApplyCooldownAnchorAt: number | null;
	/** Current time in ms. */
	now: number;
}): ResetCreditApplyDecision {
	if (inputs.account.disabled)
		return { action: "skip", reason: "account-disabled" };
	const {
		account,
		credits,
		terminallyResolvedCreditIds,
		weeklyUsedPercent,
		weeklyResetsAt,
		autoApplyCooldownAnchorAt,
		now,
	} = inputs;

	const expiryEnabled = account.codex_auto_apply_reset_credits_enabled;
	const weeklyEnabled = account.codex_auto_apply_reset_on_weekly_limit_enabled;
	if (!expiryEnabled && !weeklyEnabled) {
		return { action: "skip", reason: "toggle-disabled" };
	}
	if (account.provider !== "codex") {
		return { action: "skip", reason: "not-codex" };
	}
	if (account.pause_reason === PAUSE_REASON_NEEDS_REAUTH) {
		return { action: "skip", reason: "needs-reauth" };
	}
	if (!account.refresh_token) {
		return { action: "skip", reason: "no-tokens" };
	}
	if (hasUsageCeiling(usageCeilingsOf(account))) {
		return { action: "skip", reason: "usage-ceiling" };
	}

	// Unexpired `available` credits, soonest-expiring first, non-expiring last
	// (an already-expired credit is no longer actionable for EITHER trigger).
	const available = (credits ?? [])
		.flatMap((credit) =>
			credit.status === "available"
				? [{ id: credit.id, expiresAt: credit.expiresAt }]
				: [],
		)
		.filter(({ expiresAt }) => expiresAt === null || expiresAt * 1_000 > now)
		.sort(
			(a, b) =>
				(a.expiresAt ?? Number.POSITIVE_INFINITY) -
				(b.expiresAt ?? Number.POSITIVE_INFINITY),
		);

	// EXPIRY trigger — expiring credits inside the lead window.
	let expirySkip: ResetCreditSkip | null = null;
	if (expiryEnabled) {
		const nearExpiry = available.filter(
			(credit): credit is { id: string; expiresAt: number } =>
				credit.expiresAt !== null &&
				credit.expiresAt * 1_000 - now <= RESET_CREDIT_AUTO_APPLY_LEAD_MS,
		);
		if (nearExpiry.length === 0) {
			expirySkip = { action: "skip", reason: "no-credit-near-expiry" };
		} else {
			const survivor = nearExpiry.find(
				({ id }) => !terminallyResolvedCreditIds.has(id),
			);
			if (survivor) {
				return {
					action: "consume",
					creditId: survivor.id,
					expiresAt: survivor.expiresAt,
					cause: "expiry",
				};
			}
			expirySkip = { action: "skip", reason: "already-resolved" };
		}
	}

	// WEEKLY-LIMIT trigger — exhausted 7-day window, cooldown-gated.
	let weeklySkip: ResetCreditSkip | null = null;
	if (weeklyEnabled) {
		if (!weeklyResetCanLiftPause(account)) {
			weeklySkip = { action: "skip", reason: "paused" };
		} else if (weeklyUsedPercent === null || weeklyUsedPercent < 100) {
			// Includes the fail-closed null/unknown case.
			weeklySkip = { action: "skip", reason: "weekly-not-exhausted" };
		} else if (weeklyResetsAt === null) {
			weeklySkip = { action: "skip", reason: "weekly-reset-unknown" };
		} else if (weeklyResetsAt - now < RESET_CREDIT_WEEKLY_LIMIT_MIN_GAIN_MS) {
			weeklySkip = { action: "skip", reason: "natural-reset-soon" };
		} else if (
			autoApplyCooldownAnchorAt !== null &&
			now - autoApplyCooldownAnchorAt < RESET_CREDIT_WEEKLY_LIMIT_COOLDOWN_MS
		) {
			weeklySkip = { action: "skip", reason: "cooldown" };
		} else if (available.length === 0) {
			weeklySkip = { action: "skip", reason: "no-credit-available" };
		} else {
			const survivor = available.find(
				({ id }) => !terminallyResolvedCreditIds.has(id),
			);
			if (survivor) {
				return {
					action: "consume",
					creditId: survivor.id,
					expiresAt: survivor.expiresAt,
					cause: "weekly-limit",
				};
			}
			weeklySkip = { action: "skip", reason: "already-resolved" };
		}
	}

	// Neither trigger fired — surface the most informative skip reason.
	if (expirySkip && weeklySkip) {
		return expirySkip.reason === "already-resolved" ? expirySkip : weeklySkip;
	}
	return (
		expirySkip ?? weeklySkip ?? { action: "skip", reason: "toggle-disabled" }
	);
}

/** Cached 7-day window: used percent and natural reset (ms). */
export interface WeeklyWindowReading {
	usedPercent: number | null;
	resetsAt: number | null;
}

/** A weekly-limit redemption that passed discovery and awaits ranking. */
interface WeeklyProposal {
	candidate: { id: string; name: string };
	pending: CodexResetCreditEventRow | null;
	weeklyResetsAt: number;
	creditExpiresAt: number | null;
}

/**
 * Pick order among weekly proposals: latest natural reset first (the credit
 * gains the most time there), then the soonest-expiring credit.
 */
function compareWeeklyProposals(a: WeeklyProposal, b: WeeklyProposal): number {
	if (a.weeklyResetsAt !== b.weeklyResetsAt)
		return b.weeklyResetsAt - a.weeklyResetsAt;
	if (a.creditExpiresAt === b.creditExpiresAt) return 0;
	if (a.creditExpiresAt === null) return 1;
	if (b.creditExpiresAt === null) return -1;
	return a.creditExpiresAt - b.creditExpiresAt;
}

/**
 * Injectable dependencies for {@link CodexResetCreditApplyScheduler}. Every
 * field is a plain function so tests pass closures/doubles; production wiring
 * comes from {@link createCodexResetCreditApplyScheduler}.
 */
export interface CodexResetCreditApplyDeps {
	/** Enabled Codex accounts with EITHER auto-apply toggle ON (no pause/rate-limit filter). */
	listCandidateAccounts(): Promise<Array<{ id: string; name: string }>>;
	/** Fresh account row for the decision gates (re-read per phase). */
	getAccount(accountId: string): Promise<Account | null>;
	/** Current cached reset-credit metadata (null when never fetched). */
	getCachedCredits(
		accountId: string,
	): CodexRateLimitResetCreditsCacheEntry | null;
	/** Refresh the metadata cache; non-forced is a cheap no-op while fresh. */
	refreshCredits(accountId: string, force: boolean): Promise<boolean>;
	/** Recovery must look at the ledger, even if the credit vanished from metadata. */
	getPendingAttempt(
		accountId: string,
	): Promise<CodexResetCreditEventRow | null>;
	/** Credit ids whose automation the ledger has terminally resolved. */
	getTerminallyResolvedCreditIds(accountId: string): Promise<Set<string>>;
	/**
	 * Cached 7-day window for the weekly-limit trigger. MUST be a pure read (no
	 * network call, no quota spend); either field is null when unknown/stale,
	 * and the trigger fails closed on null.
	 */
	getWeeklyWindow(
		accountId: string,
	): Promise<WeeklyWindowReading> | WeeklyWindowReading;
	/** Re-read the pool before weekly redemption; expiry never consults this gate. */
	hasOtherAvailableCodexAccount(accountId: string): Promise<boolean>;
	/**
	 * MAX resolved_at (ms) of cooldown-anchoring auto resolutions
	 * (reset/alreadyRedeemed/nothingToReset) — the weekly-limit trigger's 1h
	 * cooldown input. The EXPIRY trigger ignores it.
	 */
	getAutoApplyCooldownAnchorAt(accountId: string): Promise<number | null>;
	/** Durably claim (or reuse) the next auto attempt; null = terminal. */
	claimAutoAttempt(input: {
		accountId: string;
		accountName: string;
		creditId: string;
		creditExpiresAt: number | null;
		cause: "expiry" | "weekly-limit";
		now?: number;
	}): Promise<CodexResetCreditAutoClaim | null>;
	/** The registry dispatch (consumeCodexResetCreditForAccount). */
	dispatchConsume(
		accountId: string,
		request: CodexRateLimitResetCreditConsumeRequest,
	): Promise<CodexResetCreditConsumeDispatchOutcome>;
	/** Delete a still-pending ledger row; false when it is gone or resolved. */
	withdrawPendingAttempt(rowId: string): Promise<boolean>;
	/** Injectable clock (ms epoch) for deterministic tests. */
	now?(): number;
}

/**
 * Periodic auto-applier. Each tick, per candidate account:
 *  1) DISCOVERY: non-forced metadata refresh → fresh account + cache + ledger
 *     terminality → {@link decideResetCreditAction}. Skip = done.
 *  2) CONFIRMATION (discovery said consume): FORCED metadata refresh → re-read
 *     everything → re-decide. Still consume → durable ledger claim → dispatch.
 *
 * Expiry consumes confirm during the account loop. Weekly-limit consumes are
 * collected, ranked by {@link compareWeeklyProposals}, and confirmed in that
 * order until one is dispatched; the rest wait for a later tick, where the
 * pool check sees the restored account.
 *
 * Registered through `intervalManager` with `maxConcurrent: 1` so a slow tick
 * can never overlap the next; `immediate: true` catches credits that came near
 * expiry while the server was down. Per-account try/catch so one failure never
 * aborts the tick.
 */
export class CodexResetCreditApplyScheduler {
	private readonly deps: CodexResetCreditApplyDeps;
	private stopInterval: (() => void) | null = null;
	private readonly intervalId = "codex-reset-credit-applier";

	constructor(deps: CodexResetCreditApplyDeps) {
		this.deps = { ...deps };
		this.deps.now ??= Date.now;
	}

	/** Start the applier: immediate catch-up tick, then every minute. */
	start(): void {
		log.info(
			`Codex reset-credit auto-applier starting: immediate tick, then every ${Math.round(RESET_CREDIT_AUTO_APPLY_TICK_MS / 1_000)}s (lead ${Math.round(RESET_CREDIT_AUTO_APPLY_LEAD_MS / 60_000)}min)`,
		);
		this.stopInterval = intervalManager.register({
			id: this.intervalId,
			callback: () => this.tick(),
			intervalMs: RESET_CREDIT_AUTO_APPLY_TICK_MS,
			immediate: true,
			maxConcurrent: 1,
			description:
				"Codex reset-credit auto-applier (expiring-credit + weekly-limit redemption)",
		});
	}

	/** Stop the applier: unregister the interval. */
	stop(): void {
		if (this.stopInterval) {
			this.stopInterval();
			this.stopInterval = null;
		}
	}

	/** One applier tick (exposed for tests / manual triggering). */
	async tick(): Promise<void> {
		let candidates: Array<{ id: string; name: string }>;
		try {
			candidates = await this.deps.listCandidateAccounts();
		} catch (err) {
			log.warn(
				`Reset-credit applier: failed to list candidate accounts: ${err}`,
			);
			return;
		}

		const weekly: WeeklyProposal[] = [];
		let weeklyHeld = false;
		for (const candidate of candidates) {
			try {
				const pass = await this.processAccount(candidate);
				if (pass === "weekly-held") weeklyHeld = true;
				else if (pass) weekly.push(pass);
			} catch (err) {
				// One bad account must not abort the batch — log and move on.
				log.error(
					`Reset-credit applier: failed for account ${candidate.name} (${candidate.id}):`,
					err,
				);
			}
		}

		// A pending weekly attempt is this tick's weekly dispatch while its
		// outcome is unknown, whether or not its replay could be sent.
		if (weeklyHeld) return;
		weekly.sort(compareWeeklyProposals);
		for (const proposal of weekly) {
			const { candidate } = proposal;
			try {
				if (await this.confirmAndDispatch(candidate, proposal.pending)) {
					if (weekly.length > 1) {
						log.info(
							`Reset-credit applier: weekly-limit redemption went to '${candidate.name}' (natural reset ${new Date(proposal.weeklyResetsAt).toISOString()}) out of ${weekly.length} exhausted candidates`,
						);
					}
					return;
				}
			} catch (err) {
				log.error(
					`Reset-credit applier: failed for account ${candidate.name} (${candidate.id}):`,
					err,
				);
			}
		}
	}

	/**
	 * Re-read account + cache + ledger + usage inputs and run the pure decision.
	 * `replayedCreditId` names a pending attempt this tick already handled: that
	 * credit is left out, and only the expiry trigger may act.
	 */
	private async evaluate(
		accountId: string,
		replayedCreditId: string | null,
	): Promise<{
		decision: ResetCreditApplyDecision;
		weeklyResetsAt: number | null;
	} | null> {
		const account = await this.deps.getAccount(accountId);
		if (!account) return null;
		const cached = this.deps.getCachedCredits(accountId);
		const [terminallyResolvedCreditIds, weeklyWindow, cooldownAnchorAt] =
			await Promise.all([
				this.deps.getTerminallyResolvedCreditIds(accountId),
				this.deps.getWeeklyWindow(accountId),
				this.deps.getAutoApplyCooldownAnchorAt(accountId),
			]);
		const weeklyResetsAt = weeklyWindow.resetsAt;
		const decision = decideResetCreditAction({
			account,
			credits:
				cached?.summary.credits?.filter(
					(credit) => credit.id !== replayedCreditId,
				) ?? null,
			terminallyResolvedCreditIds,
			weeklyUsedPercent: weeklyWindow.usedPercent,
			weeklyResetsAt,
			autoApplyCooldownAnchorAt: cooldownAnchorAt,
			now: (this.deps.now ?? Date.now)(),
		});
		if (decision.action !== "consume" || decision.cause !== "weekly-limit") {
			return { decision, weeklyResetsAt };
		}
		if (replayedCreditId !== null) {
			return {
				decision: { action: "skip", reason: "pending-attempt" },
				weeklyResetsAt,
			};
		}
		// Check in BOTH discovery and confirmation, and separately for each
		// candidate. A preceding reset can restore another account during this
		// tick. Keep expiry independent, including when reading the pool fails.
		if (await this.deps.hasOtherAvailableCodexAccount(accountId)) {
			return {
				decision: { action: "skip", reason: "other-account-available" },
				weeklyResetsAt,
			};
		}
		return { decision, weeklyResetsAt };
	}

	/**
	 * Replays a pending attempt, then runs discovery. An expiry consume is
	 * confirmed and dispatched here; a weekly-limit consume is returned for
	 * ranking instead. "weekly-held" means a pending weekly-limit attempt takes
	 * this tick's weekly slot.
	 */
	private async processAccount(candidate: {
		id: string;
		name: string;
	}): Promise<WeeklyProposal | "weekly-held" | null> {
		const { id, name } = candidate;
		const pending = await this.deps.getPendingAttempt(id);
		let replayedCreditId: string | null = null;
		let weeklyHeld = false;
		if (pending) {
			const before = await this.deps.getAccount(id);
			if (!before || before.disabled) return null;
			// A lost response may already have spent this credit. Reconcile it
			// before selecting a different credit for weekly exhaustion.
			const reconciled = await this.deps.refreshCredits(id, true);
			const account = await this.deps.getAccount(id);
			if (
				!account ||
				account.disabled ||
				account.provider !== "codex" ||
				!account.refresh_token ||
				account.pause_reason === PAUSE_REASON_NEEDS_REAUTH ||
				!pending.credit_id
			)
				return null;
			const mayReplay =
				!hasUsageCeiling(usageCeilingsOf(account)) &&
				(pending.cause === "weekly-limit"
					? account.codex_auto_apply_reset_on_weekly_limit_enabled &&
						weeklyResetCanLiftPause(account)
					: account.codex_auto_apply_reset_credits_enabled);
			if (mayReplay) {
				replayedCreditId = pending.credit_id;
				// Its outcome stays unknown until a replay lands, and meanwhile
				// its account still reads as exhausted to every pool check.
				weeklyHeld = pending.cause === "weekly-limit";
				if (reconciled) {
					// Replay the SAME key even when usage recovered or the metadata
					// now says redeemed/missing/expired. This retrieves the uncertain
					// outcome instead of treating a stale 100% reading as permission
					// for credit B.
					await this.dispatchAttempt(
						id,
						name,
						pending.credit_id,
						pending.cause ?? "expiry",
						{
							id: pending.id,
							idempotencyKey: pending.idempotency_key,
							attemptSeq: pending.attempt_seq ?? 1,
							reused: true,
						},
					);
				} else {
					log.debug(
						`Reset-credit applier: reconcile refresh failed for '${name}'; replay of credit ${pending.credit_id} deferred`,
					);
				}
			} else if (!reconciled) {
				// Its credit may already be spent; only other credits may act.
				replayedCreditId = pending.credit_id;
			}
			// A pause the reset can't lift, or a toggle flip, stops a weekly retry
			// but must not disable the independent protection for credits about
			// to expire. Neither may a replay: another credit can lapse while it
			// keeps failing.
		}
		const held = weeklyHeld ? "weekly-held" : null;

		try {
			// Phase 1 — DISCOVERY on the cheap TTL-gated cache read.
			await this.deps.refreshCredits(id, false);
			const evaluated = await this.evaluate(id, replayedCreditId);
			if (!evaluated) {
				log.debug(`Reset-credit applier: account '${name}' vanished mid-tick`);
				return held;
			}
			const { decision: discovery, weeklyResetsAt } = evaluated;
			if (discovery.action === "skip") {
				if (
					discovery.reason === "needs-reauth" ||
					discovery.reason === "already-resolved"
				) {
					log.debug(
						`Reset-credit applier: skipping '${name}' (${discovery.reason})`,
					);
				}
				return held;
			}
			if (discovery.cause === "weekly-limit" && weeklyResetsAt !== null) {
				return {
					candidate,
					pending,
					weeklyResetsAt,
					creditExpiresAt: discovery.expiresAt,
				};
			}
			await this.confirmAndDispatch(candidate, pending, replayedCreditId);
		} catch (err) {
			// A replayed weekly attempt keeps the slot whatever fails after it.
			log.error(
				`Reset-credit applier: discovery failed for account ${name} (${id}):`,
				err,
			);
		}
		return held;
	}

	/**
	 * Phase 2 — CONFIRMATION on a forced fresh read, then claim and dispatch.
	 * The toggle may have been flipped off and the credit may have been
	 * redeemed/expired meanwhile. Returns true once a weekly-limit attempt was
	 * dispatched, whatever its outcome.
	 */
	private async confirmAndDispatch(
		candidate: { id: string; name: string },
		pending: CodexResetCreditEventRow | null,
		replayedCreditId: string | null = null,
	): Promise<boolean> {
		const { id, name } = candidate;
		if (!(await this.deps.refreshCredits(id, true))) {
			log.debug(
				`Reset-credit applier: confirmation refresh failed for '${name}'`,
			);
			return false;
		}
		const confirmed = (await this.evaluate(id, replayedCreditId))?.decision;
		if (!confirmed || confirmed.action !== "consume") {
			log.debug(
				`Reset-credit applier: confirmation aborted for '${name}' (${
					confirmed?.action === "skip" ? confirmed.reason : "account vanished"
				})`,
			);
			return false;
		}
		if (pending && confirmed.cause === "weekly-limit") return false;

		const claim = await this.deps.claimAutoAttempt({
			accountId: id,
			accountName: name,
			creditId: confirmed.creditId,
			creditExpiresAt: confirmed.expiresAt,
			// The decision carries WHY this consume fired ("expiry" when the credit
			// was about to be lost, "weekly-limit" when the 7-day window ran dry) —
			// the ledger persists it for the audit trail.
			cause: confirmed.cause,
			now: (this.deps.now ?? Date.now)(),
		});
		if (!claim) {
			// Terminal credit, or another unresolved account attempt won the race.
			log.debug(
				`Reset-credit applier: claim refused for '${name}' credit ${confirmed.creditId} (terminal or unresolved account attempt)`,
			);
			return false;
		}

		await this.dispatchAttempt(
			id,
			name,
			confirmed.creditId,
			confirmed.cause,
			claim,
		);
		return confirmed.cause === "weekly-limit";
	}

	private async dispatchAttempt(
		id: string,
		name: string,
		creditId: string,
		cause: ResetCreditApplyCause,
		claim: CodexResetCreditAutoClaim,
	): Promise<void> {
		let outcome: CodexResetCreditConsumeDispatchOutcome;
		try {
			outcome = await this.deps.dispatchConsume(id, {
				idempotencyKey: claim.idempotencyKey,
				creditId,
				autoApply: { ledgerRowId: claim.id },
			});
		} catch (err) {
			// Row stays pending → the next tick retries with the SAME key.
			log.warn(
				`Reset-credit applier: dispatch threw for '${name}' credit ${creditId} (attempt ${claim.attemptSeq}); will retry with the same key: ${err instanceof Error ? err.message : String(err)}`,
			);
			return;
		}

		if (outcome.status === "failed") {
			// Nothing reached upstream, so a fresh claim holds no uncertain outcome
			// to retrieve. A replay keeps its row: the original send may have
			// landed.
			if (
				outcome.notSent &&
				!claim.reused &&
				(await this.withdrawUnsentClaim(name, creditId, claim, outcome.message))
			)
				return;
			// Row stays pending → same-key retry on a later tick.
			log.warn(
				`Reset-credit applier: consume failed for '${name}' credit ${creditId} (attempt ${claim.attemptSeq}); will retry with the same key: ${outcome.message}`,
			);
			return;
		}

		log.info(
			`Reset-credit applier: auto-applied for '${name}' credit ${creditId} (cause: ${cause}, attempt ${claim.attemptSeq}, ${claim.reused ? "reused pending claim" : "fresh claim"}, outcome: ${outcome.result.outcome}, windowsReset: ${outcome.result.windowsReset})`,
		);
	}

	private async withdrawUnsentClaim(
		name: string,
		creditId: string,
		claim: CodexResetCreditAutoClaim,
		reason: string,
	): Promise<boolean> {
		let withdrawn: boolean;
		try {
			withdrawn = await this.deps.withdrawPendingAttempt(claim.id);
		} catch (err) {
			log.warn(
				`Reset-credit applier: could not withdraw unsent claim ${claim.id} for '${name}': ${err instanceof Error ? err.message : String(err)}`,
			);
			return false;
		}
		if (withdrawn) {
			log.info(
				`Reset-credit applier: withdrew unsent claim for '${name}' credit ${creditId} (attempt ${claim.attemptSeq}): ${reason}`,
			);
		}
		return withdrawn;
	}
}

/**
 * Production wiring: build a scheduler whose deps come from the live
 * DatabaseOperations, the spend coordinator's read-only metadata refresher,
 * the shared reset-credit cache singleton, and the token-manager consume
 * registry. `overrides` lets callers swap any dep (used by tests and available
 * to server.ts if it ever needs to).
 */
export function createCodexResetCreditApplyScheduler(wiring: {
	dbOps: Pick<
		DatabaseOperations,
		| "getAllAccounts"
		| "getAccount"
		| "getActiveApiKeys"
		| "getPendingCodexResetCreditAttempt"
		| "getTerminallyResolvedCodexResetCreditIds"
		| "claimCodexResetCreditAutoAttempt"
		| "getCodexResetCreditAutoApplyCooldownAnchorAt"
		| "withdrawPendingCodexResetCreditAttempt"
	>;
	coordinator: {
		refreshResetCredits(
			accountId: string,
			force?: boolean,
		): Promise<{ success: boolean }>;
		readUsageStatus(accountId: string): Promise<{ success: boolean }>;
	};
	overrides?: Partial<CodexResetCreditApplyDeps>;
}): CodexResetCreditApplyScheduler {
	const { dbOps, coordinator, overrides } = wiring;
	// One free usage read per unknown alternative per tick, shared by
	// discovery, confirmation and every candidate.
	const usageRefreshAttempts = new Map<string, number>();
	let warnedPendingAttempt: string | null = null;
	const nowMs = overrides?.now ?? Date.now;
	const reachable = (account: Account, now: number) =>
		account.provider === "codex" &&
		!account.disabled &&
		!cooldownRulesOutAlternative(account, now) &&
		account.pause_reason !== PAUSE_REASON_NEEDS_REAUTH &&
		Boolean(
			account.refresh_token ||
				(account.access_token &&
					(!account.expires_at || account.expires_at > now)),
		);
	const usable = (account: Account, now: number) =>
		reachable(account, now) && !account.paused;
	return new CodexResetCreditApplyScheduler({
		listCandidateAccounts: async () =>
			(await dbOps.getAllAccounts())
				.filter(
					(account) =>
						!account.disabled &&
						account.provider === "codex" &&
						(account.codex_auto_apply_reset_credits_enabled ||
							account.codex_auto_apply_reset_on_weekly_limit_enabled),
				)
				.map((account) => ({ id: account.id, name: account.name })),
		getAccount: (accountId) => dbOps.getAccount(accountId),
		getPendingAttempt: (accountId) =>
			dbOps.getPendingCodexResetCreditAttempt(accountId),
		getCachedCredits: (accountId) =>
			codexRateLimitResetCreditsCache.get(accountId),
		refreshCredits: async (accountId, force) => {
			return (await coordinator.refreshResetCredits(accountId, force)).success;
		},
		getTerminallyResolvedCreditIds: (accountId) =>
			dbOps.getTerminallyResolvedCodexResetCreditIds(accountId),
		// The weekly window comes from the in-memory usage poller cache
		// (usageCache) — a pure read that never spends quota. Its get() already
		// evicts entries older than 10 minutes, so a stalled poller degrades to
		// null and the weekly trigger FAILS CLOSED.
		getWeeklyWindow: (accountId) => {
			const week = (usageCache.get(accountId) as UsageData | null)?.seven_day;
			const pct = week?.utilization;
			const resetsAt = week?.resets_at
				? Date.parse(week.resets_at)
				: Number.NaN;
			return {
				usedPercent:
					typeof pct === "number" && Number.isFinite(pct) ? pct : null,
				resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
			};
		},
		hasOtherAvailableCodexAccount: async (accountId) => {
			const [accounts, keys] = await Promise.all([
				dbOps.getAllAccounts(),
				dbOps.getActiveApiKeys(),
			]);
			// A configured account pin has no substitute. Provider-class pins
			// allowing Codex admit the same Codex alternatives as the global pool.
			if (keys.some((key) => key.pinnedAccountId === accountId)) return false;
			const now = nowMs();
			for (const [id, attemptedAt] of usageRefreshAttempts) {
				if (now - attemptedAt >= RESET_CREDIT_AUTO_APPLY_TICK_MS)
					usageRefreshAttempts.delete(id);
			}
			const unknown: Account[] = [];
			for (const account of accounts) {
				if (account.id === accountId || !reachable(account, now)) continue;
				// An expiry claim or a claim whose toggle was disabled may already
				// have landed. Age alone never settles that uncertainty: keep weekly
				// spending held until the attempt resolves, without blocking expiry.
				const pending = weeklyResetCanLiftPause(account)
					? await dbOps.getPendingCodexResetCreditAttempt(account.id)
					: null;
				if (pending) {
					if (warnedPendingAttempt !== pending.id) {
						log.warn(
							`Weekly banked-reset auto-apply held: '${account.name}' (${account.id}) has unresolved reset attempt ${pending.id} (cause: ${pending.cause ?? "unknown"}). Reconcile that attempt before spending another account's credit; elapsed time does not release this hold.`,
						);
						warnedPendingAttempt = pending.id;
					}
					return true;
				}
				if (!usable(account, now)) continue;
				// Check both included-quota windows, irrespective of reset toggles.
				const capacity = getAccountCapacitySignal(
					usageCache.get(account.id),
					account.provider,
					now,
				);
				// A ceiling held on a stale reading gets the same free read.
				const ceiling = resolveUsageCeiling(account, null, now);
				const unread =
					ceiling?.requestBlockers.some(
						(blocker) => blocker.reason === "usage_unknown",
					) ?? false;
				if (!capacity || unread) unknown.push(account);
				else if (capacity.minHeadroom > 0 && ceiling?.eligible !== false)
					return true;
			}
			for (const account of unknown) {
				if (!usageRefreshAttempts.has(account.id)) {
					usageRefreshAttempts.set(account.id, nowMs());
					try {
						// Free GET, bounded by the coordinator's timeout; never a ping.
						await coordinator.readUsageStatus(account.id);
					} catch (error) {
						log.debug(
							`Reset-credit pool usage refresh failed for '${account.name}': ${error}`,
						);
					}
				}
				const current = await dbOps.getAccount(account.id);
				if (!current || !usable(current, nowMs())) continue;
				// Routing holds it whatever its quota, unknown usage included.
				if (isHeldAtUsageCeiling(current, null, nowMs())) continue;
				const capacity = getAccountCapacitySignal(
					usageCache.get(account.id),
					"codex",
					nowMs(),
				);
				// Usage that is still unknown counts as able to serve: a failed
				// read (a 429, say) says nothing about the account's headroom.
				if (!capacity || capacity.minHeadroom > 0) return true;
			}
			warnedPendingAttempt = null;
			return false;
		},
		getAutoApplyCooldownAnchorAt: (accountId) =>
			dbOps.getCodexResetCreditAutoApplyCooldownAnchorAt(accountId),
		claimAutoAttempt: (input) => dbOps.claimCodexResetCreditAutoAttempt(input),
		dispatchConsume: (accountId, request) =>
			consumeCodexResetCreditForAccount(accountId, request),
		withdrawPendingAttempt: (rowId) =>
			dbOps.withdrawPendingCodexResetCreditAttempt(rowId),
		...overrides,
	});
}
