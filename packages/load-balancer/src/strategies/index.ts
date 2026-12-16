import {
	hashRoutingAffinityKey,
	isAccountAvailable,
	nonRenewingSubscriptionEnd,
	TIME_CONSTANTS,
} from "@clankermux/core";
import { Logger, LogLevel } from "@clankermux/logger";
import type {
	Account,
	AffinityPin,
	LoadBalancingStrategy,
	RateLimitReason,
	RequestMeta,
	StrategyStore,
} from "@clankermux/types";
import {
	PROVIDER_NAMES,
	requiresSessionDurationTracking,
} from "@clankermux/types";
import { isSelfHealingPauseReason } from "./pause-reasons";
import { isAutoUnpauseCandidate, isPeekAvailable } from "./peek-availability";
import { detachStoreWrite } from "./store-write";

export { LeastUsedStrategy } from "./least-used";

/**
 * Minimum remaining cooldown duration before we consider a rate-limit "durable"
 * (i.e. real 5h/7d usage-window exhaustion) and break project affinity to
 * reassign to a healthy account.  Anything shorter is treated as a transient
 * throttle worth waiting out so the warmed prompt cache on the original account
 * is preserved.
 *
 * 15 minutes is comfortably above per-minute throttles (60s), brief 529
 * Retry-After values (seconds – a few minutes), and probe cooldowns, while
 * catching genuine multi-hour window-reset cooldowns.
 */
const AFFINITY_REASSIGN_MIN_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_AFFINITY_ENTRIES = 10_000;
/**
 * Joins a conversation key to a model in a model pin's key. A control
 * character, so it cannot occur in a conversation key and a model pin cannot
 * collide with a conversation-level entry (request-affinity.test.ts pins the
 * stripping for session headers).
 */
const MODEL_PIN_SEPARATOR = "\u0000";

const HEADROOM_EPS = 5; // percent; min meaningful headroom

/**
 * Capacity buckets for FEFO ordering, shared between the comparator
 * (sortAvailableAccounts) and the selection debug log (logSelection) so the two
 * can never drift. Lower bucket = preferred. HARVEST accounts have a known reset
 * deadline and healthy headroom (serve soonest-expiring first); UNKNOWN have no
 * usable capacity model (or no deadline) and fall back to least-utilization;
 * NEAR_LIMIT are nearly exhausted and serve last.
 */
const CAPACITY_BUCKET = {
	HARVEST: 0,
	UNKNOWN: 1,
	NEAR_LIMIT: 2,
} as const;

/** Human-readable bucket names for the selection debug log. */
const CAPACITY_BUCKET_LABEL: Record<number, string> = {
	[CAPACITY_BUCKET.HARVEST]: "HARVEST",
	[CAPACITY_BUCKET.UNKNOWN]: "UNKNOWN",
	[CAPACITY_BUCKET.NEAR_LIMIT]: "NEAR_LIMIT",
};

/** Per-account capacity metric snapshot used by the comparator and the log. */
interface CapacityMetric {
	bucket: number;
	/**
	 * The HARVEST ranking deadline (FEFO): the weekly-window reset, or the end
	 * of a subscription that will not renew when that comes first.
	 */
	harvestDeadline: number;
	/** Which of the two set {@link CapacityMetric.harvestDeadline}. */
	harvestDeadlineSource: "weekly_reset" | "subscription_end";
	/** min(100 - util) over weekly windows — the HARVEST tie-break. */
	weeklyHeadroom: number;
	/** Session-window reset (ms), for the debug log only. */
	sessionReset: number;
	minHeadroom: number;
	binding: number;
	util: number;
	/**
	 * When a NEAR_LIMIT account stops being near-limit (ms). `POSITIVE_INFINITY`
	 * means unknown or never — the account has no identifiable self-recovery.
	 * Always `POSITIVE_INFINITY` outside the NEAR_LIMIT bucket (HARVEST ranks on
	 * `harvestDeadline`, UNKNOWN on `util`), so it can never perturb them.
	 */
	recoveryDeadline: number;
}

/**
 * Rate-limit reasons that indicate a server-wide or self-resolving condition
 * where switching to another account of the same provider would NOT help.
 * Affinity is always preserved ("held") through these, regardless of cooldown
 * duration — the original account's prompt cache is worth snapping back to.
 */
const TRANSIENT_RATE_LIMIT_REASONS: ReadonlySet<RateLimitReason> = new Set([
	"upstream_529_overloaded_with_reset",
	"upstream_529_overloaded_no_reset",
	"upstream_429_no_reset_probe_cooldown",
]);

/** Discriminated result from resolveAffinity(). */
type AffinityResolution =
	| { kind: "hit"; account: Account }
	| { kind: "hold"; heldAccountId: string }
	| { kind: "miss" }
	| { kind: "reassign"; previousAccountId: string };

export class SessionStrategy implements LoadBalancingStrategy {
	private sessionDurationMs: number;
	private store: StrategyStore | null = null;
	private log = new Logger("SessionStrategy");
	private pickSeq = 0;
	private lastPickedSeq = new Map<string, number>();
	/**
	 * Keyed by the SHA-256 of the composite affinity key, so the pins can be
	 * persisted without storing session ids.
	 */
	private affinityByKey = new Map<
		string,
		{ accountId: string; lastUsedAt: number }
	>();
	private affinityChanges = 0;
	/**
	 * Highest `lastUsedAt` ever written to {@link affinityByKey}. Stored stamps
	 * are clamped to this, so they are non-decreasing in insertion order even if
	 * the wall clock steps backwards (NTP correction, VM resume). That is what
	 * lets pruneAffinity() stop its sweep at the first live entry.
	 */
	private lastAffinityStamp = 0;

	constructor(
		sessionDurationMs: number = TIME_CONSTANTS.ANTHROPIC_SESSION_DURATION_DEFAULT,
	) {
		this.sessionDurationMs = sessionDurationMs;
	}

	get affinityRevision(): number {
		return this.affinityChanges;
	}

	initialize(store: StrategyStore): void {
		this.store = store;
	}

