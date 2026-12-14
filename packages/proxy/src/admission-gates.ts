import {
	codexAccountFitsRequestUnmargined,
	getModelFamily,
	isAccountAvailable,
	isProtectedFamily,
	nonRenewingSubscriptionEnd,
	PROTECTED_FAMILY,
	resolveModelMaxContextWindow,
	SAFETY_MARGIN,
	type UsageCeilingBlocker,
	usageCeilingForAxis,
} from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import {
	getFreshPollCapacity,
	getFreshRoutingCapacity,
	getFreshRoutingUsage,
	USAGE_CACHE_TTL_MS,
	usageCache,
} from "@clankermux/providers";
import {
	type Account,
	type RequestMeta,
	type UsageCeilings,
	usageCeilingsOf,
} from "@clankermux/types";
import { getCodexTransientFailureUntil } from "./codex-transient-health";
import { getFamilyWeeklyExhaustedUntil } from "./family-weekly-memo";
import {
	type ContextWindowExcludedBackend,
	FAMILY_WEEKLY_MAX_USAGE_AGE_MS,
	type FamilyWeeklyExcludedAccount,
	type FamilyWeeklyPacedAccount,
	getUsageThrottleUntil,
	isAbsorbablePeer,
	LIVENESS_RESERVE_PROTECTED_HEADROOM_PCT,
	type ProxyContext,
	resolveFamilyWeeklyExclusion,
	resolveFamilyWeeklyPacing,
	resolveLivenessReserveThreshold,
	resolvePoolLivenessDemotion,
} from "./handlers";
import type { SelectionDrop } from "./handlers/account-selector";
import { resolveReservationDemotion } from "./handlers/family-reservation-gate";
import {
	hasCapacityRestoredProbePending,
	wouldSuppressProbe,
} from "./handlers/rate-limit-cooldown";
import { getLastProtectedFamilyDemand } from "./protected-family-demand";
import {
	ANTHROPIC_UPSTREAM_OVERLOAD_KEY,
	getProviderOverloadKey,
	getProviderOverloadUntil,
	isProviderOverloaded,
} from "./provider-overload-cooldown";
import { getAttemptTarget } from "./resolved-route";
import {
	isHeldAtUsageCeiling,
	resolveUsageCeiling,
	type UsageCeilingExcludedAccount,
	usageCeilingRequestFamily,
	usageCeilingRoutingCapacity,
} from "./usage-ceiling";
import { resolveEffectiveWeeklySlope } from "./weekly-burn-slope";

const log = new Logger("Proxy");

// Held accounts already announced at info, so a hold logs once when it starts
// and once when the account next passes the gate, not on every request.
const announcedUsageCeilingHolds = new Set<string>();

function describeUsageCeilingBlockers(
	blockers: UsageCeilingBlocker[],
	ceilings: UsageCeilings,
): string {
	return blockers
		.map((blocker) => {
			const axis = blocker.family
				? `${blocker.axis}:${blocker.family}`
				: blocker.axis;
			if (blocker.reason !== "at_ceiling") return `${axis} ${blocker.reason}`;
			const limit = usageCeilingForAxis(blocker.axis, ceilings);
			return `${axis} at_ceiling ${blocker.utilization}%/${limit}%`;
		})
		.join(", ");
}

/** An account the provider-overload gate excluded, with its block deadline. */
export type ProviderOverloadedAccount = {
	account: Account;
	until: number;
	/**
	 * The model whose bucket actually caused this account to be gated.
	 *
	 * Present when the CALLER resolved a specific model to make the decision —
	 * the attempt loop's late gate keys on the combo override or the request's
	 * logical model, which is not necessarily what `modelForAccount` returns for
	 * an account with per-account model mapping. Without carrying it, the hold
	 * and the terminal re-derive a DIFFERENT bucket: gate skips on sonnet, hold
	 * finds opus closed and retries immediately, terminal refreshes the wrong
	 * deadline.
	 *
	 * Absent (undefined) means "no specific model was resolved" — the
	 * pre-selection gate, which the hold may key by `modelForAccount` as before.
	 */
	gatedModel?: string | null;
};

/**
 * Everything the admission gates need from the request that produced them.
 * Captured ONCE at construction — see {@link createAdmissionGates} for what is
 * deliberately frozen and what is deliberately live.
 */
export interface AdmissionGateDeps {
	/**
	 * The LIVE request metadata object, never a snapshot or a destructured copy
	 * of its fields: it is the identity the frozen route and the session
	 * affinity state are looked up by, and the affinity gate reads
	 * `requestMeta.routing` as it stands at CALL time.
	 */
	requestMeta: RequestMeta;
	/** Calibrated context-window token estimate for this request. */
	gateTokenEstimate: number;
	/**
	 * Whether this is a trusted synthetic probe. Computed in handleProxy (it
	 * needs `req.headers` plus `requestMeta.internal`) and passed in as a plain
	 * boolean.
	 */
	isSyntheticProbeRequest: boolean;
	/** `ctx.config` — the usage-throttle getters are read LIVE on every call. */
	config: ProxyContext["config"];
	strategy?: ProxyContext["strategy"];
}