	private resetSessionIfExpired(account: Account): void {
		const now = Date.now();

		// Check if session has exceeded the fixed duration (only for providers that require session duration tracking)
		const fixedDurationExpired =
			requiresSessionDurationTracking(account.provider) &&
			(!account.session_start ||
				now - account.session_start >= this.sessionDurationMs);

		// An elapsed usage window ends the session EARLY, in addition to (not instead
		// of) the fixed-duration clock above, so an account that has just regained
		// capacity is re-selected rather than staying pinned until the local clock
		// happens to run out.
		//
		// Limited to the two providers whose `rate_limit_reset` is maintained from
		// real usage evidence: Anthropic's proactive rate-limit headers, and the
		// `x-codex-*` usage headers that response-processor writes back on every
		// Codex response. (Neither provider's 429 cooldown writes this column —
		// applySuccessRateLimitClear documents that `rate_limit_reset` is left to
		// the status-meta path — so an ordinary retry deadline cannot land here and
		// masquerade as a rolled window.) One more writer is deliberate about
		// reading as a rolled window: the capacity-restored stamp in
		// apps/server/src/capacity-restored.ts writes a just-past instant onto a
		// PAUSED account whose recorded reset matched no window the provider
		// reported, so auto-unpause can see it. The one-shot `session_start`
		// comparison below means that costs a single session reset, once. Other session-tracked providers (zai) have
		// no such feed and keep the fixed-duration clock alone rather than reacting
		// to a value nothing refreshes.
		//
		// This matters more for Codex than for Anthropic: a Codex `session_start` is
		// anchored to the first request through THIS proxy, while the real window
		// starts at the account's first request anywhere (Codex CLI, ChatGPT,
		// another proxy). The two rarely coincide and never do after a restart.
		//
		// The `session_start` comparison makes the branch one-shot per boundary.
		// Resetting a session does not advance `rate_limit_reset` — only the next
		// response carrying usage headers does — so without it every request in the
		// gap between the boundary elapsing and that response re-resets the session,
		// zeroing `session_request_count` repeatedly. A session that started past the
		// boundary (plus the same skew buffer the eligibility test uses, so a session
		// begun in that sliver is not miscounted as having consumed the boundary) has
		// already consumed it.
		//
		// Two residual cases this does NOT cover, both strictly better than the
		// unguarded behaviour that preceded it and both bounded by the
		// fixed-duration clock above:
		//   - Concurrent requests each hold their own Account row (`findAll` builds
		//     fresh objects per selection), so two selections racing the same
		//     boundary can both reset before either write lands. Costs a duplicate
		//     `session_request_count` zeroing, never a wrong routing decision.
		//   - If usage observations stop for long enough that `rate_limit_reset`
		//     goes stale across more than one real window, a session restarted in
		//     the meantime looks like it consumed the newer boundary too. Closing
		//     that needs the handled boundary recorded explicitly rather than
		//     inferred from `session_start`.
		const rateLimitWindowReset =
			(account.provider === PROVIDER_NAMES.ANTHROPIC ||
				account.provider === PROVIDER_NAMES.CODEX) &&
			account.rate_limit_reset &&
			account.rate_limit_reset < now - 1000 && // 1 second buffer for clock skew protection
			(!account.session_start ||
				account.session_start < account.rate_limit_reset + 1000);

		if (fixedDurationExpired || rateLimitWindowReset) {
			// Reset session
			if (this.store) {
				const wasExpired = account.session_start !== null;
				const resetReason = rateLimitWindowReset
					? "rate limit window reset"
					: "fixed duration expired";
				this.log.info(
					wasExpired
						? `Session expired for account ${account.name} due to ${resetReason}, starting new session`
						: `Starting new session for account ${account.name}`,
				);
				const store = this.store;
				detachStoreWrite(
					() => store.resetAccountSession(account.id, now),
					this.log,
					`new session for ${account.name}`,
				);

				// Update the account object to reflect changes
				account.session_start = now;
				account.session_request_count = 0;
			}
		}
	}

	/**
	 * Determines if an account has an active session based on provider requirements
	 * For Anthropic providers: checks if session is within the 5-hour window AND
	 * the account is not currently rate-limited
	 * For other providers: always returns false (no session stickiness for pay-as-you-go)
	 * @param account The account to check
	 * @param now Current timestamp
	 * @returns true if session is active (Anthropic only), false otherwise
	 */
	private hasActiveSession(account: Account, now: number): boolean {
		// Non-Anthropic providers (API-key-based, etc.) should not have persistent sessions
		// since they're pay-as-you-go and don't benefit from session stickiness
		if (!requiresSessionDurationTracking(account.provider)) {
			return false;
		}

		// An account that is currently rate-limited has no usable session, even
		// if its session_start is still inside the 5h Anthropic session window.
		// Treating it as active would re-pin requests to a known-throttled
		// upstream for the entire rate-limit window. Note we do NOT clear
		// session_start here — when the rate-limit window elapses the session
		// is conceptually still valid (5h Anthropic prompt-cache windows are
		// independent of rate-limit windows), so we'll resume the cached
		// session naturally on the next request after recovery. See issue #115.
		if (account.rate_limited_until && account.rate_limited_until > now) {
			return false;
		}

		// For Anthropic providers: check if session is active (within duration window)
		return (
			!!account.session_start &&
			now - account.session_start < this.sessionDurationMs
		);
	}

	private getAffinityKey(meta: RequestMeta): string | null {
		const partition = meta.affinityPartition?.trim();
		const prefix = partition ? `partition:${partition}:` : "";
		const explicitKey = meta.affinityKey?.trim();
		if (explicitKey && meta.affinityScope) {
			return `${prefix}${meta.affinityScope}:${explicitKey}`;
		}
		const project = meta.project?.trim();
		if (!project) return null;
		return `${prefix}project:${project}`;
	}

	private getAffinityModel(meta: RequestMeta): string | null {
		return meta.affinityModel?.trim() || null;
	}

	/**
	 * Map keys for a request. Prompt caches are per account and model, so a
	 * model-stamped request is pinned under its conversation AND model, and the
	 * conversation's own key becomes its anchor: the account a model with no pin
	 * of its own starts on. Without a stamp the conversation key is the pin.
	 */
	private getAffinityMapKeys(
		meta: RequestMeta,
	): { pin: string; anchor: string | null } | null {
		const conversation = this.getAffinityKey(meta);
		const conversationKey = hashRoutingAffinityKey(conversation);
		if (!conversation || !conversationKey) return null;
		const model = this.getAffinityModel(meta);
		if (!model) return { pin: conversationKey, anchor: null };
		return {
			pin: hashRoutingAffinityKey(
				`${conversation}${MODEL_PIN_SEPARATOR}${model}`,
			) as string,
			anchor: conversationKey,
		};
	}

	private getAffinityScope(
		meta: RequestMeta,
	): RequestMeta["affinityScope"] | null {
		if (meta.affinityKey?.trim() && meta.affinityScope) {
			return meta.affinityScope;
		}
		return meta.project?.trim() ? "project" : null;
	}

	private getAffinityLabel(meta: RequestMeta): string {
		const scope = this.getAffinityScope(meta) ?? "request";
		const model = this.getAffinityModel(meta);
		return model ? `${scope} ${model}` : scope;
	}

	private setRoutingMeta(
		meta: RequestMeta,
		decision: string,
		selectedAccount: Account | null,
		candidatesCount: number,
		options: {
			affinityKey?: string | null;
			previousAccountId?: string | null;
			failoverReason?: string | null;
			/**
			 * The cache-affinity-pinned account id — set on affinity hit (the
			 * pinned account, which equals the selected account) and on affinity
			 * hold (the pinned-but-cooled account, NOT the served sibling). Lets the
			 * transparent burst-retry feature target the cache-warm account before
			 * the failover loop. Left undefined (→ null) for non-affinity picks.
			 */
			heldAccountId?: string | null;
		} = {},
	): void {
		meta.routing = {
			strategy: "session",
			decision,
			affinityScope: this.getAffinityScope(meta),
			affinityKey: options.affinityKey ?? this.getAffinityKey(meta),
			selectedAccountId: selectedAccount?.id ?? null,
			previousAccountId: options.previousAccountId ?? null,
			candidatesCount,
			failoverReason: options.failoverReason ?? null,
			heldAccountId: options.heldAccountId ?? null,
		};
	}

	private rememberAffinity(
		meta: RequestMeta,
		account: Account,
		now: number,
	): void {
		const keys = this.getAffinityMapKeys(meta);
		if (!keys) return;
		// Clamp the stamp to be non-decreasing. `now` comes from the wall clock,
		// which can step backwards; without this a later entry could carry an
		// older stamp than one already in the map, breaking the ordering that
		// pruneAffinity()'s early stop relies on and leaving an expired pin live
		// behind a newer one. A backwards step now costs at most some entries
		// ageing out late — bounded by MAX_AFFINITY_ENTRIES — instead of a stale
		// pin surviving and producing an affinity hit.
		const stamp = now > this.lastAffinityStamp ? now : this.lastAffinityStamp;
		this.lastAffinityStamp = stamp;
		this.affinityByKey.delete(keys.pin);
		this.affinityByKey.set(keys.pin, {
			accountId: account.id,
			lastUsedAt: stamp,
		});
		if (keys.anchor) {
			// The anchor is written once and only kept alive after that: a model's
			// reassign or follow says nothing about where the conversation's other
			// models are cached.
			const anchorAccountId =
				this.affinityByKey.get(keys.anchor)?.accountId ?? account.id;
			this.affinityByKey.delete(keys.anchor);
			this.affinityByKey.set(keys.anchor, {
				accountId: anchorAccountId,
				lastUsedAt: stamp,
			});
		}
		this.affinityChanges++;
		this.pruneAffinity(now);
	}

	/**
	 * Clear every affinity pin currently pointing at the given account, model
	 * pins and conversation anchors alike, so the projects/sessions that were
	 * stuck to it re-pick a fresh account on their next request. Returns the
	 * number of pins removed.
	 *
	 * This is the manual lever behind the dashboard "Reset session stickiness"
	 * action — used to migrate sessions off an account after a priority change.
	 * Note this only clears the affinity map; the account's active-session
	 * anchor (`session_start`) is cleared separately by the caller via the DB
	 * op `clearAccountSessionAnchor`, because the no-affinity `global_session`
	 * path re-sticks from `session_start`.
	 */
	clearAffinityForAccount(accountId: string): number {
		let cleared = 0;
		for (const [key, entry] of this.affinityByKey) {
			if (entry.accountId === accountId) {
				this.affinityByKey.delete(key);
				cleared++;
			}
		}
		if (cleared > 0) this.affinityChanges++;
		return cleared;
	}

	reassignAffinity(meta: RequestMeta, account: Account): void {
		if (meta.routing?.strategy !== "session" || !this.getAffinityKey(meta))
			return;
		const previousAccountId =
			meta.routing.heldAccountId ?? meta.routing.selectedAccountId;
		this.resetSessionIfExpired(account);
		this.rememberAffinity(meta, account, Date.now());
		meta.routing.decision = "affinity_reassigned";
		meta.routing.previousAccountId = previousAccountId;
		meta.routing.selectedAccountId = account.id;
		meta.routing.heldAccountId = account.id;
	}

	followAffinity(
		meta: RequestMeta,
		fromAccountId: string,
		account: Account,
	): void {
		if (meta.routing?.strategy !== "session") return;
		const keys = this.getAffinityMapKeys(meta);
		if (!keys || this.affinityByKey.get(keys.pin)?.accountId !== fromAccountId)
			return;
		this.rememberAffinity(meta, account, Date.now());
		this.log.info(
			`Moved ${this.getAffinityLabel(meta)} affinity to ${account.name}, which served it while the pinned account was held in reserve`,
		);
	}

	exportAffinity(): AffinityPin[] {
		return Array.from(this.affinityByKey, ([keyHash, entry]) => ({
			keyHash,
			accountId: entry.accountId,
			lastUsedAt: entry.lastUsedAt,
		}));
	}

	importAffinity(pins: readonly AffinityPin[], now: number): void {
		const staleBefore = now - this.sessionDurationMs;
		const merged = new Map(this.affinityByKey);
		let changed = false;
		for (const pin of pins) {
			// A stamp from a clock that ran ahead would otherwise outlive the
			// session duration and drag every later write up to it.
			const lastUsedAt = Math.min(pin.lastUsedAt, now);
			if (!(lastUsedAt >= staleBefore)) continue;
			const current = merged.get(pin.keyHash);
			if (current && current.lastUsedAt >= lastUsedAt) continue;
			merged.delete(pin.keyHash);
			merged.set(pin.keyHash, { accountId: pin.accountId, lastUsedAt });
			changed = true;
		}
		if (!changed) return;

		// Rebuilt in ascending stamp order, the order pruneAffinity() relies on.
		const ordered = [...merged]
			.sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
			.slice(-MAX_AFFINITY_ENTRIES);
		this.affinityByKey.clear();
		for (const [key, entry] of ordered) {
			this.affinityByKey.set(key, entry);
			if (entry.lastUsedAt > this.lastAffinityStamp)
				this.lastAffinityStamp = entry.lastUsedAt;
		}
		this.affinityChanges++;
	}