/** The per-request admission gates, plus the state they accumulate. */
export interface AdmissionGates {
	/** Rebind only when a durable exclusion invalidates the remembered account. */
	reconcileAffinity: (candidates: Account[]) => void;
	/**
	 * When the preceding `applySoftDemotionReorder` held the pinned account back,
	 * returns a callback that moves the pin to the account the reorder put
	 * first, once that account has served the request. Call it right
	 * after the reorder on a fresh selection, never from a hold wake.
	 */
	prepareSoftDemotionFollow: (
		candidates: Account[],
	) => ((served: Account) => void) | null;
	modelForAccount: (account: Account) => string | null;
	/**
	 * Drops every account held at its usage ceiling for this request. First in
	 * the chain: a held account is out whatever the later gates would say.
	 */
	applyUsageCeilingGate: (candidates: Account[]) => Account[];
	/**
	 * Whether the account is held at its usage ceiling for this request. Pure:
	 * for the paths that only ask about an account (what a hold waits on, a
	 * pin's hold candidates, a cooled sibling), so asking records nothing.
	 */
	isUsageCeilingHeld: (account: Account) => boolean;
	/**
	 * {@link isUsageCeilingHeld}, recorded like the gate records it: for a path
	 * about to attempt the account outside the gate chain (a burst hold, a
	 * last-resort loop), where the ceiling is why that alternative stops.
	 */
	excludeIfUsageCeilingHeld: (account: Account) => boolean;
	/** Record an attempt `sendAuthorizedRequest` refused at the ceiling. */
	noteUsageCeilingRefusal: (
		account: Account,
		refusal: Omit<UsageCeilingExcludedAccount, "account">,
	) => void;
	/**
	 * Whether the request could fit the account's full context window, no
	 * safety margin: always for a non-Codex account, which the context gate
	 * never excludes.
	 */
	fitsContextUnmargined: (account: Account) => boolean;
	/**
	 * Whether an authorized alternative of this request was stopped by
	 * something other than its usage ceiling: the overload, throttle or
	 * family-weekly gate, or a selection drop (`drops`) on a cooldown its
	 * ceiling does not hold or that outlasts a dated ceiling. A dropped
	 * account its ceiling also holds is recorded as held either way. A
	 * context exclusion never counts: the
	 * request's size is judged on its own (the size 400).
	 */
	stoppedOtherThanByUsageCeiling: (drops: readonly SelectionDrop[]) => boolean;
	applyProviderOverloadGate: (accounts: Account[]) => {
		available: Account[];
		overloaded: ProviderOverloadedAccount[];
	};
	shouldForwardProviderOverloadIfNoCrossProviderFallback: (
		candidates: Account[],
		index: number,
	) => boolean;
	everyRemainingCandidateUnattemptable: (
		candidates: Account[],
		index: number,
	) => boolean;
	applyUsageThrottling: (accounts: Account[]) => {
		available: Account[];
		throttled: Account[];
	};
	applyContextWindowGate: (candidates: Account[]) => Account[];
	applyFamilyWeeklyGate: (candidates: Account[]) => Account[];
	applySoftDemotionReorder: (candidates: Account[]) => Account[];
	/**
	 * Moves accounts with remembered family exhaustion or transient failures back.
	 * MUST be applied last, after every other gate and reorder — see the comment
	 * on the implementation for why running it earlier lets a later partition
	 * promote the refused account back to the front.
	 */
	applyFailureMemoDemotion: (candidates: Account[]) => Account[];
	/**
	 * Moves the account that issued the request's fallback credit to the front,
	 * when it is still a candidate under the same identity. Applied to the
	 * result of `applyFailureMemoDemotion`: a soft demotion yields to the
	 * credit, a failure memo from that latest pass does not.
	 */
	applyFallbackCreditPlacement: (candidates: Account[]) => Account[];
	/**
	 * Accounts the context-window gate excluded, accumulated with per-account-id
	 * dedup across EVERY gate pass this request makes (main pass, both hold-wake
	 * re-selections, combo fallback).
	 */
	readonly contextExcludedAccounts: readonly ContextWindowExcludedBackend[];
	/** Same accumulate-and-dedup contract for the family-weekly gate. */
	readonly familyWeeklyExcludedAccounts: readonly FamilyWeeklyExcludedAccount[];
	/**
	 * Accounts held at their usage ceiling: by the gate, at the send, or where
	 * an attempt outside the gate chain stopped on one. Same accumulate
	 * contract; a later record for an account replaces its earlier one, so the
	 * terminal reports the latest blockers.
	 */
	readonly usageCeilingExcludedAccounts: readonly UsageCeilingExcludedAccount[];
	/**
	 * Accounts the family-weekly gate held back for PACING (the family is ahead
	 * of an even burn but not yet spent), same accumulate-and-dedup contract.
	 *
	 * Deliberately a separate list from `familyWeeklyExcludedAccounts`: pacing is
	 * throttle evidence (a 529 "come back shortly"), never grounds for the
	 * family-exhausted 429 and its multi-day Retry-After.
	 */
	readonly familyWeeklyPacedAccounts: readonly FamilyWeeklyPacedAccount[];
	/**
	 * Why each demoted account was demoted, as of the LATEST
	 * `applySoftDemotionReorder` call (each call rebuilds it from scratch).
	 */
	readonly softDemotionReasons: ReadonlyMap<string, string>;
}