	private pruneAffinity(now: number): void {
		const staleBefore = now - this.sessionDurationMs;
		// The map is maintained in least-recently-used order: recordAffinity()
		// deletes the key before re-setting it, which moves a touched entry to
		// the back. Iteration order is therefore ascending `lastUsedAt`, so the
		// stale entries are a prefix and the first live entry ends the sweep.
		// Without the break this scans every entry on EVERY affinity write,
		// which is O(n) per request and O(n^2) to fill the map.
		const sizeBefore = this.affinityByKey.size;
		for (const [key, entry] of this.affinityByKey) {
			if (entry.lastUsedAt >= staleBefore) break;
			this.affinityByKey.delete(key);
		}
		if (this.affinityByKey.size !== sizeBefore) this.affinityChanges++;

		if (this.affinityByKey.size <= MAX_AFFINITY_ENTRIES) return;

		const overflow = this.affinityByKey.size - MAX_AFFINITY_ENTRIES;
		let removed = 0;
		for (const key of this.affinityByKey.keys()) {
			this.affinityByKey.delete(key);
			removed++;
			if (removed >= overflow) break;
		}
		this.affinityChanges++;
		this.log.warn(
			`Pruned ${removed} cache affinity entr${removed === 1 ? "y" : "ies"} after reaching ${MAX_AFFINITY_ENTRIES} entries`,
		);
	}

	/**
	 * Resolve the cache-affinity map entry for the given request.
	 *
	 * Returns one of:
	 *  - `hit`       — affined account is available; use it.
	 *  - `hold`      — affined account is transiently unavailable (short 429,
	 *                   529 overload, probe cooldown). Serve from the next best
	 *                   candidate WITHOUT overwriting affinity, so it snaps back
	 *                   when the original account recovers and its prompt cache
	 *                   is still warm.
	 *  - `reassign`  — affined account is durably gone (real 5h/7d exhaustion,
	 *                   any pause, removed). Delete the
	 *                   affinity entry and pick a fresh account.
	 *  - `miss`      — no affinity entry exists for this key yet.
	 */
	private resolveAffinity(
		accounts: Account[],
		key: string | null,
		now: number,
		isAvailable: (account: Account) => boolean,
	): AffinityResolution {
		this.pruneAffinity(now);
		if (!key) return { kind: "miss" };

		const entry = this.affinityByKey.get(key);
		if (!entry) return { kind: "miss" };

		const account = accounts.find((a) => a.id === entry.accountId);

		// Idle affinity already expired in pruneAffinity(). An account's quota
		// session clock is independent: active conversations can keep a warm
		// prompt cache across many quota windows. Only removal invalidates the
		// identity here; availability below handles pauses and exhaustion.
		if (!account) {
			this.affinityByKey.delete(key);
			this.affinityChanges++;
			return { kind: "reassign", previousAccountId: entry.accountId };
		}

		// Account is available → use it.
		if (isAvailable(account)) {
			return { kind: "hit", account };
		}

		// Account is unavailable — decide whether to hold or reassign based on
		// the nature of the unavailability.
		if (this.isAffinityBreakingUnavailability(account, now)) {
			this.affinityByKey.delete(key);
			this.affinityChanges++;
			return { kind: "reassign", previousAccountId: entry.accountId };
		}

		// Transient unavailability — keep the affinity slot reserved so the
		// affinity snaps back to this account (and its warmed prompt cache)
		// once the cooldown lifts.
		return { kind: "hold", heldAccountId: entry.accountId };
	}

	/**
	 * The conversation anchor's account, when a model without a pin of its own
	 * can start there: it must pass the same availability test as a hit.
	 * `accounts` is this model's route, which can exclude an account the
	 * conversation's other models still use, so an anchor missing from it is
	 * only skipped, never dropped.
	 */
	private resolveAnchor(
		accounts: Account[],
		anchorKey: string,
		isAvailable: (account: Account) => boolean,
	): Account | null {
		const entry = this.affinityByKey.get(anchorKey);
		if (!entry) return null;
		const account = accounts.find((a) => a.id === entry.accountId);
		return account && isAvailable(account) ? account : null;
	}

	/**
	 * Determine whether the account's current unavailability justifies
	 * permanently breaking cache affinity (reassign) vs temporarily
	 * serving elsewhere while holding the slot (hold).
	 *
	 * Affinity-breaking ("durable") conditions:
	 *  - ANY pause, whatever the reason. Operator pauses (manual,
	 *    failure_threshold) and re-auth pauses (oauth_invalid_grant,
	 *    subscription_expired) need a human; the self-healing ones (overage,
	 *    rate_limit_window — see `isSelfHealingPauseReason`) clear on a
	 *    usage-window reset, which is hours away; `peak_hours` is NOT one of
	 *    those, and clears on its own schedule when peak hours end rather than on
	 *    any reset. Either way the pause outlives
	 *    AFFINITY_REASSIGN_MIN_COOLDOWN_MS, the threshold above which the
	 *    rate-limit branch below already treats the prompt cache as cold, so
	 *    there is nothing left to hold the slot for.
	 *  - Long rate-limit cooldown (>= AFFINITY_REASSIGN_MIN_COOLDOWN_MS) for a
	 *    non-server-wide reason — indicates real 5h/7d usage-window exhaustion.
	 *
	 * Affinity-preserving ("transient") conditions:
	 *  - 529 overload / probe cooldown — server-wide; switching doesn't help.
	 *  - Short rate-limit cooldown — per-minute throttle; resolves in seconds.
	 */
	private isAffinityBreakingUnavailability(
		account: Account,
		now: number,
	): boolean {
		// A pause is never brief enough to be worth holding a pin through.
		if (account.paused) return true;

		// The deadline is only when we may probe again; admin action can take
		// arbitrarily long. Move session affinity to the healthy sibling. This
		// never changes API-key account/provider pins, which filter the pool first.
		if (account.rate_limited_reason === "org_permission_denied") return true;

		const until = account.rate_limited_until;
		if (!until || until <= now) return false;

		// 529 overload and probe cooldowns are server-wide or self-healing;
		// switching to a different account of the same provider does not help
		// and wastes the warmed prompt cache. Always hold.
		const rlReason = account.rate_limited_reason;
		if (rlReason && TRANSIENT_RATE_LIMIT_REASONS.has(rlReason)) {
			return false;
		}

		// A long remaining cooldown signals real 5h/7d usage-window exhaustion —
		// the account is out for hours, the prompt cache will be cold, and the
		// project benefits from being re-pinned to a healthy account.
		return until - now > AFFINITY_REASSIGN_MIN_COOLDOWN_MS;
	}

	/**
	 * Compute the per-account capacity metric used for FEFO ordering. Shared by
	 * the comparator (sortAvailableAccounts) and the selection debug log
	 * (logSelection) so the ranking the operator reads always matches the
	 * ranking traffic follows. Pure with respect to `account`/`now` — does not
	 * read the recency sequence (that lives in the comparator's tie-break).
	 */
	private capacityMetricFor(account: Account, now: number): CapacityMetric {
		const capacity = this.store?.getAccountCapacity?.(account, now) ?? null;
		// Windows measured to the account's usage ceilings, so the weekly
		// tie-break and the NEAR_LIMIT gate see what the account may still spend.
		const s = capacity?.signal ?? null;
		// Legacy representative utilization — kept so providers without a capacity
		// model (Zai/Kilo/Alibaba) still balance least-used within the UNKNOWN bucket.
		const util =
			this.store?.getAccountUtilization?.(account.id, account.provider, now) ??
			0;
		let bucket: number = CAPACITY_BUCKET.UNKNOWN;
		let harvestDeadline = Number.POSITIVE_INFINITY;
		let weeklyHeadroom = 100;
		let sessionReset = Number.POSITIVE_INFINITY;
		let minHeadroom = 0;
		let binding = 0;
		let recoveryDeadline = Number.POSITIVE_INFINITY;
		if (s !== null) {
			minHeadroom = s.minHeadroom;
			binding = s.bindingUtilization;
			weeklyHeadroom = s.weeklyHeadroom;
			// The HARVEST deadline starts as the WEEKLY reset, never the always-sooner
			// 5h; below it may move earlier to a non-renewing subscription's end.
			// No 5h fallback: an account without a weekly window is not harvestable.
			harvestDeadline = s.weeklyResetMs ?? Number.POSITIVE_INFINITY;
			sessionReset = s.sessionResetMs ?? Number.POSITIVE_INFINITY;
			if (
				s.minHeadroom <= HEADROOM_EPS ||
				s.bindingUtilization > 100 - HEADROOM_EPS
			) {
				// 5h safety gate: an account near any hard window's limit serves last.
				bucket = CAPACITY_BUCKET.NEAR_LIMIT;
				// Recovery = when the account STOPS being near-limit: the LAST reset
				// among the axes that bind it, not the first. extra_usage has no
				// reset, so when it binds the account never self-recovers.
				const extraBound =
					s.extraUsageUtilization !== null &&
					s.extraUsageUtilization > 100 - HEADROOM_EPS;
				const sessionBound = s.sessionHeadroom <= HEADROOM_EPS;
				const weeklyBound = s.weeklyHeadroom <= HEADROOM_EPS;
				if (extraBound || (!sessionBound && !weeklyBound)) {
					recoveryDeadline = Number.POSITIVE_INFINITY;
				} else {
					const bounds: Array<number | null> = [];
					if (sessionBound) bounds.push(s.sessionResetMs);
					// The BINDING weekly reset, never `weeklyResetMs`: the latter is the
					// earliest across ALL weekly windows, i.e. potentially an unrelated,
					// healthier window's reset. Unknown ⇒ Infinity, no fallback.
					if (weeklyBound) bounds.push(s.bindingWeeklyResetMs);
					recoveryDeadline = bounds.some(
						(b) => b === null || !Number.isFinite(b),
					)
						? Number.POSITIVE_INFINITY
						: Math.max(...(bounds as number[]));
				}
			} else if (s.weeklyResetMs === null) {
				// No weekly deadline → not harvestable; do NOT rank via the 5h reset.
				bucket = CAPACITY_BUCKET.UNKNOWN;
			} else {
				bucket = CAPACITY_BUCKET.HARVEST;
			}
		}
		const hold = capacity?.ceilingHold ?? null;
		if (hold !== null) {
			// Held at a usage ceiling: it cannot serve until every blocker clears,
			// however much the windows themselves have left. An undated hold has
			// no recovery to rank on.
			const liftsAt = hold.recoveryAtMs ?? Number.POSITIVE_INFINITY;
			recoveryDeadline =
				bucket === CAPACITY_BUCKET.NEAR_LIMIT
					? Math.max(recoveryDeadline, liftsAt)
					: liftsAt;
			bucket = CAPACITY_BUCKET.NEAR_LIMIT;
			minHeadroom = 0;
			binding = Math.max(binding, 100);
		}
		let harvestDeadlineSource: CapacityMetric["harvestDeadlineSource"] =
			"weekly_reset";
		if (bucket === CAPACITY_BUCKET.HARVEST) {
			const end = nonRenewingSubscriptionEnd(account, now);
			if (end !== null && end < harvestDeadline) {
				harvestDeadline = end;
				harvestDeadlineSource = "subscription_end";
			}
		}
		return {
			bucket,
			harvestDeadline,
			harvestDeadlineSource,
			weeklyHeadroom,
			sessionReset,
			minHeadroom,
			binding,
			util,
			recoveryDeadline,
		};
	}