/** Decisions where the strategy's own pick is the pin; a hold keeps its target. */
const FOLLOWABLE_AFFINITY_DECISIONS = new Set([
	"affinity_hit",
	"affinity_miss",
	"affinity_reassigned",
]);

/**
 * Build the admission gates for ONE request.
 *
 * Per-request rather than module-level because two of the gates own mutable
 * state that must accumulate across every pass a single request makes —
 * `contextExcludedAccounts` and `familyWeeklyExcludedAccounts` are read by the
 * zero-accounts terminals after the main pass, both hold-wake re-selections and
 * the combo fallback have all had their chance to add to them.
 *
 * The combo snapshot is DELIBERATELY frozen at construction: `modelForAccount`
 * keeps using `initialComboInfo` for the whole request, while a hold-wake
 * re-selection passes its FRESH `wakeComboInfo` only to `applyContextWindowGate`
 * / `applyFamilyWeeklyGate` through their `comboInfo` parameter. That asymmetry
 * is existing behavior, preserved here rather than "fixed".
 */
export function createAdmissionGates(deps: AdmissionGateDeps): AdmissionGates {
	const { requestMeta, gateTokenEstimate, isSyntheticProbeRequest, config } =
		deps;

	// The model this account will actually send upstream, read from the frozen
	// route rather than re-derived: the same value the authoritative admission
	// inside proxyWithAccount uses, so a gate and an admission can never target
	// different overload buckets. Throws if the account is not an authorized
	// destination for this request, which is a caller error.
	const modelForAccount = (account: Account): string =>
		getAttemptTarget(requestMeta, account).upstreamModel;

	const usageCeilingExcludedAccounts: UsageCeilingExcludedAccount[] = [];
	// Whether the overload or throttle gate has removed a candidate in any
	// pass; read by `stoppedOtherThanByUsageCeiling`.
	let stoppedByOverloadOrThrottle = false;
	const recordUsageCeilingExclusion = (
		entry: UsageCeilingExcludedAccount,
	): void => {
		const index = usageCeilingExcludedAccounts.findIndex(
			(excluded) => excluded.account.id === entry.account.id,
		);
		if (index >= 0) usageCeilingExcludedAccounts[index] = entry;
		else usageCeilingExcludedAccounts.push(entry);
	};
	// The family the account would serve. An account that is not a destination
	// of this route is judged on its account-wide windows alone.
	const usageCeilingFamilyFor = (account: Account) => {
		try {
			return usageCeilingRequestFamily(modelForAccount(account));
		} catch {
			return null;
		}
	};
	const usageCeilingRefusal = (account: Account, now: number) => {
		const evaluation = resolveUsageCeiling(
			account,
			usageCeilingFamilyFor(account),
			now,
		);
		return evaluation && !evaluation.eligible ? evaluation : null;
	};
	const usageCeilingHold = (account: Account, now: number) => {
		const evaluation = usageCeilingRefusal(account, now);
		if (!evaluation) return null;
		recordUsageCeilingExclusion({
			account,
			blockers: evaluation.requestBlockers,
			recoveryAtMs: evaluation.recoveryAtMs,
			ceilings: usageCeilingsOf(account),
		});
		return evaluation;
	};
	const applyUsageCeilingGate = (candidates: Account[]): Account[] => {
		const now = Date.now();
		const passed: Account[] = [];
		const held: Account[] = [];
		for (const account of candidates) {
			const evaluation = usageCeilingHold(account, now);
			if (!evaluation) {
				passed.push(account);
				if (announcedUsageCeilingHolds.delete(account.id)) {
					log.info(`Usage-ceiling hold ended: ${account.name}`);
				}
				continue;
			}
			held.push(account);
			if (!announcedUsageCeilingHolds.has(account.id)) {
				announcedUsageCeilingHolds.add(account.id);
				log.info(
					`Usage-ceiling hold started: ${account.name} (${describeUsageCeilingBlockers(evaluation.requestBlockers, usageCeilingsOf(account))})`,
				);
			}
		}
		if (held.length > 0) {
			log.debug(
				`Usage-ceiling gate held back ${held.length} account(s): ${held.map((account) => account.name).join(", ")}`,
			);
		}
		return passed;
	};
	const isUsageCeilingHeld = (account: Account): boolean =>
		usageCeilingRefusal(account, Date.now()) !== null;
	const excludeIfUsageCeilingHeld = (account: Account): boolean =>
		usageCeilingHold(account, Date.now()) !== null;
	const noteUsageCeilingRefusal = (
		account: Account,
		refusal: Omit<UsageCeilingExcludedAccount, "account">,
	): void => recordUsageCeilingExclusion({ account, ...refusal });

	const applyProviderOverloadGate = (accounts: Account[]) => {
		const now = Date.now();
		const available: Account[] = [];
		const overloaded: ProviderOverloadedAccount[] = [];

		for (const account of accounts) {
			// Family-scoped read: only buckets relevant to this account's effective
			// model (combo override or request model) gate it — a Haiku-only
			// incident no longer sidelines Sonnet/Opus traffic.
			const overloadedUntil = getProviderOverloadUntil(
				account.provider,
				now,
				modelForAccount(account),
			);
			if (overloadedUntil) {
				overloaded.push({ account, until: overloadedUntil });
				continue;
			}
			available.push(account);
		}

		if (overloaded.length > 0) {
			stoppedByOverloadOrThrottle = true;
			const providers = Array.from(
				new Set(
					overloaded.map(
						({ account, until }) =>
							`${getProviderOverloadKey(account.provider)} until ${new Date(until).toISOString()}`,
					),
				),
			);
			log.debug(
				`Provider-overload gate excluded ${overloaded.length} account(s): ${providers.join(", ")}`,
			);
		}

		return { available, overloaded };
	};

	const shouldForwardProviderOverloadIfNoCrossProviderFallback = (
		candidates: Account[],
		index: number,
	): boolean => {
		const current = candidates[index];
		if (
			!current ||
			getProviderOverloadKey(current.provider) !==
				ANTHROPIC_UPSTREAM_OVERLOAD_KEY
		) {
			return false;
		}
		const currentOverloadKey = getProviderOverloadKey(current.provider);
		const now = Date.now();
		return !candidates
			.slice(index + 1)
			.some(
				(account) =>
					getProviderOverloadKey(account.provider) !== currentOverloadKey &&
					!isProviderOverloaded(
						account.provider,
						now,
						modelForAccount(account),
					),
			);
	};

	/**
	 * True when every candidate AFTER `index` would be refused before it could
	 * ever reach upstream — by the account's own cooldown, by the single-flight
	 * recovery-probe gate, by the provider-overload gate, or by its usage
	 * ceiling — so this attempt is
	 * the request's last realistic one and its real 529 body must be FORWARDED,
	 * not discarded.
	 *
	 * Scope: the same-provider case is already covered by
	 * {@link shouldForwardProviderOverloadIfNoCrossProviderFallback}. The residual
	 * gap this closes is a MIXED-provider pool — e.g. [A(anthropic), B(codex)]
	 * with B probe-suppressed — where A's genuine `overloaded_error` was thrown
	 * away and the client got a generic 503 instead.
	 *
	 * The COOLDOWN term is not redundant with selection. This predicate is
	 * evaluated when the 529 ARRIVES, against a candidate list that was gated
	 * before the attempt started: a tail whose own recovery probe 429'd in the
	 * meantime has a fresh future cooldown AND a released lease, so probe
	 * suppression alone reads it as attemptable. Attempting it would put an
	 * upstream request inside a live cooldown (deepening the throttle) and replace
	 * the head's genuine 529 with a later generic error.
	 */
	const everyRemainingCandidateUnattemptable = (
		candidates: Account[],
		index: number,
	): boolean => {
		const now = Date.now();
		return candidates
			.slice(index + 1)
			.every(
				(account) =>
					!isAccountAvailable(account, now) ||
					wouldSuppressProbe(account, now) ||
					isProviderOverloaded(
						account.provider,
						now,
						modelForAccount(account),
					) ||
					usageCeilingRefusal(account, now) !== null,
			);
	};

	const applyUsageThrottling = (accounts: Account[]) => {
		if (isSyntheticProbeRequest) {
			return { available: accounts, throttled: [] as Account[] };
		}
		const settings = {
			fiveHourEnabled: config.getUsageThrottlingFiveHourEnabled(),
			weeklyEnabled: config.getUsageThrottlingWeeklyEnabled(),
		};
		if (!settings.fiveHourEnabled && !settings.weeklyEnabled) {
			return { available: accounts, throttled: [] as Account[] };
		}

		const now = Date.now();
		const available: Account[] = [];
		const throttled: Account[] = [];

		for (const account of accounts) {
			const throttleUntil = getUsageThrottleUntil(
				getFreshRoutingUsage(
					usageCache,
					account.id,
					account.provider,
					now,
					USAGE_CACHE_TTL_MS,
				),
				settings,
				now,
				account.provider,
				nonRenewingSubscriptionEnd(account, now),
				usageCeilingsOf(account),
			);
			if (throttleUntil && throttleUntil > now) {
				throttled.push(account);
				continue;
			}
			available.push(account);
		}

		if (throttled.length > 0) {
			stoppedByOverloadOrThrottle = true;
			log.info(
				`Usage-throttled ${throttled.length} account(s): ${throttled.map((account) => account.name).join(", ")}`,
			);
		}

		return { available, throttled };
	};

	// 6b. Context-window gate — exclude Codex accounts whose mapped model
	// can't fit the request (B3). Non-codex accounts always pass. When a combo
	// slot is active for the account, the gate evaluates against the slot's
	// model override instead of the request's family model (review C3). Force-
	// routed requests are gated too — force-route bypasses account *selection*,
	// not the size safety check.
	const contextExcludedAccounts: ContextWindowExcludedBackend[] = [];

	/**
	 * Apply context-window gate to a list of accounts.
	 * @param candidates Candidate accounts to filter
	 * @param comboInfo  Optional combo slot info for model override lookup
	 * @returns Accounts that pass the gate
	 */
	const applyContextWindowGate = (candidates: Account[]): Account[] => {
		const passed: Account[] = [];
		for (const account of candidates) {
			if (account.provider !== "codex") {
				passed.push(account);
				continue;
			}

			// Determine the effective model for this account: combo slot
			// override if available, otherwise the request model.
			const modelForGate = modelForAccount(account);

			if (
				resolveModelMaxContextWindow(modelForGate) !== undefined &&
				gateTokenEstimate >
					Math.floor(
						(resolveModelMaxContextWindow(modelForGate) ?? 0) * SAFETY_MARGIN,
					)
			) {
				const target = modelForGate;
				const window = resolveModelMaxContextWindow(target);
				log.info(
					`Context-window gate: excluding Codex account "${account.name}" ` +
						`(model=${modelForGate}, target=${target}, window=${window ?? "unknown"}, ` +
						`estimate=${gateTokenEstimate})`,
				);
				// Track for error-response purposes (deduplicate by id)
				if (
					!contextExcludedAccounts.some(
						(excluded) => excluded.account.id === account.id,
					)
				) {
					contextExcludedAccounts.push({ account, model: modelForGate });
				}
				continue;
			}
			passed.push(account);
		}
		return passed;
	};

	// 6c. Family-weekly gate — exclude an Anthropic account for the REQUESTED
	// model family when that family's weekly quota is exhausted (limits[]) while
	// the account still has unified 5h/7d headroom for other families. This is
	// the proactive half of family-scoped rate limiting: a Fable-weekly-exhausted
	// account stays fully eligible for Opus/Sonnet instead of being sidelined
	// account-wide. Non-Anthropic accounts always pass. Combo-slot model
	// overrides are honored, mirroring the context-window gate.
	//
	// The same gate also PACES the family's weekly window before it is spent:
	// the account-wide throttle gate only knows the 5h/7d windows, so a family
	// burning its weekly quota far ahead of an even pace used to run unchecked
	// until it hit the wall. Pacing is family-scoped for the same reason the
	// exclusion is, so an overpaced Fable never delays Opus traffic on the same
	// account, and it is kept in a SEPARATE list: a paced account is throttle
	// evidence (a 529 "come back shortly"), never grounds for the family
	// exhausted 429 and its multi-day Retry-After.
	const familyWeeklyExcludedAccounts: FamilyWeeklyExcludedAccount[] = [];
	const familyWeeklyPacedAccounts: FamilyWeeklyPacedAccount[] = [];
	const applyFamilyWeeklyGate = (candidates: Account[]): Account[] => {
		const now = Date.now();
		// Pacing follows the same switches as the account-wide usage throttle: the
		// weekly toggle owns weekly windows, and a synthetic probe must never be
		// delayed by one.
		const pacingEnabled =
			!isSyntheticProbeRequest && config.getUsageThrottlingWeeklyEnabled();
		const passed: Account[] = [];
		for (const account of candidates) {
			if (account.provider !== "anthropic") {
				passed.push(account);
				continue;
			}
			const modelForGate = modelForAccount(account);
			// Poll-only: the exclusion reads the poll's limits[] beside these
			// account-wide windows, and the two must come from one reading.
			const capacity = getFreshPollCapacity(
				usageCache,
				account.id,
				account.provider,
				now,
				FAMILY_WEEKLY_MAX_USAGE_AGE_MS,
			);
			const usageData = usageCache.peek(account.id);
			const exclusion = resolveFamilyWeeklyExclusion(
				account,
				modelForGate,
				usageData,
				capacity,
				now,
			);
			if (exclusion) {
				if (
					!familyWeeklyExcludedAccounts.some(
						(excluded) => excluded.account.id === account.id,
					)
				) {
					familyWeeklyExcludedAccounts.push(exclusion);
				}
				log.debug(
					`Family-weekly gate: excluding "${account.name}" for family=${exclusion.family} ` +
						`(weekly quota exhausted, unified headroom present; ` +
						`reset ${new Date(exclusion.resetAt).toISOString()})`,
				);
				continue;
			}
			// Exclusion first, pacing second: a spent family is the exclusion
			// gate's call, and `resolveFamilyWeeklyPacing` ignores entries at or
			// above the threshold anyway.
			const paced = pacingEnabled
				? resolveFamilyWeeklyPacing(
						account,
						modelForGate,
						usageData,
						capacity,
						now,
					)
				: null;
			if (paced) {
				if (
					!familyWeeklyPacedAccounts.some(
						(entry) => entry.account.id === account.id,
					)
				) {
					familyWeeklyPacedAccounts.push(paced);
				}
				log.debug(
					`Family-weekly gate: pacing "${account.name}" for family=${paced.family} ` +
						`(weekly burn ahead of pace; resume ${new Date(paced.resumeAt).toISOString()})`,
				);
				continue;
			}
			passed.push(account);
		}
		return passed;
	};

	// Accounts the latest applyFailureMemoDemotion() call marked, including an
	// entirely demoted pool whose order it left alone.
	let failureMemoDemotedIds = new Set<string>();

	// Final partition over both failure memos. Separate partitions could put
	// a transiently failing account ahead of a family-exhausted one or vice versa.
	// Reordering never removes a last-resort account; an entirely demoted pool
	// keeps its original order. Apply after capacity-based preferences.
	const applyFailureMemoDemotion = (candidates: Account[]): Account[] => {
		const now = Date.now();
		const kept: Account[] = [];
		const demoted: Account[] = [];
		for (const account of candidates) {
			const transientUntil =
				account.provider === "codex" && !isSyntheticProbeRequest
					? getCodexTransientFailureUntil(account.id, now)
					: null;
			const family =
				account.provider === "anthropic"
					? getModelFamily(modelForAccount(account))
					: null;
			const resetAt = family
				? getFamilyWeeklyExhaustedUntil(account.id, family, now)
				: null;
			if (transientUntil !== null) {
				demoted.push(account);
				log.debug(
					`Transient failure memo: demoting "${account.name}" until ${new Date(transientUntil).toISOString()}`,
				);
				continue;
			}
			if (resetAt !== null) {
				demoted.push(account);
				log.debug(
					`Family-weekly memo: demoting "${account.name}" for family=${family} ` +
						`(429-learned; usage cache reports headroom or is silent; ` +
						`reset ${new Date(resetAt).toISOString()})`,
				);
				continue;
			}
			kept.push(account);
		}
		failureMemoDemotedIds = new Set(demoted.map((account) => account.id));
		// Deliberately NOT recorded in `familyWeeklyExcludedAccounts`: that list is
		// what the zero-accounts terminals report as the reason a request could not
		// be served, and these accounts are still in the pool to be tried.
		return demoted.length > 0 ? [...kept, ...demoted] : candidates;
	};

	// A fallback credit is redeemable only on the account that issued it, so the
	// retry goes there first. Only reorders: an issuer some gate removed, or one
	// outside this stage's or bridge plan's candidates, is never added back.
	const applyFallbackCreditPlacement = (candidates: Account[]): Account[] => {
		const issuer = requestMeta.fallbackCreditIssuer;
		if (isSyntheticProbeRequest || !issuer?.accountId) return candidates;
		const index = candidates.findIndex((a) => a.id === issuer.accountId);
		const account = candidates[index];
		if (
			index <= 0 ||
			!account ||
			(account.identity_external_id ?? null) !== issuer.identityExternalId ||
			failureMemoDemotedIds.has(account.id)
		)
			return candidates;
		// Before the stamp, which must survive the strategy's own decision; see
		// "admission-gates.test.ts: fallback-credit placement".
		deps.strategy?.reassignAffinity?.(requestMeta, account);
		if (requestMeta.routing) {
			requestMeta.routing.decision = "fallback_credit_issuer";
			requestMeta.routing.selectedAccountId = account.id;
		}
		log.debug(
			`Fallback-credit placement: moving issuing account "${account.name}" first for request ${requestMeta.id}`,
		);
		return [
			account,
			...candidates.slice(0, index),
			...candidates.slice(index + 1),
		];
	};

	// Why each demoted account was demoted, for the pre-attempt-loop DEBUG line.
	// Rebuilt on every applySoftDemotionReorder() call so it always describes the
	// order the attempt loop is actually about to follow (the strategy's own
	// logSelection runs BEFORE these gates and therefore cannot show it).
	let softDemotionReasons = new Map<string, string>();
	// The account the latest reorder put first, before any failure memo.
	let softDemotionHead: Account | null = null;
	// Accounts the latest reorder held back for pool liveness at the protected
	// family's tier too, i.e. whichever model the conversation's next turn asks for.
	let livenessHeldAtEveryTier = new Set<string>();

	// 6d. Composite soft-demotion reorder — SOFT demotions (never exclusions).
	// Two independent reasons move an account to the BACK of the candidate list:
	//
	//  - Shared-window reservation: a NON-protected request against an Anthropic
	//    account whose shared 5h/7d window is near its limit, reserving the tail
	//    of the shared window for the protected family (Fable).
	//  - Pool liveness: an account inside the weekly-quota tail its TIER reserves,
	//    while some peer can still absorb the traffic and the binding weekly reset
	//    (or a non-renewing subscription's end, if sooner) is still beyond the
	//    (burn-aware) release horizon — keeping it alive as
	//    failover capacity instead of draining it to a multi-day weekly wall. The
	//    tier is per-request: traffic this account would serve as the protected
	//    family (Fable) may spend down to
	//    LIVENESS_RESERVE_PROTECTED_HEADROOM_PCT, everything else stops at
	//    LIVENESS_RESERVE_HEADROOM_PCT, so the band between them is
	//    Fable-plus-emergencies-only.
	//
	// They MUST be applied as ONE partition, not two sequential ones: two stable
	// partitions do not compose. Family produces [K, F]; a second liveness
	// partition over that result can produce [F, K], promoting an account the
	// family gate had just reserved. One partition over the UNION of both reasons
	// is the only ordering that respects both.
	//
	// This only reorders — it never drops an account, so it can't empty the pool;
	// if every candidate is demoted the original order is preserved. Combo
	// requests are skipped entirely (the attempt loop matches accounts[i] to
	// slots[i] POSITIONALLY, so reordering would desync that mapping); for the
	// non-combo path each account is classified by its EFFECTIVE (mapped) model
	// via modelForAccount, matching the demand-recording site and the overload gate.
	const applySoftDemotionReorder = (candidates: Account[]): Account[] => {
		// Combos pin each slot to a specific account POSITIONALLY (the attempt loop
		// matches accounts[i] to slots[i]); reordering would desync that mapping and
		// null out slot model overrides. Both demotions are fan-out routing
		// concerns, so skip combos entirely.
		const now = Date.now();

		// Snapshot capacity ONCE up front so every peer count sees a consistent
		// view of the pool and the whole evaluation stays O(n) rather than O(n²)
		// cache reads. Measured to each account's usage ceilings: both reserves
		// hold back the tail of what the account may still spend.
		const capacityById = new Map(
			candidates.map((account) => [
				account.id,
				usageCeilingRoutingCapacity(
					account,
					getFreshRoutingCapacity(
						usageCache,
						account.id,
						account.provider,
						now,
						FAMILY_WEEKLY_MAX_USAGE_AGE_MS,
					),
					now,
				).signal,
			]),
		);

		// Pass 1 — family reservation + the liveness TIER, per account.
		const familyDemote = new Map<string, boolean>();
		// Per-account liveness reserve threshold. The tier follows the LOGICAL
		// request family: modelForAccount deliberately falls back to the logical
		// Claude model when the mapped model resolves to no known family, so a Codex
		// account serving a fable-logical request (explicit or default `fable →
		// gpt-*` mapping) classifies as PROTECTED. That is intended — the tier
		// privileges the user's protected-family traffic pool-wide, so an Anthropic
		// outage that fails Fable over to Codex may spend deeper there too.
		const livenessThreshold = new Map<string, number>();
		for (const account of candidates) {
			// Classify by the account's EFFECTIVE (mapped) model — the family it will
			// actually serve — via modelForAccount, matching demand recording below and
			// the provider-overload gate. Non-combo path only, so modelForAccount's
			// initialComboInfo dependency is inert (null).
			const modelForGate = modelForAccount(account);
			familyDemote.set(
				account.id,
				resolveReservationDemotion(
					account,
					modelForGate,
					usageCache.peek(account.id),
					capacityById.get(account.id) ?? null,
					getLastProtectedFamilyDemand(account.id),
					now,
					isHeldAtUsageCeiling(account, PROTECTED_FAMILY, now),
				),
			);
			livenessThreshold.set(
				account.id,
				resolveLivenessReserveThreshold(
					isProtectedFamily(getModelFamily(modelForGate ?? "")),
				),
			);
		}

		// Pass 2 — how many OTHER candidates could absorb this account's traffic.
		// A family-reserved peer is being held for Fable and a peer that owes a
		// capacity-restored probe admits only that one probe, so neither counts.
		// Peers are judged at the DECIDING account's tier threshold, which is what
		// keeps "reserved" and "absorbing" exactly complementary.
		const countAbsorbablePeers = (account: Account, threshold: number) => {
			let count = 0;
			for (const peer of candidates) {
				if (peer.id === account.id) continue;
				if (
					isAbsorbablePeer(
						capacityById.get(peer.id) ?? null,
						familyDemote.get(peer.id) === true,
						hasCapacityRestoredProbePending(peer.id),
						threshold,
					)
				) {
					count++;
				}
			}
			return count;
		};
		// Pass 3 — the liveness decision for this account, at a tier and with its
		// observed weekly burn (validated against the BINDING weekly window; null
		// whenever there is no usable evidence, which yields the static
		// tier-scaled horizon).
		const livenessDemotes = (
			account: Account,
			threshold: number,
			absorbablePeerCount: number,
		) => {
			const accountCapacity = capacityById.get(account.id) ?? null;
			return resolvePoolLivenessDemotion(
				accountCapacity,
				absorbablePeerCount,
				now,
				{
					reserveThresholdPct: threshold,
					weeklySlopePctPerHour: resolveEffectiveWeeklySlope(
						account.id,
						accountCapacity,
						now,
					),
					subscriptionEndMs: nonRenewingSubscriptionEnd(account, now),
				},
			);
		};

		const reasons = new Map<string, string>();
		const heldAtEveryTier = new Set<string>();
		const kept: Account[] = [];
		const demoted: Account[] = [];
		for (const account of candidates) {
			const threshold =
				livenessThreshold.get(account.id) ??
				resolveLivenessReserveThreshold(false);
			const absorbablePeerCount = countAbsorbablePeers(account, threshold);
			const livenessDemote = livenessDemotes(
				account,
				threshold,
				absorbablePeerCount,
			);
			if (
				livenessDemote &&
				(threshold === LIVENESS_RESERVE_PROTECTED_HEADROOM_PCT ||
					livenessDemotes(
						account,
						LIVENESS_RESERVE_PROTECTED_HEADROOM_PCT,
						countAbsorbablePeers(
							account,
							LIVENESS_RESERVE_PROTECTED_HEADROOM_PCT,
						),
					))
			) {
				heldAtEveryTier.add(account.id);
			}
			const family = familyDemote.get(account.id) === true;
			if (family || livenessDemote) {
				const reason =
					family && livenessDemote
						? "both"
						: family
							? "family reservation"
							: "pool liveness";
				reasons.set(account.id, reason);
				demoted.push(account);
				log.debug(
					`Soft-demotion gate: demoting "${account.name}" (${reason}) — ` +
						(family
							? `non-protected request, shared window near limit, reserving for ${PROTECTED_FAMILY}`
							: "") +
						(family && livenessDemote ? "; " : "") +
						(livenessDemote
							? `weekly tail held as failover capacity (${absorbablePeerCount} absorbable peer(s))`
							: ""),
				);
			} else {
				kept.push(account);
			}
		}
		softDemotionReasons = reasons;
		softDemotionHead = kept[0] ?? null;
		livenessHeldAtEveryTier = heldAtEveryTier;
		// ONE stable partition over the union of both reasons — never drops an
		// account, only reorders.
		return [...kept, ...demoted];
	};

	const fitsContextUnmargined = (account: Account): boolean => {
		if (account.provider !== "codex") return true;
		try {
			return codexAccountFitsRequestUnmargined(
				account,
				modelForAccount(account),
				gateTokenEstimate,
			);
		} catch {
			return true;
		}
	};

	const stoppedOtherThanByUsageCeiling = (
		drops: readonly SelectionDrop[],
	): boolean => {
		if (
			stoppedByOverloadOrThrottle ||
			familyWeeklyExcludedAccounts.length > 0 ||
			familyWeeklyPacedAccounts.length > 0
		)
			return true;
		const now = Date.now();
		let otherwise = false;
		for (const { account, reason } of drops) {
			// Paused or disabled, it waits on an operator, not on a clock.
			if (reason === "paused" || reason === "disabled") continue;
			if (!usageCeilingHold(account, now)) {
				otherwise = true;
				continue;
			}
			// Held and cooling, it waits on whichever lifts last: a cooldown
			// outlasting a dated ceiling is what stops it.
			const recoveryAtMs =
				usageCeilingExcludedAccounts.find((e) => e.account.id === account.id)
					?.recoveryAtMs ?? null;
			const cooledUntil = account.rate_limited_until ?? null;
			if (
				recoveryAtMs !== null &&
				cooledUntil !== null &&
				cooledUntil > recoveryAtMs
			)
				otherwise = true;
		}
		return otherwise;
	};

	const reconcileAffinity = (candidates: Account[]) => {
		if (isSyntheticProbeRequest || requestMeta.routing?.strategy !== "session")
			return;
		const original =
			requestMeta.routing.heldAccountId ??
			requestMeta.routing.selectedAccountId;
		if (
			!original ||
			!candidates[0] ||
			candidates.some((a) => a.id === original)
		)
			return;
		// A ceiling holds durably only on a reading at it: an unknown reading
		// can clear on the next poll, and re-pointing would cost the prompt cache.
		const durable = [
			...contextExcludedAccounts,
			...familyWeeklyExcludedAccounts,
			...usageCeilingExcludedAccounts.filter((entry) =>
				entry.blockers.some((blocker) => blocker.reason === "at_ceiling"),
			),
		].some((entry) => entry.account.id === original);
		if (durable) deps.strategy?.reassignAffinity?.(requestMeta, candidates[0]);
	};

	// A soft demotion lasts hours, so a conversation pinned behind it runs on the
	// peer and moves back whenever the demotion lifts or a failure memo flips the
	// order, re-reading its prompt on an account that never cached it.
	// A per-model pin follows every demotion reason, since it moves only this
	// model. A conversation-level pin follows only a liveness reserve that holds
	// at every tier: family reservation and the ordinary liveness tier depend on
	// the request's model, and a side request must not move a conversation off
	// an account its Fable turns may still use.
	const prepareSoftDemotionFollow = (
		candidates: Account[],
	): ((served: Account) => void) | null => {
		const routing = requestMeta.routing;
		if (
			isSyntheticProbeRequest ||
			requestMeta.path === "/v1/messages/count_tokens" ||
			routing?.strategy !== "session" ||
			!FOLLOWABLE_AFFINITY_DECISIONS.has(routing.decision)
		)
			return null;
		const pinnedId = routing.heldAccountId ?? routing.selectedAccountId;
		const pinned = candidates.find((a) => a.id === pinnedId);
		const head = softDemotionHead;
		const reason = pinned ? softDemotionReasons.get(pinned.id) : undefined;
		if (
			!pinned ||
			!head ||
			!reason ||
			// A failure memo moved the head back; a memo never moves the pin.
			candidates[0]?.id !== head.id ||
			head.id === pinned.id ||
			head.provider !== pinned.provider ||
			(!requestMeta.affinityModel?.trim() &&
				(reason !== "pool liveness" || !livenessHeldAtEveryTier.has(pinned.id)))
		)
			return null;
		return (served) => {
			if (served.id === head.id)
				deps.strategy?.followAffinity?.(requestMeta, pinned.id, head);
		};
	};

	return {
		reconcileAffinity,
		prepareSoftDemotionFollow,
		modelForAccount,
		applyUsageCeilingGate,
		isUsageCeilingHeld,
		excludeIfUsageCeilingHeld,
		noteUsageCeilingRefusal,
		fitsContextUnmargined,
		stoppedOtherThanByUsageCeiling,
		applyProviderOverloadGate,
		shouldForwardProviderOverloadIfNoCrossProviderFallback,
		everyRemainingCandidateUnattemptable,
		applyUsageThrottling,
		applyContextWindowGate,
		applyFamilyWeeklyGate,
		applySoftDemotionReorder,
		applyFailureMemoDemotion,
		applyFallbackCreditPlacement,
		contextExcludedAccounts,
		familyWeeklyExcludedAccounts,
		familyWeeklyPacedAccounts,
		usageCeilingExcludedAccounts,
		get softDemotionReasons() {
			return softDemotionReasons;
		},
	};
}