	private sortAvailableAccounts(
		accounts: Account[],
		isAvailable: (account: Account) => boolean,
		now: number,
	): Account[] {
		const avail = accounts.filter((a) => isAvailable(a));
		// Snapshot per-account metrics once so the comparator stays pure/stable.
		const info = new Map<string, CapacityMetric & { seq: number }>();
		for (const a of avail) {
			info.set(a.id, {
				...this.capacityMetricFor(a, now),
				seq: this.lastPickedSeq.get(a.id) ?? 0,
			});
		}
		// Every account in `avail` was just inserted into `info`; the ?? fallback
		// is unreachable but keeps the comparator total without a non-null assert.
		const metricsFor = (id: string) =>
			info.get(id) ?? {
				bucket: CAPACITY_BUCKET.UNKNOWN,
				harvestDeadline: Number.POSITIVE_INFINITY,
				harvestDeadlineSource: "weekly_reset",
				weeklyHeadroom: 100,
				sessionReset: Number.POSITIVE_INFINITY,
				minHeadroom: 0,
				binding: 0,
				util: 0,
				recoveryDeadline: Number.POSITIVE_INFINITY,
				seq: 0,
			};
		return avail.sort((a, b) => {
			if (a.priority !== b.priority) return a.priority - b.priority;
			const x = metricsFor(a.id);
			const y = metricsFor(b.id);
			if (x.bucket !== y.bucket) return x.bucket - y.bucket;
			if (x.bucket === CAPACITY_BUCKET.HARVEST) {
				// FEFO on harvestDeadline: serve the account whose quota expires
				// soonest first (that's where unused budget is truly lost).
				if (x.harvestDeadline !== y.harvestDeadline)
					return x.harvestDeadline - y.harvestDeadline;
				// Tie on the deadline → more weekly headroom to harvest wins.
				if (x.weeklyHeadroom !== y.weeklyHeadroom)
					return y.weeklyHeadroom - x.weeklyHeadroom;
				return x.seq - y.seq; // least-recently-picked
			}
			if (x.bucket === CAPACITY_BUCKET.UNKNOWN) {
				// Preserve legacy least-used ordering for non-capacity providers;
				// seq only breaks genuine ties (cold accounts with no usage data).
				if (x.util !== y.util) return x.util - y.util;
				return x.seq - y.seq;
			}
			// NEAR_LIMIT: an account constrained only by its 5h window recovers at that
			// window's reset and returns to full HARVEST capacity; one constrained by
			// its weekly is out for days. Prefer soonest genuine recovery, then least
			// utilized, then least-recently-picked.
			if (x.recoveryDeadline !== y.recoveryDeadline)
				return x.recoveryDeadline - y.recoveryDeadline;
			if (x.binding !== y.binding) return x.binding - y.binding;
			return x.seq - y.seq;
		});
	}

	/**
	 * Emit a single compact DEBUG line explaining a select() decision. Filters
	 * to available accounts and ranks them through sortAvailableAccounts so the
	 * logged order is the real ranking — including when a sticky pick (affinity /
	 * session) overrides what FEFO would have chosen, which is visible because the
	 * chosen account (marked `*`) need not be first in the ranked list.
	 *
	 * Only constructs the string when DEBUG is actually enabled. Not called from
	 * peek() (read-only) or from inside sortAvailableAccounts (used for fallback
	 * tails too — would be noisy).
	 */
	private logSelection(
		decision: string,
		chosen: Account | null,
		accounts: Account[],
		isAvailable: (account: Account) => boolean,
		now: number,
	): void {
		// Avoid building the (potentially long) line when DEBUG is off.
		if (this.log.getLevel() > LogLevel.DEBUG) return;

		const ranked = this.sortAvailableAccounts(accounts, isAvailable, now);
		const MAX = 10;
		const shown = ranked.slice(0, MAX);
		const parts = shown.map((a) => {
			const m = this.capacityMetricFor(a, now);
			const bucketLabel = CAPACITY_BUCKET_LABEL[m.bucket] ?? "UNKNOWN";
			// reset= reflects the deadline that actually drives HARVEST ranking,
			// marked when it is a subscription end rather than the weekly reset;
			// the parenthesized 5h reset is shown for context only.
			const reset =
				m.harvestDeadline === Number.POSITIVE_INFINITY
					? "none"
					: `${Math.round((m.harvestDeadline - now) / 60000)}m${
							m.harvestDeadlineSource === "subscription_end" ? "(sub-end)" : ""
						}`;
			const fiveHour =
				m.sessionReset === Number.POSITIVE_INFINITY
					? "none"
					: `${Math.round((m.sessionReset - now) / 60000)}m`;
			// NEAR_LIMIT rows are ranked by the genuine recovery deadline, so show it
			// — otherwise the logged order would look unexplained for that bucket.
			const recovery =
				m.bucket === CAPACITY_BUCKET.NEAR_LIMIT
					? m.recoveryDeadline === Number.POSITIVE_INFINITY
						? " recovery=none"
						: ` recovery=${Math.round((m.recoveryDeadline - now) / 60000)}m`
					: "";
			const mark = chosen && a.id === chosen.id ? "*" : "";
			return `${a.name}${mark}[${bucketLabel} reset=${reset}(5h=${fiveHour}) headroom=${Math.round(m.minHeadroom)}% util=${Math.round(m.util)}%${recovery}]`;
		});
		if (ranked.length > MAX) parts.push(`(+${ranked.length - MAX} more)`);
		this.log.debug(
			`Selection [${decision}] chose ${chosen?.name ?? "none"} (* marks chosen): ${parts.join(" ")}`,
		);
	}

	private recordComparatorPick(account: Account): void {
		this.lastPickedSeq.set(account.id, ++this.pickSeq);
	}

	/**
	 * Side-effect-free preview of the filtered & ordered accounts a fresh,
	 * no-affinity request would consider, BEFORE the proxy applies its own
	 * gates (provider overload, usage throttling, context-window, burst).
	 *
	 * isPeekAvailable simulates the auto-unpause that select() performs on
	 * safe-reason paused accounts (auto_fallback_enabled + window elapsed).
	 * Without it, peekRanked() and select() disagree whenever such an account
	 * is the would-be Primary, flagging the wrong row on the dashboard while
	 * real traffic goes to the auto-unpaused one.
	 *
	 * peekRanked() has no RequestMeta, so it has no per-request affinity. The
	 * ranking it produces = where a FRESH request would harvest = the FEFO
	 * order. We deliberately do NOT mirror select()'s global active-session
	 * stickiness here: real client traffic is affinity-keyed and routes via
	 * FEFO on a miss, and keying off session_start made it stick to whichever
	 * account most recently STARTED a session — including a 0-request session
	 * opened on an idle account during post-restart warm-up — instead of the
	 * actual harvest target.
	 */
	peekRanked(accounts: Account[]): Account[] {
		const now = Date.now();
		return this.sortAvailableAccounts(
			accounts,
			(account) => isPeekAvailable(account, now),
			now,
		);
	}

	peek(accounts: Account[]): string | null {
		return this.peekRanked(accounts)[0]?.id ?? null;
	}

	select(accounts: Account[], meta: RequestMeta): Account[] {
		const now = Date.now();

		// Check if session tracking should be bypassed (for auto-refresh messages)
		const bypassHeader = meta.headers?.get("x-clankermux-bypass-session");
		const bypassSession = meta.internal === true && bypassHeader === "true";

		if (bypassSession) {
			this.log.debug("Session tracking bypassed due to bypass header");
		}

		// Cache availability checks within this request lifecycle
		const availabilityCache = new Map<string, boolean>();
		const getCachedAvailability = (account: Account): boolean => {
			if (!availabilityCache.has(account.id)) {
				availabilityCache.set(account.id, isAccountAvailable(account, now));
			}
			return availabilityCache.get(account.id) || false;
		};

		// Auto-unpause side-effect: recovered auto_fallback_enabled accounts that
		// were paused for a safe reason (overage / rate_limit_window) are returned
		// to the pool here, BEFORE affinity/session resolution runs, so they are
		// candidates for the affinity / fresh-pick paths below. We deliberately do
		// NOT early-return a re-sorted pool from this loop: pinned sessions stay on
		// their account (priority/FEFO govern only new/unpinned picks), and the
		// normal selection path already routes new sessions to the best available
		// account once the unpause has run.
		const fallbackCandidates = this.checkForAutoFallbackAccounts(accounts, now);
		const skippedByReason = new Map<string, string[]>();
		for (const candidate of fallbackCandidates) {
			// If the candidate is paused, only auto-unpause if it was paused due to
			// overage, or `rate_limit_window` (reserved/future pause reason) — never auto-unpause
			// manual or failure_threshold pauses.
			if (candidate.paused && this.store?.resumeAccount) {
				const canAutoUnpause = isSelfHealingPauseReason(candidate.pause_reason);
				if (canAutoUnpause) {
					this.log.info(
						`Unpausing account ${candidate.name} due to auto-fallback reactivation`,
					);
					const store = this.store;
					detachStoreWrite(
						() => store.resumeAccount?.(candidate.id),
						this.log,
						`unpause of ${candidate.name}`,
					);
					candidate.paused = false;
					// Invalidate the cache so getCachedAvailability reflects the unpause
					availabilityCache.delete(candidate.id);
				} else {
					const reason = candidate.pause_reason || "unknown";
					if (!skippedByReason.has(reason)) {
						skippedByReason.set(reason, []);
					}
					skippedByReason.get(reason)?.push(candidate.name);
				}
			}
		}

		for (const [reason, names] of skippedByReason) {
			this.log.info(
				`Skipping auto-unpause of ${names.length} account(s) paused for '${reason}': ${names.join(", ")}`,
			);
		}

		if (!bypassSession) {
			const affinityKey = this.getAffinityKey(meta);
			const affinityMapKeys = this.getAffinityMapKeys(meta);
			let previousAccountId = affinityMapKeys
				? (this.affinityByKey.get(affinityMapKeys.pin)?.accountId ?? null)
				: null;
			let resolution = this.resolveAffinity(
				accounts,
				affinityMapKeys?.pin ?? null,
				now,
				getCachedAvailability,
			);
			let seeded = false;
			if (resolution.kind === "miss" && affinityMapKeys?.anchor) {
				const anchored = this.resolveAnchor(
					accounts,
					affinityMapKeys.anchor,
					getCachedAvailability,
				);
				if (anchored) {
					resolution = { kind: "hit", account: anchored };
					previousAccountId = anchored.id;
					seeded = true;
				}
			}

			if (resolution.kind === "hit") {
				const affinedAccount = resolution.account;
				// Affinity-first: a pinned session that is available ALWAYS keeps its
				// account, immune to priority edits and auto-fallback recovery.
				// Priority/FEFO govern only new/unpinned picks — never an established
				// pin while its account is healthy.
				this.resetSessionIfExpired(affinedAccount);
				this.rememberAffinity(meta, affinedAccount, now);
				this.log.info(
					seeded
						? `Starting ${this.getAffinityLabel(meta)} affinity on its conversation's account ${affinedAccount.name}`
						: `Continuing ${this.getAffinityLabel(meta)} affinity on account ${affinedAccount.name} (${affinedAccount.session_request_count} requests in session)`,
				);
				// FEFO-consistent fallback tail: order the non-sticky candidates
				// through the capacity comparator, not bare priority. The sticky
				// primary stays prepended.
				const others = this.sortAvailableAccounts(
					accounts.filter((a) => a.id !== affinedAccount.id),
					getCachedAvailability,
					now,
				);
				this.setRoutingMeta(
					meta,
					"affinity_hit",
					affinedAccount,
					others.length + 1,
					{
						affinityKey,
						previousAccountId,
						// The affined account IS the cache account and was selected; expose
						// it as the held account so a first-attempt transient 429 on it can
						// route into the hold path instead of diverting to a sibling.
						heldAccountId: affinedAccount.id,
					},
				);
				this.logSelection(
					"affinity_hit",
					affinedAccount,
					accounts,
					getCachedAvailability,
					now,
				);
				return [affinedAccount, ...others];
			}

			// The affined account is transiently unavailable (short 429, 529
			// overload, probe cooldown). Serve this request from the next best
			// candidate WITHOUT overwriting affinity, so the key snaps back
			// to its warmed account once the cooldown lifts. Switching providers
			// here is futile for server-wide overloads anyway.
			if (resolution.kind === "hold") {
				const available = this.sortAvailableAccounts(
					accounts,
					getCachedAvailability,
					now,
				);
				if (available.length === 0) {
					// STORM-DEGRADE (Finding 1): the pinned cache account AND every
					// sibling are cooled — there is no available candidate to serve THIS
					// request. We still record the held (cache-affinity) account in
					// routing meta before returning the empty list, so the proxy's
					// no-accounts terminal can run the transparent burst-retry HOLD on
					// the cache account instead of immediately 503-ing pool_exhausted.
					// Without this, the worst storm moment (all accounts cooled) would
					// bypass the hold entirely — exactly when holding the warm cache
					// account matters most. selectedAccount is null / 0 candidates here
					// (setRoutingMeta tolerates both); heldAccountId carries the pin.
					this.setRoutingMeta(meta, "affinity_hold", null, 0, {
						affinityKey,
						previousAccountId,
						heldAccountId: resolution.heldAccountId,
					});
					return [];
				}
				const chosenAccount = available[0];
				this.resetSessionIfExpired(chosenAccount);
				// NOTE: deliberately NOT calling rememberAffinity — the held
				// account keeps its claim on this affinity key.
				// Decision-point logging: surface WHY we held vs reassigned — the held
				// account's rate-limit reason, remaining cooldown, and which rule fired
				// (a transient/server-wide reason vs a short [<15min] cooldown). The
				// held account is the affinity-pinned one (resolution.heldAccountId); it
				// is present in `accounts` (resolveAffinity found it there).
				const heldAccount = accounts.find(
					(a) => a.id === resolution.heldAccountId,
				);
				const heldReason = heldAccount?.rate_limited_reason ?? null;
				const heldUntil = heldAccount?.rate_limited_until ?? null;
				const remainingMs = heldUntil && heldUntil > now ? heldUntil - now : 0;
				const heldRule =
					heldReason && TRANSIENT_RATE_LIMIT_REASONS.has(heldReason)
						? "transient-reason"
						: `short-cooldown(<${Math.round(AFFINITY_REASSIGN_MIN_COOLDOWN_MS / 60_000)}min)`;
				this.log.info(
					`Holding ${this.getAffinityLabel(meta)} affinity (account ${resolution.heldAccountId} temporarily unavailable) — serving from ${chosenAccount.name} this request; reason=${heldReason ?? "unknown"} remainingCooldownMs=${remainingMs} rule=${heldRule}`,
				);
				this.setRoutingMeta(
					meta,
					"affinity_hold",
					chosenAccount,
					available.length,
					{
						affinityKey,
						previousAccountId,
						// The pinned (cache-warm) account is cooled and a sibling is being
						// served this request — expose the PINNED account, not the served
						// sibling, so the burst-retry feature can hold/re-probe it.
						heldAccountId: resolution.heldAccountId,
					},
				);
				this.recordComparatorPick(chosenAccount);
				this.logSelection(
					"affinity_hold",
					chosenAccount,
					accounts,
					getCachedAvailability,
					now,
				);
				const others = available.filter((a) => a.id !== chosenAccount.id);
				return [chosenAccount, ...others];
			}

			// No affinity yet (miss) or the affined account is durably gone
			// (reassign). Choose a fresh candidate directly instead of inheriting
			// some other project's most-recent global session, and pin it. This
			// keeps each warmed project cache stable once assigned while still
			// honoring priority/utilization.
			if (
				affinityKey &&
				(resolution.kind === "miss" || resolution.kind === "reassign")
			) {
				const available = this.sortAvailableAccounts(
					accounts,
					getCachedAvailability,
					now,
				);
				if (available.length === 0) return [];
				const chosenAccount = available[0];
				this.resetSessionIfExpired(chosenAccount);
				this.rememberAffinity(meta, chosenAccount, now);
				const decision =
					resolution.kind === "reassign"
						? "affinity_reassigned"
						: "affinity_miss";
				this.setRoutingMeta(meta, decision, chosenAccount, available.length, {
					affinityKey,
					previousAccountId,
				});
				this.recordComparatorPick(chosenAccount);
				this.logSelection(
					decision,
					chosenAccount,
					accounts,
					getCachedAvailability,
					now,
				);
				const others = available.filter((a) => a.id !== chosenAccount.id);
				return [chosenAccount, ...others];
			}
		}

		// Find account with active session (most recent session_start within window)
		// Only for providers that require session duration tracking
		let activeAccount: Account | null = null;
		let mostRecentSessionStart = 0;

		for (const account of accounts) {
			if (
				this.hasActiveSession(account, now) &&
				account.session_start &&
				account.session_start > mostRecentSessionStart
			) {
				activeAccount = account;
				mostRecentSessionStart = account.session_start;
			}
		}

		// Log session tracking decisions for debugging
		if (activeAccount) {
			this.log.debug(
				`Active session found for account ${activeAccount.name} (provider: ${activeAccount.provider})`,
			);
		} else {
			this.log.debug(
				`No active sessions found, will select from available accounts`,
			);
		}

		// If we have an active account and it's available, use it. Affinity-first:
		// an established session keeps its account, immune to priority edits —
		// priority/FEFO govern only new/unpinned picks below.
		if (activeAccount && getCachedAvailability(activeAccount)) {
			// Reset session if expired (shouldn't happen but just in case)
			if (!bypassSession) {
				this.resetSessionIfExpired(activeAccount);
				this.rememberAffinity(meta, activeAccount, now);
			}
			this.log.info(
				`Continuing session for account ${activeAccount.name} (${activeAccount.session_request_count} requests in session)`,
			);
			// FEFO-consistent fallback tail: order the non-sticky candidates
			// through the capacity comparator, not bare priority. The sticky
			// primary stays prepended.
			const others = this.sortAvailableAccounts(
				accounts.filter((a) => a.id !== activeAccount.id),
				getCachedAvailability,
				now,
			);
			this.setRoutingMeta(
				meta,
				"global_session",
				activeAccount,
				others.length + 1,
			);
			this.logSelection(
				"global_session",
				activeAccount,
				accounts,
				getCachedAvailability,
				now,
			);
			return [activeAccount, ...others];
		}

		// No active session or active account is rate limited.
		// Filter available accounts and sort by priority (lower number = higher
		// priority). Within the same priority tier, break ties via the FEFO
		// capacity comparator (see sortAvailableAccounts) so the account whose
		// capacity expires soonest is harvested first.
		const available = this.sortAvailableAccounts(
			accounts,
			getCachedAvailability,
			now,
		);

		if (available.length === 0) return [];

		// Pick the highest priority account (first in sorted list) and start a new session with it
		const chosenAccount = available[0];
		if (!bypassSession) {
			this.resetSessionIfExpired(chosenAccount);
			this.rememberAffinity(meta, chosenAccount, now);
		}
		this.setRoutingMeta(
			meta,
			"priority_utilization",
			chosenAccount,
			available.length,
		);
		this.recordComparatorPick(chosenAccount);
		this.logSelection(
			"priority_utilization",
			chosenAccount,
			accounts,
			getCachedAvailability,
			now,
		);

		// Return chosen account first, then others as fallback (already sorted by priority)
		const others = available.filter((a) => a.id !== chosenAccount.id);
		return [chosenAccount, ...others];
	}

	/**
	 * Check for higher priority accounts that have auto-fallback enabled and have become available
	 * due to rate limit reset
	 */
	private checkForAutoFallbackAccounts(
		accounts: Account[],
		now: number,
	): Account[] {
		// isAutoUnpauseCandidate is the shared structural test (auto-fallback on,
		// paused, provider with a resettable usage window, window elapsed, no live
		// cooldown of our own). This method used to re-implement it with its own
		// `rate_limited_until <= now` boundary, which is exactly how the two
		// strategies drifted. Requiring `paused` is behaviour-neutral here: the
		// consuming loop only acts on paused candidates.
		const resetAccounts = accounts.filter((account) =>
			isAutoUnpauseCandidate(account, now),
		);

		if (resetAccounts.length === 0) return [];

		// Sort by priority (lower number = higher priority)
		return resetAccounts.sort((a, b) => a.priority - b.priority);
	}
}
