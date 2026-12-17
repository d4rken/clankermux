import {
	claudeUsageReadHeaders,
	collectObservedWindows,
	type ExtractedClaimReading,
	type FiveHourClaimShape,
	normalizeAnthropicUsage,
	type ObservedWindow,
	reportsNoSessionWindow,
} from "@clankermux/core";
import { Logger } from "@clankermux/logger";
import {
	type AnthropicLimitEntry,
	type AnthropicUsageData,
	type CapacitySignal,
	type DevinUsageData,
	supportsUsageTracking,
} from "@clankermux/types";
import {
	type AlibabaCodingPlanUsageData,
	fetchAlibabaCodingPlanUsageData,
	getRepresentativeAlibabaCodingPlanUtilization,
	getRepresentativeAlibabaCodingPlanWindow,
} from "./alibaba-coding-plan-usage-fetcher";
import {
	fetchGrokSubscriptionUsage,
	type GrokSubscriptionUsageData,
	getRepresentativeGrokSubscriptionUtilization,
} from "./grok-subscription-usage-fetcher";
import {
	fetchKiloUsageData,
	getRepresentativeKiloUtilization,
	getRepresentativeKiloWindow,
	type KiloUsageData,
} from "./kilo-usage-fetcher";
import {
	fetchMinimaxUsageData,
	getRepresentativeMinimaxUtilization,
	getRepresentativeMinimaxWindow,
	type MinimaxUsageData,
} from "./minimax-usage-fetcher";
import type { CodexCreditsInfo } from "./providers/codex/usage";
import {
	DevinSessionAuthenticationError,
	devinClient,
} from "./providers/devin/client";
import {
	buildUsageView,
	type HeaderWindows,
	headerWindowsFromClaims,
	isUsageViewFresh,
	mergeHeaderWindows,
	reportsPollOnlyAxis,
	type UsageView,
} from "./usage-header-view";
import {
	ANTHROPIC_USAGE_READ_MIN_GAP_MS,
	UsageReadBudget,
	type UsageReadGrant,
} from "./usage-read-budget";
import { isGenuineWindowRoll } from "./window-reset";
import {
	fetchZaiUsage,
	getRepresentativeZaiTokenWindow,
	getRepresentativeZaiUtilization,
	type ZaiUsageData,
	type ZaiUsageWindow,
} from "./zai-usage-fetcher";

const log = new Logger("UsageFetcher");

/**
 * Max age of a cached usage entry before it is considered stale for ROUTING.
 *
 * Read contracts differ by method:
 *  - get() / getAge(): evicting. A stale entry is treated as absent — the read
 *    returns null AND deletes the entry.
 *  - peek(): non-evicting DATA read. A stale entry returns null but is left in
 *    place (so later eviction and window-reset comparisons see it).
 *  - peekAge(): non-evicting AGE read, and one of the exceptions to the
 *    "stale → null" rule — it returns the entry's TRUE age even when stale, and
 *    only returns null when NO entry exists. This lets pure observers (e.g. the
 *    usage snapshot sampler) apply their own freshness threshold, independent of
 *    this TTL. Pair it with peek() when staleness should gate the data itself.
 *  - peekWrittenAt(): non-evicting ABSOLUTE WRITE-TIME read, another exception
 *    to "stale → null" — it returns the entry's true timestamp even
 *    when stale, and null only when NO entry exists. For callers comparing an
 *    entry's write time across an await; never reconstruct that instant as
 *    `now - peekAge()` (two clock reads, so it skews by whatever elapsed between
 *    them).
 *  - peekWithAge(): non-evicting DATA+AGE read for the DASHBOARD. Also returns a
 *    stale entry (data plus its true age) so the UI can render an honest "as of"
 *    age instead of claiming the data is unavailable; it returns null only when
 *    no entry exists or the entry is past the much longer
 *    {@link UI_STALE_HORIZON_MS}. Never used by routing. Reports `observedAtMs`
 *    alongside the write time — see the provenance note below.
 *
 * WRITE TIME IS NOT OBSERVATION TIME. Every entry carries both:
 *  - `timestamp`, the moment it was WRITTEN here. It is what all the freshness
 *    and TTL logic above runs on, and nothing else.
 *  - `observedAtMs`, when the reading itself was OBSERVED at the provider, or
 *    null when the writer cannot honestly say.
 * They coincide for a live fetch and diverge for a RECONSTRUCTED reading — the
 * Codex stored-payload recovery re-seeds this cache with headers that may
 * predate the write by hours, and it seeds through {@link UsageCache.setUntimed}
 * so the entry keeps saying "observation time unknown" on every later read.
 * Anything deriving an "as of" stamp or anchoring a projection MUST read
 * `observedAtMs`; taking the write time instead is how a recovered reading
 * silently gains a fresh, confident timestamp on the second refetch.
 */
export const USAGE_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * How long a cached reading stays worth SHOWING (as an aged value) after it has
 * stopped being worth ROUTING on. Past this horizon peekWithAge() reports
 * absence and the dashboard falls back to the persisted snapshot. Deliberately
 * generous (3x the routing TTL): the failure it guards against is a poller that
 * died, and a half-hour-old number labelled with its age is still more useful
 * than a blank card.
 */
export const UI_STALE_HORIZON_MS = 30 * 60_000;

/**
 * Demand-aware polling cadence (Anthropic only — see {@link PollingPolicy}).
 *
 * IDLE_POLL_INTERVAL_MS: the base cadence a *cold* account (no recent traffic)
 * polls at.
 *
 * IDLE_REFRESH_LEAD_MS: headroom subtracted from {@link USAGE_CACHE_TTL_MS} when
 * scheduling, to absorb the refresh round-trip.
 *
 * WHAT IS ACTUALLY GUARANTEED: {@link computePollDelay} clamps the scheduled
 * DELAY of every demand-aware HEALTHY poll — active and idle alike — to
 * `USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS`. That bounds the timer, not the
 * age of the entry when its replacement is written: the true end-to-end gap is
 * `resolver latency + delay + timer lateness + token latency + fetch latency`,
 * and only `delay` is under our control. IDLE_REFRESH_LEAD_MS is HEADROOM for
 * that tail (a local DB read, a possible token refresh and a 5s-timeout HTTP
 * call — comfortably inside 60s in practice), NOT a proof. The negative-only
 * idle jitter (see {@link idleJitterFraction}) is belt-and-braces on top: idle
 * jitter can only pull a poll earlier, never later.
 *
 * The guarantee that a user NEVER sees a false "Live usage unavailable" comes
 * from the display side, not from this schedule: the dashboard reads through
 * {@link UsageCache.peekWithAge}, which keeps serving an expired entry (labelled
 * with its true age) up to {@link UI_STALE_HORIZON_MS}. The cadence work here
 * makes the common case fresh; the non-evicting read makes the tail honest.
 *
 * This replaces the original reasoning, which held that "letting an idle entry
 * lapse past the TTL between polls is safe" because routing fails open and the
 * account-selector can `refreshNow` on demand. That was true of ROUTING but
 * ignored the DASHBOARD: the accounts endpoint read the same cache, so every gap
 * between expiry and the replacement fetch painted a healthy account with the
 * amber "Live usage unavailable" banner. With a 10-minute cadence, ±20% jitter
 * and a 10-minute TTL, roughly half of all idle cycles produced such a gap.
 *
 * The clamp applies ONLY to the demand-aware healthy cadence. Non-demand-aware
 * providers (Zai/Kilo/Alibaba) pass no policy and keep their configured cadence
 * verbatim. Retry-after and the exponential failure backoff are likewise
 * unclamped — a failing account should keep backing off, and there is no fresh
 * reading to protect. (A successful on-demand {@link UsageCache.refreshNow}
 * ends such a backoff early; see that method.)
 *
 * ACTIVITY_RECENCY_MS: how recently an account must have served a request to be
 * treated as "active" (poll at the configured active cadence). 15 minutes.
 *
 * HEADER-FED: an active account whose routing view is being kept fresh by its
 * own responses' 5h/7d headers polls at the idle cadence anyway (see
 * `UsageCache.isHeaderFed`); the poll then only has to keep the view's base and
 * the windows headers do not carry within the cache TTL.
 *
 * MAX_BACKOFF_MS: ceiling for the exponential failure backoff (unchanged).
 */
const IDLE_POLL_INTERVAL_MS = 10 * 60_000;
export const IDLE_REFRESH_LEAD_MS = 60_000;
const ACTIVITY_RECENCY_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

/**
 * Optional per-account polling policy passed as the final argument to
 * {@link UsageCache.startPolling}. Only the Anthropic setup opts in
 * (`demandAware: true`); Zai/Kilo/Alibaba pass nothing and keep the fixed
 * cadence they always had.
 *
 * Activity source (why an in-memory map + optional resolver, not a captured
 * `Account`): a startup-captured `account.last_used` goes stale immediately, so
 * it must never drive cadence. Instead the request/proxy path calls
 * {@link UsageCache.noteActivity} to record real-time activity in an in-memory
 * map on the cache — this doubles as the idle→active re-arm signal (see
 * `noteActivity`). `getLastActivityMs` is an OPTIONAL live resolver consulted
 * ONLY on cold start (before the account has served any request this process,
 * e.g. just after a restart): it reads the *current* DB `last_used` so an
 * account that was busy right before a restart still polls at the active cadence
 * without waiting for its next request. Once any activity is observed in-memory,
 * the map wins and the resolver is not consulted.
 */
export interface PollingPolicy {
	/** Opt in to recency-based active/idle cadence. Anthropic-only. */
	demandAware?: boolean;
	/**
	 * Cold-start fallback activity source: the account's CURRENT `last_used`
	 * (ms since epoch) read live, or null/undefined when unknown. May be async.
	 * Consulted only when no in-memory activity has been observed yet.
	 */
	getLastActivityMs?: (
		accountId: string,
	) => number | null | Promise<number | null>;
	/** Override the idle base cadence (defaults to IDLE_POLL_INTERVAL_MS). */
	idleIntervalMs?: number;
	/** Override the activity-recency threshold (defaults to ACTIVITY_RECENCY_MS). */
	activityRecencyMs?: number;
	/**
	 * Defer the FIRST fetch by this many ms (the server's boot stagger, so a
	 * restart doesn't 429 the shared /oauth/usage bucket with one burst per
	 * account). Registration is NOT deferred: the token provider is installed
	 * synchronously, so `refreshNow` works from t=0. The stagger used to defer
	 * the whole `startPolling` call instead, which made `refreshNow` a silent
	 * no-op for the first `index * 5s` after every restart — a 429 in that
	 * window found the cache empty AND unrefreshable, every evidence rung of
	 * the 429 ladder failed open, and a family-scoped 429 locked the account
	 * account-wide (Claude-Backup-2, 2026-08-02, 14.4h).
	 */
	initialDelayMs?: number;
	onAnthropicUsageObservation?: (
		observation: AnthropicUsageObservation,
	) => Promise<void>;
	/** An Anthropic reading shows a window at its limit that the last one did not. */
	onAnthropicLimitReached?: (accountId: string) => void;
	/**
	 * Asked before each healthy poll is armed: true holds the account on the
	 * active cadence whatever its activity or header freshness. A rejection
	 * counts as false. See {@link UsageCache.reconsiderPollCadence} for a
	 * change that should take effect before the next poll.
	 */
	prefersActiveCadence?: (accountId: string) => boolean | Promise<boolean>;
}

/**
 * Pure recency decision: given the account's last-activity timestamp, pick the
 * base cadence and whether it is the idle cadence. Non-demand-aware accounts
 * always get the fixed active interval (their existing behavior).
 *
 * The idle cadence is `max(activeInterval, min(idleInterval, idleCap))` where
 * `idleCap = USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS`:
 *  - the `min` pulls the idle BASE under the refresh cap,
 *  - the outer `max` keeps the long-standing rule that an idle account is never
 *    polled FASTER than the configured active cadence.
 *
 * A configured active cadence above the cap therefore leaves this function
 * returning an over-cap idle interval — that is deliberate and harmless, because
 * {@link computePollDelay} clamps the final DELAY of both branches to the same
 * ceiling. At that ceiling idle simply equals active, so the "idle is never
 * faster than active" rule still holds while the schedule stays inside the TTL.
 *
 * `headerFresh` selects the idle cadence whatever the activity, marked
 * `headerFed` so the schedule can tell it from a cold account. `holdActive`
 * (`PollingPolicy.prefersActiveCadence`) outranks both.
 */
export function computeDemandAwareInterval(
	opts: Pick<
		PollingPolicy,
		"demandAware" | "idleIntervalMs" | "activityRecencyMs"
	>,
	lastActivityMs: number | null,
	activeIntervalMs: number,
	now: number,
	headerFresh = false,
	holdActive = false,
): { intervalMs: number; isIdle: boolean; headerFed?: true } {
	if (!opts.demandAware || holdActive)
		return { intervalMs: activeIntervalMs, isIdle: false };
	const idleIntervalMs = Math.max(
		activeIntervalMs,
		Math.min(
			opts.idleIntervalMs ?? IDLE_POLL_INTERVAL_MS,
			USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS,
		),
	);
	if (headerFresh)
		return { intervalMs: idleIntervalMs, isIdle: true, headerFed: true };
	const recencyMs = opts.activityRecencyMs ?? ACTIVITY_RECENCY_MS;
	if (lastActivityMs != null && now - lastActivityMs < recencyMs) {
		return { intervalMs: activeIntervalMs, isIdle: false };
	}
	return { intervalMs: idleIntervalMs, isIdle: true };
}

/**
 * Fold the caller's symmetric jitter value into the NEGATIVE-only range the idle
 * cadence requires: `[-0.2, 0.2]` → `[-0.1, 0]`, i.e. a delay in
 * `[0.9, 1.0] x interval`. Idle polls may only be pulled EARLIER, never pushed
 * past the cap that guarantees the refresh lands before the cache entry expires;
 * accounts still de-synchronize, just within a one-sided 10% band. Uniform in,
 * uniform out; and 0 in (the tests' deterministic value) is still 0 out.
 */
export function idleJitterFraction(symmetricJitterFraction: number): number {
	return -Math.abs(symmetricJitterFraction) / 2;
}

/**
 * Pure poll-delay decision combining, in priority order: (1) a server
 * retry-after (wins outright), (2) exponential failure backoff (wins over the
 * base cadence — a failing account keeps backing off regardless of active/idle),
 * then (3) the demand-aware active/idle base cadence with jitter. `jitterFraction`
 * is the caller's random value in [-0.2, 0.2] (0 in tests for determinism); the
 * ACTIVE cadence applies it symmetrically, the IDLE cadence folds it to
 * negative-only via {@link idleJitterFraction}.
 *
 * The healthy demand-aware delay (BOTH branches, post-jitter) is then clamped to
 * `USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS` so the schedule stays inside the
 * cache TTL for ANY configured cadence — including a caller-supplied
 * `activeIntervalMs` above the ceiling, and the ACTIVE re-arm that
 * `noteActivity()` performs when a sleeping idle account wakes. Paths (1) and (2)
 * and non-demand-aware providers are deliberately left unclamped.
 */
export function computePollDelay(params: {
	demandAware?: boolean;
	idleIntervalMs?: number;
	activityRecencyMs?: number;
	activeIntervalMs: number;
	lastActivityMs: number | null;
	/** The account's routing view is being kept fresh by response headers. */
	headerFresh?: boolean;
	/** `PollingPolicy.prefersActiveCadence` answered true. */
	holdActive?: boolean;
	failures: number;
	retryAfterMs: number | null;
	now: number;
	jitterFraction: number;
}): { delayMs: number; isIdle: boolean; headerFed?: true } {
	if (params.retryAfterMs != null)
		return { delayMs: params.retryAfterMs, isIdle: false };
	if (params.failures > 0) {
		return {
			delayMs: Math.min(
				params.activeIntervalMs * 2 ** params.failures,
				MAX_BACKOFF_MS,
			),
			isIdle: false,
		};
	}
	const { intervalMs, isIdle, headerFed } = computeDemandAwareInterval(
		params,
		params.lastActivityMs,
		params.activeIntervalMs,
		params.now,
		params.headerFresh,
		params.holdActive,
	);
	const fraction = isIdle
		? idleJitterFraction(params.jitterFraction)
		: params.jitterFraction;
	const jittered = intervalMs + intervalMs * fraction;
	// Only the demand-aware healthy cadence is clamped; a provider without a
	// policy keeps its configured cadence verbatim (byte-identical behavior).
	const delayMs = params.demandAware
		? Math.min(jittered, USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS)
		: jittered;
	return headerFed ? { delayMs, isIdle, headerFed } : { delayMs, isIdle };
}

export interface UsageWindow {
	utilization: number;
	resets_at: string | null;
}

export interface ExtraUsage {
	is_enabled: boolean;
	monthly_limit: number | null;
	used_credits: number | null;
	utilization: number | null;
}

export interface UsageData {
	// Core windows (always present in older API versions). `five_hour` is
	// nullable: Codex retired its rolling 5h window, so a Codex producer emits
	// `null` to mean "no window" — distinct from a real `{utilization:0,...}`
	// window that Anthropic still reports when its 5h window is idle at 0%.
	five_hour: UsageWindow | null;
	seven_day: UsageWindow;
	seven_day_oauth_apps?: UsageWindow;
	seven_day_opus?: UsageWindow | null;
	// New fields from 2025-11 API update (all optional for backward compatibility)
	seven_day_sonnet?: UsageWindow | null;
	iguana_necktie?: unknown; // Unknown purpose, keep as flexible type
	extra_usage?: ExtraUsage;
	/**
	 * Anthropic's generic per-window array (`kind`/`group`/`percent`/…). Present
	 * alongside the flat windows today and expected to become the ONLY source as
	 * upstream drops the flat keys. Typed here so the routing-critical reads can
	 * see it; normalized via `normalizeAnthropicUsage`.
	 */
	limits?: AnthropicLimitEntry[];
	/** Codex-only: in-response credits state. Absent for other providers. */
	codexCredits?: CodexCreditsInfo | null;
	// Allow any additional fields Anthropic might add in the future
	[key: string]: UsageWindow | ExtraUsage | unknown;
}

// Union type for all provider usage data
export type AnyUsageData =
	| DevinUsageData
	| UsageData
	| AnthropicUsageData
	| ZaiUsageData
	| KiloUsageData
	| AlibabaCodingPlanUsageData
	| MinimaxUsageData
	| GrokSubscriptionUsageData;

/**
 * Extract the primary window reset timestamp (ms) from usage data.
 * Returns null if the provider doesn't expose a reset time or it isn't available.
 */
export function extractWindowResetTime(
	data: AnyUsageData,
	provider: string,
): number | null {
	if (provider === "devin") {
		const usage = data as DevinUsageData;
		const window = getRepresentativeDevinWindow(usage);
		return window ? (usage[window]?.resetAt ?? null) : null;
	}
	if (provider === "zai") {
		// Same window the utilization and window-name readers report. Preferring
		// tokens_limit outright can name a reset belonging to the other window,
		// because zai's reset order is not its duration order: the week can reset
		// sooner than the 5h.
		const zai = data as ZaiUsageData;
		return getRepresentativeZaiTokenWindow(zai)?.window.resetAt ?? null;
	}
	if (provider === "grok-subscription") {
		// The weekly pool is the only window, so its refill is the only boundary
		// there is. Reported whether or not the percentage is known: a rollover is
		// a fact about the clock, not about the reading.
		return (data as GrokSubscriptionUsageData).weeklyResetAt ?? null;
	}
	if (provider === "minimax") {
		const m = data as MinimaxUsageData;
		// Prefer the BINDING window's reset; with neither bound, the short window's
		// reset is the sooner-actionable one.
		if (getRepresentativeMinimaxWindow(m) === "seven_day") {
			return m.seven_day?.resetAt ?? null;
		}
		return m.five_hour?.resetAt ?? m.seven_day?.resetAt ?? null;
	}
	if (provider === "anthropic" || provider === "codex") {
		const d = data as UsageData;
		// The primary (5h session) window reset. Prefer the flat `five_hour` window
		// ONLY when it's a real (finite-utilization) window; a present-but-empty flat
		// window must NOT shadow a valid `limits[]` `session` entry (upstream is
		// dropping the flat keys). Fully-flat payloads are byte-identical (no
		// limits[] → the flat reset is always used regardless of utilization).
		const flat = d.five_hour;
		let resetsAt: string | null = null;
		if (
			flat &&
			typeof flat.utilization === "number" &&
			Number.isFinite(flat.utilization)
		) {
			resetsAt = flat.resets_at ?? null;
		} else {
			const limits = (d as { limits?: AnthropicLimitEntry[] }).limits;
			if (Array.isArray(limits)) {
				// Require a finite numeric percent (matching the normalizer) before
				// trusting the limits[] session — a null/NaN-percent entry carries no
				// window evidence.
				resetsAt =
					limits.find(
						(e) =>
							e.kind === "session" &&
							typeof e.percent === "number" &&
							Number.isFinite(e.percent),
					)?.resets_at ?? null;
			}
			// No usable limits session — fall back to the (possibly empty) flat reset.
			if (!resetsAt && flat) resetsAt = flat.resets_at ?? null;
		}
		if (!resetsAt) return null;
		const ms = new Date(resetsAt).getTime();
		return Number.isFinite(ms) ? ms : null;
	}
	return null;
}

/**
 * How long the usage endpoint is treated as rate-limited after a 429 that
 * carried no usable `Retry-After`.
 */
export const USAGE_RATE_LIMITED_DEFAULT_MS = 5 * 60 * 1000;

/**
 * The delay a `Retry-After` header asks for, given as delta-seconds or as an
 * HTTP-date. Null when the header is absent, unparseable, or names no delay in
 * the future ("0", a past date).
 */
export function parseRetryAfterMs(
	value: string | null,
	now: number = Date.now(),
): number | null {
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) {
		return seconds > 0 ? Math.round(seconds * 1000) : null;
	}
	const dateMs = Date.parse(value);
	if (!Number.isFinite(dateMs)) return null;
	return dateMs > now ? dateMs - now : null;
}

/** Claude Code's headers for the Anthropic OAuth usage endpoint. */
export function anthropicOAuthUsageHeaders(
	accessToken: string,
): Record<string, string> {
	return claudeUsageReadHeaders(accessToken);
}

/**
 * Fetch usage data from Anthropic's OAuth usage endpoint
 */
export interface UsageFetchResult {
	data: UsageData | null;
	retryAfterMs: number | null; // Set when server returns retry-after on 429
	/** The endpoint answered 429, with or without a usable Retry-After. */
	rateLimited?: boolean;
	/**
	 * The usage endpoint refused access. This can be an organization setting
	 * or a subscription/seat problem; the response does not prove expiration.
	 */
	failureKind: "usage_permission_denied" | null;
}

/**
 * Classify a non-OK usage-endpoint response. A 403 with an Anthropic
 * permission_error body proves access was denied, not that a subscription expired.
 */
export function classifyUsageFetchFailure(
	status: number,
	errorBody: string | null,
): "usage_permission_denied" | null {
	if (status !== 403 || !errorBody) return null;
	try {
		const parsed = JSON.parse(errorBody) as { error?: { type?: string } };
		return parsed.error?.type === "permission_error"
			? "usage_permission_denied"
			: null;
	} catch {
		return null;
	}
}

export async function fetchUsageData(
	accessToken: string,
): Promise<UsageFetchResult> {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 5000);
	try {
		const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
			method: "GET",
			headers: anthropicOAuthUsageHeaders(accessToken),
			signal: controller.signal,
		});

		if (!response.ok) {
			const errorMessage = response.statusText;
			const responseHeaders = Object.fromEntries(response.headers.entries());

			// Extract retry-after on 429 so callers can schedule smarter backoff
			let retryAfterMs: number | null = null;
			if (response.status === 429) {
				const retryAfter = response.headers.get("retry-after");
				retryAfterMs = parseRetryAfterMs(retryAfter);
				if (retryAfterMs !== null) {
					log.warn(`Usage endpoint rate-limited, retry-after: ${retryAfter}`);
				}
			}

			let errorBody: string | null = null;
			try {
				errorBody = await response.text();
				log.error(
					`Failed to fetch usage data: ${response.status} ${errorMessage}`,
					{
						status: response.status,
						statusText: errorMessage,
						url: "https://api.anthropic.com/api/oauth/usage",
						headers: responseHeaders,
						errorBody: errorBody,
						timestamp: new Date().toISOString(),
					},
				);
			} catch {
				log.error(
					`Failed to fetch usage data: ${response.status} ${errorMessage}`,
					{
						status: response.status,
						statusText: errorMessage,
						url: "https://api.anthropic.com/api/oauth/usage",
						headers: responseHeaders,
						timestamp: new Date().toISOString(),
					},
				);
			}
			return {
				data: null,
				retryAfterMs,
				rateLimited: response.status === 429,
				failureKind: classifyUsageFetchFailure(response.status, errorBody),
			};
		}

		const data = (await response.json()) as UsageData;
		return { data, retryAfterMs: null, failureKind: null };
	} catch (error) {
		// Ensure we have a proper error object for logging
		const errorMessage =
			error instanceof Error
				? error.message
				: typeof error === "object" && error !== null
					? JSON.stringify(error)
					: String(error);

		log.error("Error fetching usage data:", errorMessage || "Unknown error");
		return { data: null, retryAfterMs: null, failureKind: null };
	} finally {
		clearTimeout(timeoutId);
	}
}

/** One account-level window considered for the representative reading. */
interface RepresentativeCandidate {
	/** Flat-payload window name, used verbatim as the reported window. */
	name: string;
	utilization: number;
}

/**
 * Resolve THE representative account-level window for an Anthropic/Codex
 * windowed payload — both its utilization and its name, from one and the same
 * candidate. Utilization and window naming must never be derived independently:
 * that is how a mixed payload came to report a number from one window under the
 * name of another.
 *
 * Candidates, and only these: the account-session (5h), the account-wide weekly,
 * and the OAuth-apps weekly (`seven_day_oauth_apps`). The session + weekly are
 * sourced through {@link normalizeAnthropicUsage} so flat AND `limits[]`-only
 * payloads read identically; the OAuth-apps window (the Claude Code weekly quota
 * — the binding constraint for OAuth accounts) is folded in from the flat field,
 * since the normalizer's account-wide windows don't capture it. `weekly_scoped`
 * and the model-scoped flat windows (`seven_day_opus`/`seven_day_sonnet`) are
 * NOT account-level, and `extra_usage` is deliberately excluded.
 *
 * Why exclude `extra_usage`: overage-credit exhaustion is handled by the
 * dedicated `out_of_credits` floor-until cooldown path, NOT this generic
 * usage-based clear guard; and `getAccountCapacitySignal` still folds
 * `extra_usage` into `bindingUtilization` for load-balancer deprioritization —
 * so excluding it here only affects the cooldown-clear guard, intentionally.
 *
 * Returns `null` when no candidate carries evidence.
 */
function resolveRepresentativeWindow(
	usage: UsageData | null,
	now: number,
): RepresentativeCandidate | null {
	if (!usage) return null;

	const normalized = normalizeAnthropicUsage(
		usage as AnthropicUsageData | null,
		now,
	);
	const candidates: RepresentativeCandidate[] = [];
	if (normalized.session) {
		candidates.push({
			name: "five_hour",
			utilization: normalized.session.utilization,
		});
	}
	if (normalized.weeklyAll) {
		candidates.push({
			name: "seven_day",
			utilization: normalized.weeklyAll.utilization,
		});
	}
	// (If Anthropic ever carries an OAuth-apps-equivalent in `limits[]`, add it to
	// the normalizer; flat is the known shape today.)
	const oauth = usage.seven_day_oauth_apps;
	if (
		oauth &&
		typeof oauth.utilization === "number" &&
		Number.isFinite(oauth.utilization)
	) {
		candidates.push({
			name: "seven_day_oauth_apps",
			utilization: oauth.utilization,
		});
	}

	if (candidates.length === 0) return null;
	return candidates.reduce((prev, current) =>
		current.utilization > prev.utilization ? current : prev,
	);
}

/**
 * Representative account-wide utilization: the utilization of the binding
 * account-level window resolved by {@link resolveRepresentativeWindow} (which
 * documents exactly which windows count and why).
 *
 * **Returns `null` when there is no account-level evidence — NEVER 0.** The old
 * reader collapsed "no windows" into `0`, which read as "plenty of headroom"
 * and (at the capacity-restored path) FALSELY CLEARED an account's
 * `rate_limited_until` cooldown for a `limits[]`-only payload. `null` keeps the
 * cooldown; a real 100% weekly (incl. OAuth-apps) stays 100 (never clears).
 */
export function getRepresentativeUtilization(
	usage: UsageData | null,
	now: number = Date.now(),
): number | null {
	return resolveRepresentativeWindow(usage, now)?.utilization ?? null;
}

/**
 * Result of one usage fetch.
 *
 * `superseded` is a THIRD state, distinct from success and failure: the fetch
 * belonged to a poll generation (or token provider) that was replaced while it
 * was in flight, or it started before a {@link UsageCache.fenceAndRefetch}, so
 * it says nothing at all about the live poller. Callers must drop it rather
 * than fold it into `success === false` — counting it as a failure pushes a
 * healthy replacement poller into exponential backoff and lets its usage data
 * go stale. A fenced fetch leaves its generation live, so the loop that issued
 * it must still reschedule.
 */
interface UsageFetchOutcome {
	success: boolean;
	retryAfterMs: number | null;
	superseded?: boolean;
	/** No request was sent: the shared rate-limit deadline still stands. */
	deferred?: boolean;
}

/**
 * What a successful usage poll reports to the capacity-restored listener. The
 * poller REPORTS evidence; it does not decide whether a cooldown may be cleared
 * (that is the listener's job, which knows the cooldown's reason and age).
 */
export interface CapacityRestoredEvidence {
	accountId: string;
	/** Account-wide representative utilization observed by this poll (< 100). */
	utilization: number;
	/**
	 * The overage window's utilization, or null when absent. REPORTED, never
	 * enforced here: the account-wide representative excludes `extra_usage`, and
	 * a spent overage bucket is the `out_of_credits` floor's business — vetoing on
	 * it would block a legitimate recovery of a genuinely-restored account.
	 */
	extraUsageUtilization: number | null;
	/**
	 * Wall clock captured immediately BEFORE the usage request went out. This is
	 * the causal boundary the listener compares a cooldown's `rate_limited_at`
	 * against: a cooldown written while this request was in flight is temporally
	 * ambiguous, so it must wait for the next poll rather than be cleared by a
	 * reading that may predate it.
	 */
	fetchStartedAt: number;
	/**
	 * Every window the payload reported with a reset (epoch ms + utilization),
	 * account-wide AND per-family scoped, elapsed or not — see
	 * `collectObservedWindows`. The listener uses it to tell a STALE recorded
	 * `rate_limit_reset` (owned by no window that is still spent: an
	 * out-of-band reset moved the boundary, or a gift reset drained the window
	 * in place) from a CORRECT future one (a spent per-family weekly the
	 * account-wide representative does not see). Reported, never interpreted
	 * here.
	 */
	observedWindows: ObservedWindow[];
}

/**
 * Whether a successful usage poll carries capacity-restored evidence worth
 * reporting: the account-wide representative utilization is a NUMBER below 100,
 * i.e. no account-wide window (5h session, weekly, OAuth-apps weekly) is spent.
 *
 * LEVEL-triggered, not edge-triggered: it is evaluated on every successful poll
 * and does not depend on any prior observation. Edge detection (a `100 → <100`
 * crossing) is lossy — an account locked while its weekly sits at 40% never
 * produces such a transition — and loses events across restarts.
 *
 * `null` NEVER reports: a `limits[]`-only payload once collapsed to 0, read as
 * "plenty of headroom", and falsely cleared a cooldown. No evidence is not
 * evidence of headroom.
 */
export function shouldReportCapacityRestored(
	representativeUtilization: number | null,
): representativeUtilization is number {
	return representativeUtilization !== null && representativeUtilization < 100;
}

/**
 * Name the most restrictive account-level window — the same candidate
 * {@link getRepresentativeUtilization} reports the number for, resolved by
 * {@link resolveRepresentativeWindow}.
 */
export function getRepresentativeWindow(
	usage: UsageData | null,
	now: number = Date.now(),
): string | null {
	return resolveRepresentativeWindow(usage, now)?.name ?? null;
}

/**
 * Get the representative utilization for any supported provider type.
 * Returns null if the provider is not supported or data is unavailable.
 */
export function getRepresentativeUtilizationForProvider(
	data: AnyUsageData,
	provider: string,
): number | null {
	switch (provider) {
		case "devin": {
			const usage = data as DevinUsageData;
			const window = getRepresentativeDevinWindow(usage);
			return window ? (usage[window]?.utilization ?? null) : null;
		}
		case "anthropic":
		case "codex": {
			const d = data as UsageData;
			// Source the account-session (5h) and account-wide weekly windows through
			// the normalizer PER-WINDOW so flat AND `limits[]`-only AND mixed payloads
			// all resolve (the normalizer reads flat five_hour/seven_day first, else
			// the limits[] session/weekly_all entries). Then fold in the flat
			// OAuth-apps weekly window (Claude Code quota — not captured by the
			// normalizer) and `extra_usage` (kept for this ranking function's purpose).
			// Only account-level windows count; model-scoped seven_day_opus/sonnet are
			// excluded (mutual fallbacks, never both present).
			const normalized = normalizeAnthropicUsage(
				d as unknown as AnthropicUsageData,
				Date.now(),
			);
			const utils: number[] = [];
			if (normalized.session) utils.push(normalized.session.utilization);
			if (normalized.weeklyAll) utils.push(normalized.weeklyAll.utilization);
			if (d.seven_day_oauth_apps?.utilization != null)
				utils.push(d.seven_day_oauth_apps.utilization);
			if (d.extra_usage?.utilization != null)
				utils.push(d.extra_usage.utilization);
			return utils.length > 0 ? Math.max(...utils) : null;
		}
		case "zai":
			return getRepresentativeZaiUtilization(data as ZaiUsageData);
		case "kilo": {
			return getRepresentativeKiloUtilization(data as KiloUsageData);
		}
		case "alibaba-coding-plan": {
			return getRepresentativeAlibabaCodingPlanUtilization(
				data as AlibabaCodingPlanUsageData,
			);
		}
		case "minimax": {
			return getRepresentativeMinimaxUtilization(data as MinimaxUsageData);
		}
		case "grok-subscription": {
			return getRepresentativeGrokSubscriptionUtilization(
				data as GrokSubscriptionUsageData,
			);
		}
		default:
			return null;
	}
}

/** Calendar windows remain distinct from the five-hour session used elsewhere. */
export function getRepresentativeDevinWindow(
	usage: DevinUsageData,
): "daily" | "weekly" | null {
	let selected: "daily" | "weekly" | null = null;
	for (const name of ["daily", "weekly"] as const) {
		const window = usage[name];
		if (!window || !Number.isFinite(window.utilization)) continue;
		if (
			selected === null ||
			window.utilization > (usage[selected]?.utilization ?? -Infinity)
		)
			selected = name;
	}
	return selected;
}

function devinCapacity(
	usage: DevinUsageData,
	now: number,
): CapacitySignal | null {
	const windows = [usage.daily, usage.weekly].filter(
		(window): window is NonNullable<DevinUsageData["daily"]> =>
			window !== null && Number.isFinite(window.utilization),
	);
	if (
		windows.length === 0 ||
		windows.some((window) => window.resetAt !== null && window.resetAt <= now)
	)
		return null;
	const binding = Math.max(...windows.map((window) => window.utilization));
	const resets = windows.flatMap((window) =>
		window.resetAt !== null && Number.isFinite(window.resetAt)
			? [window.resetAt]
			: [],
	);
	const weekly =
		usage.weekly && Number.isFinite(usage.weekly.utilization)
			? usage.weekly
			: null;
	const weeklyReset =
		weekly?.resetAt != null && Number.isFinite(weekly.resetAt)
			? weekly.resetAt
			: null;
	return {
		minHeadroom: 100 - binding,
		sessionHeadroom: 100,
		soonestResetMs: resets.length ? Math.min(...resets) : null,
		bindingUtilization: binding,
		weeklyResetMs: weeklyReset,
		bindingWeeklyResetMs: weeklyReset,
		weeklyHeadroom: weekly ? 100 - weekly.utilization : 100,
		sessionResetMs: null,
		extraUsageUtilization: null,
	};
}

/**
 * Zai's capacity signal, built on the SESSION/WEEKLY split the Anthropic branch
 * uses rather than on `devinCapacity`'s calendar shape. Devin hardcodes
 * `sessionHeadroom: 100` and `sessionResetMs: null` because its windows are
 * daily/weekly; copied here, a Zai account with a spent five-hour window would
 * get `recoveryDeadline = Infinity` in the FEFO comparator and sort behind
 * every other near-limit account despite recovering within five hours.
 *
 * Model quotas only — `time_limit` caps the web tools, not inference, exactly
 * as `getRepresentativeZaiTokenWindow` reads it.
 */
function zaiCapacity(usage: ZaiUsageData, now: number): CapacitySignal | null {
	const session = readZaiWindow(usage.tokens_limit);
	const weekly = readZaiWindow(usage.tokens_limit_weekly);
	const hard = [session, weekly].filter(
		(w): w is { util: number; resetMs: number | null } => w !== null,
	);
	if (hard.length === 0) return null;
	// Content-staleness, as on the Anthropic branch: a present window already
	// past its reset means the cached datum predates a window roll, so the
	// answer is "unknown" rather than a number the caller would act on.
	for (const w of hard) {
		if (w.resetMs !== null && w.resetMs <= now) return null;
	}
	const resets = hard.flatMap((w) => (w.resetMs !== null ? [w.resetMs] : []));
	return {
		minHeadroom: Math.min(...hard.map((w) => 100 - w.util)),
		sessionHeadroom: session ? 100 - session.util : 100,
		soonestResetMs: resets.length ? Math.min(...resets) : null,
		bindingUtilization: Math.max(...hard.map((w) => w.util)),
		weeklyResetMs: weekly?.resetMs ?? null,
		// One weekly window, so it is the binding one by construction; an unknown
		// reset on it leaves the deadline ambiguous and the gates fail open.
		bindingWeeklyResetMs: weekly?.resetMs ?? null,
		weeklyHeadroom: weekly ? 100 - weekly.util : 100,
		sessionResetMs: session?.resetMs ?? null,
		// Zai has no overage axis: nothing here is resetless.
		extraUsageUtilization: null,
	};
}

/**
 * A grok-subscription reading as a capacity signal. One weekly pool and no
 * session axis, so `sessionHeadroom` is the "no such window" value (100) and
 * `sessionResetMs` is null — the same convention `zaiCapacity` uses for a
 * missing window, kept so no consumer has to know which providers have one.
 *
 * Null when the percentage is UNKNOWN, matching the content-staleness rule
 * below: a signal with `minHeadroom: 100` would state full headroom on an
 * account nobody measured.
 */
function grokSubscriptionCapacity(
	usage: GrokSubscriptionUsageData,
	now: number,
): CapacitySignal | null {
	const util = usage.weeklyUtilization;
	if (util === null || !Number.isFinite(util)) return null;
	const resetMs =
		typeof usage.weeklyResetAt === "number" &&
		Number.isFinite(usage.weeklyResetAt)
			? usage.weeklyResetAt
			: null;
	// Content-staleness, as on the Anthropic and Zai branches: a reset that has
	// already arrived means the cached datum predates the roll, so the answer is
	// "unknown" rather than a number the caller would act on.
	if (resetMs !== null && resetMs <= now) return null;
	const headroom = 100 - util;
	return {
		minHeadroom: headroom,
		sessionHeadroom: 100,
		soonestResetMs: resetMs,
		bindingUtilization: util,
		weeklyResetMs: resetMs,
		// One weekly window, so it is the binding one by construction.
		bindingWeeklyResetMs: resetMs,
		weeklyHeadroom: headroom,
		sessionResetMs: null,
		// On-demand spend is tracked in cents against a cap, not as a utilization
		// window, so there is no resetless constraint to fold in here.
		extraUsageUtilization: null,
	};
}

/**
 * Every Zai MODEL window this reading reports with a reset, as the listener's
 * staleness test sees them. {@link ObservedWindow} carries no window name — the
 * consumer matches by reset-timestamp proximity plus utilization — so Zai's own
 * window names never enter the payload and cannot mismatch.
 *
 * `time_limit` is left out for the same reason it is left out of the
 * representative utilization: it caps the web tools, and no account-wide
 * cooldown is ever written from it.
 */
/**
 * How many windows under each key are at 100% or more. A scoped `limits[]`
 * entry is keyed by its model id, else its display name; entries with neither
 * share a key and are only counted, as nothing pairs one with its own earlier
 * reading.
 */
function anthropicWindowsAtLimit(
	data: AnthropicUsageData,
): Map<string, number> {
	const out = new Map<string, number>();
	const add = (key: string, utilization: number | null | undefined) => {
		const atLimit =
			typeof utilization === "number" &&
			Number.isFinite(utilization) &&
			utilization >= 100;
		out.set(key, (out.get(key) ?? 0) + (atLimit ? 1 : 0));
	};
	add("five_hour", data.five_hour?.utilization);
	add("seven_day", data.seven_day?.utilization);
	add("seven_day_oauth_apps", data.seven_day_oauth_apps?.utilization);
	add("seven_day_opus", data.seven_day_opus?.utilization);
	add("seven_day_sonnet", data.seven_day_sonnet?.utilization);
	for (const entry of data.limits ?? []) {
		const model = entry.scope?.model;
		const identity =
			model?.id != null
				? `id=${model.id}`
				: model?.display_name != null
					? `name=${model.display_name}`
					: "";
		add(
			`limit:${entry.kind}:${entry.group}:${entry.scope?.surface ?? ""}:${identity}`,
			entry.percent,
		);
	}
	return out;
}

/**
 * True when `next` has more windows at 100% or more under some key than
 * `previous` had: one that was below its limit, or absent, has reached it.
 */
export function anthropicReachedNewLimit(
	previous: AnthropicUsageData,
	next: AnthropicUsageData,
): boolean {
	const before = anthropicWindowsAtLimit(previous);
	for (const [key, count] of anthropicWindowsAtLimit(next)) {
		if (count > (before.get(key) ?? 0)) return true;
	}
	return false;
}

function collectZaiObservedWindows(usage: ZaiUsageData): ObservedWindow[] {
	const out: ObservedWindow[] = [];
	for (const window of [usage.tokens_limit, usage.tokens_limit_weekly]) {
		const read = readZaiWindow(window);
		if (read?.resetMs != null) {
			out.push({ resetMs: read.resetMs, utilization: read.util });
		}
	}
	return out;
}

/** One Zai window as {util, resetMs}, or null when absent / non-numeric. */
function readZaiWindow(
	window: ZaiUsageWindow | null | undefined,
): { util: number; resetMs: number | null } | null {
	const util = window?.percentage;
	if (!window || typeof util !== "number" || !Number.isFinite(util))
		return null;
	const resetMs = window.resetAt;
	return {
		util,
		resetMs: resetMs !== null && Number.isFinite(resetMs) ? resetMs : null,
	};
}

/**
 * Reduce a flat `UsageWindow` to {util, resetMs}, or null when absent / its
 * utilization is non-numeric. Used for the flat OAuth-apps weekly window, which
 * the normalizer's account-wide windows do not capture.
 */
function flatWindowToHard(
	w: UsageWindow | undefined,
): { util: number; resetMs: number | null } | null {
	if (!w || typeof w.utilization !== "number") return null;
	const ms = w.resets_at ? new Date(w.resets_at).getTime() : null;
	return {
		util: w.utilization,
		resetMs: ms !== null && Number.isFinite(ms) ? ms : null,
	};
}

export function getAccountCapacitySignal(
	data: AnyUsageData | null,
	provider: string,
	now: number,
): CapacitySignal | null {
	if (!data) return null;
	if (provider === "devin") return devinCapacity(data as DevinUsageData, now);
	if (provider === "zai") return zaiCapacity(data as ZaiUsageData, now);
	if (provider === "grok-subscription")
		return grokSubscriptionCapacity(data as GrokSubscriptionUsageData, now);
	// Only Anthropic and Codex share the windowed UsageData shape. Others map later.
	if (provider !== "anthropic" && provider !== "codex") return null;
	const d = data as UsageData;
	// Source the hard windows PER-WINDOW: the normalizer resolves the session (5h)
	// and account-wide weekly from flat five_hour/seven_day first, else the
	// limits[] session/weekly_all entries — so flat, limits[]-only, AND mixed
	// (flat + limits[]) payloads all rank correctly. The flat OAuth-apps weekly
	// window (Claude Code quota) is added on top since the normalizer doesn't
	// capture it. Fully-flat payloads are byte-identical to the prior behavior.
	const normalized = normalizeAnthropicUsage(
		d as unknown as AnthropicUsageData,
		now,
	);
	const hard: Array<{ util: number; resetMs: number | null }> = [];
	if (normalized.session) {
		hard.push({
			util: normalized.session.utilization,
			resetMs: normalized.session.resetMs,
		});
	}
	if (normalized.weeklyAll) {
		hard.push({
			util: normalized.weeklyAll.utilization,
			resetMs: normalized.weeklyAll.resetMs,
		});
	}
	const oauthWindow = flatWindowToHard(d.seven_day_oauth_apps);
	if (oauthWindow) hard.push(oauthWindow);

	if (hard.length === 0) return null;
	// Content-staleness: if any present hard window is already past its reset, the
	// cached datum predates a window roll — treat as unknown so callers refresh.
	for (const w of hard) {
		if (w.resetMs !== null && w.resetMs <= now) return null;
	}
	let minHeadroom = 100;
	let binding = 0;
	let soonest: number | null = null;
	for (const w of hard) {
		minHeadroom = Math.min(minHeadroom, 100 - w.util);
		binding = Math.max(binding, w.util);
		if (w.resetMs !== null) {
			soonest = soonest === null ? w.resetMs : Math.min(soonest, w.resetMs);
		}
	}
	// extra_usage has no reset window: it bounds bindingUtilization only.
	if (d.extra_usage?.utilization != null) {
		binding = Math.max(binding, d.extra_usage.utilization);
	}
	// Second pass over WEEKLY windows only — these drive the HARVEST deadline.
	// The 5-hour window always resets sooner than the 7-day, so ranking by the
	// overall soonest reset never prioritizes the weekly quota (where unused
	// budget is genuinely lost at the reset). Rank HARVEST by the weekly reset
	// instead; the 5-hour stays as the NEAR_LIMIT safety gate (via minHeadroom).
	// The account-wide weekly comes from the normalizer (flat seven_day OR limits
	// weekly_all); the flat OAuth-apps weekly is folded in on top.
	const weeklyWindows: Array<{ util: number; resetMs: number | null }> = [];
	if (normalized.weeklyAll) {
		weeklyWindows.push({
			util: normalized.weeklyAll.utilization,
			resetMs: normalized.weeklyAll.resetMs,
		});
	}
	if (oauthWindow) weeklyWindows.push(oauthWindow);
	let weeklyHeadroom = 100;
	let weeklyReset: number | null = null;
	for (const w of weeklyWindows) {
		weeklyHeadroom = Math.min(weeklyHeadroom, 100 - w.util);
		if (w.resetMs !== null)
			weeklyReset =
				weeklyReset === null ? w.resetMs : Math.min(weeklyReset, w.resetMs);
	}
	// Binding weekly window = the MOST-constrained (max utilization). Among all
	// windows tied at that max, the constraint persists until the LATEST reset, so
	// take the max; but if ANY tied window has an unknown reset, the binding reset
	// is ambiguous → null (the reservation gate then fails open on it).
	let bindingWeeklyResetMs: number | null = null;
	if (weeklyWindows.length > 0) {
		let maxWeeklyUtil = Number.NEGATIVE_INFINITY;
		for (const w of weeklyWindows)
			maxWeeklyUtil = Math.max(maxWeeklyUtil, w.util);
		const binding = weeklyWindows.filter((w) => w.util === maxWeeklyUtil);
		if (binding.some((w) => w.resetMs === null)) {
			bindingWeeklyResetMs = null;
		} else {
			bindingWeeklyResetMs = binding.reduce(
				(mx, w) => Math.max(mx, w.resetMs as number),
				Number.NEGATIVE_INFINITY,
			);
			if (!Number.isFinite(bindingWeeklyResetMs)) bindingWeeklyResetMs = null;
		}
	}
	// The 5h session window's own headroom — NOT recoverable from minHeadroom
	// (min() over all windows loses which window binds). 100 when absent.
	const sessionHeadroom = normalized.session
		? 100 - normalized.session.utilization
		: 100;
	return {
		minHeadroom,
		sessionHeadroom,
		soonestResetMs: soonest,
		bindingUtilization: binding,
		weeklyResetMs: weeklyReset,
		bindingWeeklyResetMs,
		weeklyHeadroom,
		// The 5h session window's own reset — NOT recoverable from soonestResetMs
		// (a min() across all hard windows loses which window it came from).
		sessionResetMs: normalized.session?.resetMs ?? null,
		// extra_usage is RESETLESS: it bounds bindingUtilization above but has no
		// reset, so an account it constrains never self-recovers. Surfaced
		// explicitly because bindingUtilization cannot say which axis produced it.
		extraUsageUtilization: d.extra_usage?.utilization ?? null,
	};
}

/**
 * The shortest freshness bound routing applies to the usage view, and the cap
 * on how long header readings let a busy account skip active polling.
 */
export const ROUTING_USAGE_MAX_AGE_MS = 180_000;

/**
 * Capacity from the polled reading alone, or null when it is older than
 * `maxAgeMs`. For decisions that read the poll's `limits[]` beside its
 * account-wide windows (the family-weekly gate), which must not see one
 * source's windows next to the other's scoped limits. Non-evicting: a stale
 * entry stays as the next poll's window-roll and limit-reached baseline.
 */
export function getFreshPollCapacity(
	cache: Pick<UsageCache, "peek" | "peekPollFreshAt">,
	accountId: string,
	provider: string,
	now: number,
	maxAgeMs: number,
): CapacitySignal | null {
	const freshAt = cache.peekPollFreshAt(accountId, now);
	if (freshAt === null || now - freshAt > maxAgeMs) return null; // stale → unknown
	return getAccountCapacitySignal(cache.peek(accountId), provider, now);
}

/**
 * The reading routing acts on: the poll with its 5h/7d windows updated from
 * later responses' headers (see {@link UsageCache.peekUsageView}), or null when
 * that view is not fresh within `maxAgeMs` (see `isUsageViewFresh`). With no
 * header readings, or for any provider but Anthropic, this is the poll reading
 * under the poll's own age, as {@link getFreshPollCapacity} reads it.
 */
export function getFreshRoutingUsage(
	cache: Pick<UsageCache, "peekUsageView">,
	accountId: string,
	provider: string,
	now: number,
	maxAgeMs: number,
): AnyUsageData | null {
	// The base may be as old as the UI horizon: poll-sourced axes still carry
	// the poll's write time and fail `maxAgeMs` on their own.
	const view = cache.peekUsageView(
		accountId,
		provider,
		now,
		UI_STALE_HORIZON_MS,
	);
	if (view === null || !isUsageViewFresh(view, now, maxAgeMs)) return null;
	return view.data;
}

/** {@link getAccountCapacitySignal} over {@link getFreshRoutingUsage}. */
export function getFreshRoutingCapacity(
	cache: Pick<UsageCache, "peekUsageView">,
	accountId: string,
	provider: string,
	now: number,
	maxAgeMs: number,
): CapacitySignal | null {
	return getAccountCapacitySignal(
		getFreshRoutingUsage(cache, accountId, provider, now, maxAgeMs),
		provider,
		now,
	);
}

/**
 * Type for a function that retrieves a fresh access token or API key
 */
export type AccessTokenProvider = () => Promise<string>;

/** Observe a successful Devin metadata read; recheck isCurrent after asynchronous work. */
export type DevinUsageMetadataCallback = (
	usage: DevinUsageData,
	sessionToken: string,
	isCurrent: () => boolean,
) => void | Promise<void>;

export interface DevinPollingCallbacks {
	onMetadata?: DevinUsageMetadataCallback;
	onAuthenticationFailure?: (
		sessionToken: string,
		isCurrent: () => boolean,
	) => void | Promise<void>;
}

/**
 * One cached reading, with its two independent instants kept apart.
 *
 * `timestamp` is the WRITE time and the sole input to every freshness/TTL
 * decision in this class. `observedAtMs` is the OBSERVATION time — when the
 * provider actually reported this reading — and is null when the writer cannot
 * honestly say. See the provenance note on {@link USAGE_CACHE_TTL_MS} for why
 * collapsing the two is a defect rather than a simplification.
 */
interface UsageCacheEntry {
	data: AnyUsageData;
	timestamp: number;
	observedAtMs: number | null;
	/** Restored from storage rather than read by this process. */
	restored?: true;
	/**
	 * The healthy cadence the poll that replaces this reading is armed on, or
	 * null when unknown. See {@link UsageCache.observationCadenceMs}.
	 */
	cadenceMs: number | null;
	/**
	 * The scheduled read that wrote this reading, until that read's own healthy
	 * re-arm settles `cadenceMs`. Absent for any other writer.
	 */
	pollRead?: symbol;
}

/** The scheduled read a fetch's reading belongs to, if any. */
interface FetchOrigin {
	pollRead: symbol | null;
}

/** Where Anthropic usage reads outlive the process. Must not throw. */
export interface AnthropicUsageReadStore {
	recordReadAt(accountId: string, at: number): void;
	recordReading(accountId: string, data: UsageData, observedAt: number): void;
}

/**
 * In-memory cache for usage data per account
 */
export interface AnthropicUsageObservation {
	accountId: string;
	accessToken: string;
	outcome: "success" | "permission_denied" | "unavailable";
	firstPermissionDenial: boolean;
	isCurrent: () => boolean;
}

class UsageCache {
	private cache = new Map<string, UsageCacheEntry>();
	private pollTimeouts = new Map<string, NodeJS.Timeout>();
	// Monotonic per-account poll generation. Bumped on every startPolling and read
	// on every (re)arm: a timer or async cold-start resolver left over from a
	// superseded generation can never arm a new timer. This is the AUTHORITATIVE
	// replacement guard — unlike the tokenProviders identity guard it still holds
	// when a caller reuses the same tokenProvider function reference across a
	// replacement. Deleted on stopPolling (same lifecycle as tokenProviders).
	private pollGenerations = new Map<string, number>();
	private failureCounts = new Map<string, number>();
	private tokenProviders = new Map<string, AccessTokenProvider>();
	private providerTypes = new Map<string, string>(); // Track provider type for each account
	private customEndpoints = new Map<string, string | null>(); // Track custom endpoints
	private windowResetCallbacks = new Map<string, (accountId: string) => void>();
	private devinMetadataCallbacks = new Map<string, DevinPollingCallbacks>();
	// When the usage API's 429 clears, and when that deadline was recorded: only
	// a fetch that started after it may clear it.
	private usageRateLimitedUntil = new Map<
		string,
		{ until: number; recordedAt: number }
	>();
	private capacityRestoredCallbacks = new Map<
		string,
		(evidence: CapacityRestoredEvidence) => void
	>();
	// Accounts whose last usage fetch failed with the usage-permission-denied
	// signature. Drives the once-per-transition usagePermissionDenied /
	// usageRecovered callbacks.
	private usagePermissionDeniedAccounts = new Set<string>();
	private anthropicUsageObservers = new Map<
		string,
		(observation: AnthropicUsageObservation) => Promise<void>
	>();
	private anthropicObservationTasks = new Map<string, Promise<void>>();
	private anthropicObservationVersions = new Map<string, number>();
	private anthropicLimitReachedCallbacks = new Map<
		string,
		(accountId: string) => void
	>();
	private usagePermissionDeniedCallbacks = new Map<
		string,
		(accountId: string) => void
	>();
	private usageRecoveredCallbacks = new Map<
		string,
		(accountId: string) => void
	>();
	// Optional per-account hook invoked when the token provider throws during a
	// poll tick. Returning true tells the loop to STOP polling this account
	// (e.g. the refresh token is dead AND the account is paused → unrecoverable
	// without a manual reauth). Absent/false → normal retry-with-backoff.
	private tokenRefreshFailureHandlers = new Map<
		string,
		(accountId: string, error: unknown) => boolean | Promise<boolean>
	>();
	// Accounts that have had at least one successful fetch this process. The
	// first success also fires usageRecovered so a usage_permission_denied pause
	// persisted before a restart can still be lifted once usage access returns.
	private hasSucceededOnce = new Set<string>();
	// In-flight fetch dedup, tagged with the poll generation that issued it. The
	// generation tag matters: a startPolling REPLACEMENT bumps the generation while
	// an old fetch may still be running, and a plain account-keyed map would hand
	// the new generation the old promise — whose result the new generation then
	// (correctly) rejects as stale, leaving it having performed NO fetch at all and
	// silently waiting for its next scheduled poll. Deduplicate only WITHIN a
	// generation.
	private inFlightFetches = new Map<
		string,
		{
			generation: number;
			fence: number;
			promise: Promise<UsageFetchOutcome>;
			origin: FetchOrigin;
		}
	>();
	// Per-account fence counter, advanced by fenceAndRefetch. A fetch records the
	// value current when it starts and is superseded once the counter moves past
	// it: its reading predates whatever made the fence necessary.
	private fences = new Map<string, number>();
	// Latest 5h/7d readings taken from proxied Anthropic responses' headers, and
	// the epoch a response must have been sent under to be recorded. startPolling
	// issues an epoch, delete() and fenceAndRefetch reissue it, stopPolling
	// withdraws it. The counter is shared by every account, so an id deleted and
	// reused can never match an epoch from before.
	private headerWindows = new Map<string, HeaderWindows>();
	private headerEpochs = new Map<string, number>();
	private nextHeaderEpoch = 0;
	// Idle trust (see pollFreshAtMs): upstream sends in flight per account, one
	// token each, and when one last began or ended. Facts about the account
	// rather than its poller, so kept across stopPolling.
	private quotaUseInFlight = new Map<string, Set<symbol>>();
	private lastQuotaUseAt = new Map<string, number>();
	// The cold-start activity resolver's last answer (the stored last use),
	// same lifecycle as lastActivityAt.
	private resolvedLastActivityAt = new Map<string, number>();
	// Demand-aware polling state (Anthropic only — set when startPolling receives
	// a PollingPolicy with demandAware:true). See PollingPolicy / noteActivity.
	private pollingPolicies = new Map<string, PollingPolicy>();
	// Real-time activity signal: the last time (ms since epoch) an account served
	// a request, recorded by noteActivity from the proxy path. Primary cadence
	// source and the idle→active re-arm trigger. Never a captured Account value.
	private lastActivityAt = new Map<string, number>();
	// Bookkeeping for the currently-armed poll timer so noteActivity can decide
	// whether an idle-sleeping account should be re-armed to the active cadence.
	private pollSchedule = new Map<
		string,
		{
			wakeAt: number;
			isIdle: boolean;
			activeBaseMs: number;
			headerFed?: true;
		}
	>();
	// The healthy cadence the account was last armed on (see pollCadenceMs).
	// Kept while a backoff timer runs, since a backoff is not a cadence.
	private pollCadences = new Map<string, number>();
	private anthropicReadStore: AnthropicUsageReadStore | null = null;
	// Kept across stopPolling: restarting an account's poller must not reopen
	// its read gap.
	private readonly anthropicReadBudget = new UsageReadBudget({
		gapMs: ANTHROPIC_USAGE_READ_MIN_GAP_MS,
		onRead: (accountId, at) =>
			this.anthropicReadStore?.recordReadAt(accountId, at),
	});

	/**
	 * Write a reading that was just FETCHED from the provider.
	 *
	 * The single clock read is deliberate: for a live fetch the write time and the
	 * observation time are the same instant, and taking `Date.now()` twice would
	 * record them a millisecond apart for no reason. The only writers that must
	 * NOT come through here are reconstructions with no trustworthy observation
	 * time — see {@link UsageCache.setUntimed}.
	 */
	private writeFetchedEntry(
		accountId: string,
		data: AnyUsageData,
		pollRead: symbol | null,
	): number {
		const observedAtMs = Date.now();
		this.cache.set(accountId, {
			data,
			timestamp: observedAtMs,
			observedAtMs,
			...this.acquisitionCadence(accountId, pollRead),
		});
		// A poll's explicit absence raises the header store's absence watermark,
		// so a 5h header reading observed before it never outlives it. The shape
		// stays header evidence alone.
		if (
			this.headerEpochs.has(accountId) &&
			(this.providerTypes.get(accountId) ?? "anthropic") === "anthropic" &&
			reportsNoSessionWindow(data as AnthropicUsageData)
		) {
			this.headerWindows.set(
				accountId,
				mergeHeaderWindows(this.headerWindows.get(accountId), {
					fiveHour: null,
					sevenDay: null,
					fiveHourShape: null,
					fiveHourAbsentAtMs: observedAtMs,
				}),
			);
		}
		return observedAtMs;
	}

	/**
	 * Schedule the next poll with exponential backoff on failures.
	 * If retryAfterMs is provided (from a 429 retry-after header), it takes
	 * precedence over the calculated backoff delay. `pollRead` is the scheduled
	 * read this arm follows; a healthy arm settles the reading it wrote.
	 */
	private scheduleNextPoll(
		accountId: string,
		tokenProvider: AccessTokenProvider,
		generation: number,
		baseIntervalMs: number,
		provider?: string,
		customEndpoint?: string | null,
		retryAfterMs?: number | null,
		pollRead: symbol | null = null,
	) {
		// Generation guard: a superseded poll loop must never (re)schedule.
		if (this.pollGenerations.get(accountId) !== generation) return;
		const failures = this.failureCounts.get(accountId) ?? 0;
		const policy = this.pollingPolicies.get(accountId);
		// The demand-aware active/idle decision only matters for a HEALTHY tick:
		// on a server retry-after or during failure backoff the backoff delay wins
		// regardless, and activity is irrelevant. Non-demand-aware providers always
		// take the fixed active cadence (their prior behavior, byte-identical).
		const healthyDemandAware =
			!!policy?.demandAware && failures === 0 && retryAfterMs == null;
		if (!healthyDemandAware) {
			this.armNextPoll(
				accountId,
				tokenProvider,
				generation,
				baseIntervalMs,
				provider,
				customEndpoint,
				retryAfterMs ?? null,
				null,
				false,
				pollRead,
			);
			return;
		}

		// Prefer the in-memory real-time activity map. Only when NOTHING has been
		// observed yet (cold start, e.g. just after a restart) do we consult the
		// injected live resolver — async, so guarded before arming.
		const mapActivity = this.lastActivityAt.get(accountId);
		const resolveActivity =
			mapActivity === undefined ? policy?.getLastActivityMs : undefined;
		const prefersActiveCadence = policy?.prefersActiveCadence;
		if (!resolveActivity && !prefersActiveCadence) {
			this.armNextPoll(
				accountId,
				tokenProvider,
				generation,
				baseIntervalMs,
				provider,
				customEndpoint,
				null,
				mapActivity ?? null,
				false,
				pollRead,
			);
			return;
		}
		// Resolver failure → treat as unknown activity → idle cadence (safe:
		// reduces pressure on the shared bucket). A failed cadence hook holds
		// nothing.
		const activity = resolveActivity
			? Promise.resolve()
					.then(() => resolveActivity(accountId))
					.catch(() => null)
			: Promise.resolve(null);
		const holdActive = prefersActiveCadence
			? Promise.resolve()
					.then(() => prefersActiveCadence(accountId))
					.catch(() => false)
			: Promise.resolve(false);
		Promise.all([activity, holdActive])
			.then(([resolved, hold]) =>
				this.armAfterResolve(
					accountId,
					tokenProvider,
					generation,
					baseIntervalMs,
					provider,
					customEndpoint,
					resolved ?? null,
					hold === true,
					pollRead,
				),
			)
			.catch((error) =>
				log.error(
					`Failed to arm the next usage poll for account ${accountId}`,
					error,
				),
			);
	}

	/**
	 * Arm the next poll after the (possibly async) cold-start activity resolver
	 * and cadence hook settled. Generation-guarded: a stopPolling()/restart
	 * during the await bumps (or clears) the generation, so a superseded resolver
	 * bails even if the caller reused the same tokenProvider reference (which
	 * would defeat the identity guard). The tokenProvider identity guard and the
	 * pollTimeouts presence check remain as belt-and-suspenders (the latter
	 * avoids double-arming if a timer was armed during the await).
	 */
	private armAfterResolve(
		accountId: string,
		tokenProvider: AccessTokenProvider,
		generation: number,
		baseIntervalMs: number,
		provider: string | undefined,
		customEndpoint: string | null | undefined,
		resolved: number | null,
		holdActive: boolean,
		pollRead: symbol | null,
	) {
		if (this.pollGenerations.get(accountId) !== generation) return;
		if (this.tokenProviders.get(accountId) !== tokenProvider) return;
		if (resolved !== null) this.resolvedLastActivityAt.set(accountId, resolved);
		if (this.pollTimeouts.has(accountId)) return;
		// Any real-time activity observed during the await wins over the DB value.
		const observed = this.lastActivityAt.get(accountId);
		this.armNextPoll(
			accountId,
			tokenProvider,
			generation,
			baseIntervalMs,
			provider,
			customEndpoint,
			null,
			observed ?? resolved,
			holdActive,
			pollRead,
		);
	}

	/**
	 * Compute the poll delay (retry-after / backoff / demand-aware base + jitter)
	 * and arm the timer. `activeBaseMs` is the configured active cadence, threaded
	 * unchanged across ticks; `lastActivityMs` only influences the healthy base
	 * cadence decision.
	 */
	private armNextPoll(
		accountId: string,
		tokenProvider: AccessTokenProvider,
		generation: number,
		activeBaseMs: number,
		provider: string | undefined,
		customEndpoint: string | null | undefined,
		retryAfterMs: number | null,
		lastActivityMs: number | null,
		holdActive = false,
		pollRead: symbol | null = null,
	) {
		// Generation guard: never arm a timer for a superseded poll loop.
		if (this.pollGenerations.get(accountId) !== generation) return;
		const failures = this.failureCounts.get(accountId) ?? 0;
		const policy = this.pollingPolicies.get(accountId);
		// ±20% random jitter so accounts spread out and don't lock into sync.
		// computePollDelay applies it symmetrically to the ACTIVE cadence and folds
		// it to negative-only for the IDLE cadence (which must never overshoot its
		// refresh-before-expiry cap).
		const jitterFraction = (Math.random() - 0.5) * 0.4;
		const now = Date.now();
		const headerFresh =
			!!policy?.demandAware && this.isHeaderFed(accountId, activeBaseMs, now);
		const { delayMs, isIdle, headerFed } = computePollDelay({
			demandAware: policy?.demandAware,
			idleIntervalMs: policy?.idleIntervalMs,
			activityRecencyMs: policy?.activityRecencyMs,
			activeIntervalMs: activeBaseMs,
			lastActivityMs,
			headerFresh,
			holdActive,
			failures,
			retryAfterMs,
			now,
			jitterFraction,
		});
		if (failures === 0 && retryAfterMs == null) {
			const { intervalMs } = computeDemandAwareInterval(
				policy ?? {},
				lastActivityMs,
				activeBaseMs,
				now,
				headerFresh,
				holdActive,
			);
			this.recordPollCadence(
				accountId,
				policy?.demandAware
					? Math.min(intervalMs, USAGE_CACHE_TTL_MS - IDLE_REFRESH_LEAD_MS)
					: intervalMs,
				pollRead,
			);
		}

		if (failures > 0) {
			log.info(
				`Usage poll backoff for account ${accountId}: retry in ${Math.round(delayMs / 1000)}s (${failures} consecutive failure(s))${retryAfterMs != null ? " [server retry-after]" : ""}`,
			);
		}

		const timeoutId = setTimeout(async () => {
			this.pollTimeouts.delete(accountId);
			this.pollSchedule.delete(accountId);
			// Bail if polling was stopped OR restarted (replaced) since this tick was
			// scheduled. The generation guard is authoritative — it catches a
			// stopPolling()+startPolling() (e.g. reauth) even when the same
			// tokenProvider reference is reused; the identity guard remains as a
			// secondary check so a stale closure never polls alongside the new one.
			if (this.pollGenerations.get(accountId) !== generation) return;
			if (this.tokenProviders.get(accountId) !== tokenProvider) return;

			// setTimeout discards this callback's promise and nothing installs a
			// process-level unhandledRejection handler, so anything escaping here
			// takes the process down. A throw is recorded as a failed poll and the
			// reschedule below still runs: polling is the only channel that
			// observes a locked account recover, so the loop must outlive one bad
			// tick. _doFetchAndCache has its own catch, but that catch can throw —
			// it JSON.stringify's a non-Error rejection value, which a circular
			// object turns into a TypeError.
			let success = false;
			let superseded = false;
			let nextRetryAfterMs: number | null = null;
			const pollRead = Symbol("poll read");
			try {
				const outcome = await this.fetchAndCache(
					accountId,
					tokenProvider,
					generation,
					provider,
					customEndpoint,
					pollRead,
				);
				// A superseded result is NOT a failure of the live poller — counting
				// it would push a perfectly healthy poller into exponential backoff
				// and let its usage data go stale. A replaced generation bails on the
				// guard below; a fenced fetch leaves the generation live and only
				// skips the failure accounting.
				superseded = outcome.superseded === true || outcome.deferred === true;
				success = outcome.success;
				nextRetryAfterMs = outcome.retryAfterMs;
			} catch (error) {
				log.error(
					`Usage poll threw for account ${accountId}; counting it as a failed poll`,
					error,
				);
			}
			// failureCounts belongs to whichever generation is live NOW. A rejection
			// carries no `superseded` flag, so without this check a throw from a
			// poll that was replaced mid-flight would charge its failure to the
			// replacement and push a healthy poller into backoff.
			const stillCurrent =
				this.pollGenerations.get(accountId) === generation &&
				this.tokenProviders.get(accountId) === tokenProvider;
			if (!stillCurrent) return;
			if (success) {
				this.failureCounts.delete(accountId); // reset streak on success
			} else if (!superseded) {
				const count = (this.failureCounts.get(accountId) ?? 0) + 1;
				this.failureCounts.set(accountId, count);
			}
			// scheduleNextPoll re-checks the generation itself; the catch keeps a
			// throw here off the process, though it does leave this account unarmed
			// until something else restarts polling for it.
			try {
				this.scheduleNextPoll(
					accountId,
					tokenProvider,
					generation,
					activeBaseMs,
					provider,
					customEndpoint,
					nextRetryAfterMs,
					pollRead,
				);
			} catch (error) {
				log.error(
					`Failed to arm the next usage poll for account ${accountId}`,
					error,
				);
			}
		}, delayMs);

		this.pollTimeouts.set(accountId, timeoutId);
		this.pollSchedule.set(accountId, {
			wakeAt: Date.now() + delayMs,
			isIdle,
			activeBaseMs,
			...(headerFed ? { headerFed } : {}),
		});
	}

	/**
	 * Whether the account's routing view stays fresh from its own responses'
	 * headers without this poll: 5h (a reading, or a response with no 5h claim
	 * at all) and 7d both taken from headers observed within the routing bound
	 * (twice the active cadence, as for `usage_poll_interval_ms`, capped at
	 * {@link ROUTING_USAGE_MAX_AGE_MS}), and no poll-only axis reported that
	 * would still need the poll inside that bound. The view's base is read as
	 * routing reads it.
	 */
	private isHeaderFed(
		accountId: string,
		activeBaseMs: number,
		now: number,
	): boolean {
		const stored = this.headerWindows.get(accountId);
		const fiveHour =
			stored?.fiveHour ??
			(stored?.fiveHourShape?.kind === "absent" ? stored.fiveHourShape : null);
		if (!fiveHour || !stored?.sevenDay) return false;
		const boundMs = Math.min(2 * activeBaseMs, ROUTING_USAGE_MAX_AGE_MS);
		if (
			now - fiveHour.observedAtMs > boundMs ||
			now - stored.sevenDay.observedAtMs > boundMs
		) {
			return false;
		}
		const view = this.peekUsageView(
			accountId,
			"anthropic",
			now,
			UI_STALE_HORIZON_MS,
		);
		return (
			view !== null &&
			view.fiveHour.source !== "poll" &&
			view.sevenDay.source !== "poll" &&
			!reportsPollOnlyAxis(view.data)
		);
	}

	/**
	 * Record that an account just served a request (the demand-aware activity
	 * signal) and, if it is currently sleeping on an idle-cadence timer, re-arm it
	 * to the active cadence promptly. Without this an account that goes from idle
	 * to busy could wait out most of a ~10-minute idle sleep before the scheduler
	 * notices. Cheap and guarded: a NO-OP for providers without demand-aware
	 * polling and for stopped pollers (never resurrects one).
	 *
	 * The membership guards run BEFORE recording activity so the `lastActivityAt`
	 * map stays bounded to accounts with an ACTIVE demand-aware poller: a late
	 * response after polling stopped, or traffic on a non-demand-aware account,
	 * records nothing (and stopPolling prunes the entry), so the map can't grow
	 * without bound.
	 */
	noteActivity(accountId: string, now: number = Date.now()): void {
		const policy = this.pollingPolicies.get(accountId);
		if (!policy?.demandAware) return;
		// Don't resurrect a stopped poller (and don't record activity for one —
		// stopPolling has removed the token provider and pruned lastActivityAt).
		const tokenProvider = this.tokenProviders.get(accountId);
		if (!tokenProvider) return;
		// Only record activity once we know a demand-aware poller is active for this
		// account — bounds the map to live pollers (pruned on stopPolling).
		this.lastActivityAt.set(accountId, now);
		const sched = this.pollSchedule.get(accountId);
		// Only re-arm when currently sleeping on an IDLE timer. An active or
		// backoff timer is left untouched (backoff must keep winning).
		if (!sched?.isIdle) return;
		// Fresh response headers already keep routing current: stay on the idle
		// timer. Once they lapse, activity re-arms as for any idle account.
		if (this.isHeaderFed(accountId, sched.activeBaseMs, now)) return;
		// Skip if the pending idle wake is already within ~one active interval
		// (incl. max +20% jitter) — re-arming could only push it further out.
		if (sched.wakeAt - now <= sched.activeBaseMs * 1.2) return;
		// Re-arm within the CURRENT generation (defensive: only if one is live).
		const generation = this.pollGenerations.get(accountId);
		if (generation === undefined) return;
		const existing = this.pollTimeouts.get(accountId);
		if (existing) clearTimeout(existing);
		this.pollTimeouts.delete(accountId);
		this.pollSchedule.delete(accountId);
		// scheduleNextPoll re-reads lastActivityAt (now fresh) → active cadence.
		this.scheduleNextPoll(
			accountId,
			tokenProvider,
			generation,
			sched.activeBaseMs,
			this.providerTypes.get(accountId),
			this.customEndpoints.get(accountId),
			null,
		);
	}

	/**
	 * Ask the policy's `prefersActiveCadence` hook again now, rather than at the
	 * next arm, and move an account sleeping on an idle timer onto the active
	 * cadence if it says so. For a change the hook reads that the poll did not
	 * make, such as a newly set usage ceiling. A pending wake sooner than one
	 * active interval is kept, and an idle answer never pushes a wake out.
	 */
	async reconsiderPollCadence(
		accountId: string,
		now: number = Date.now(),
	): Promise<void> {
		const hook = this.pollingPolicies.get(accountId)?.prefersActiveCadence;
		const sched = this.pollSchedule.get(accountId);
		if (!hook || !sched?.isIdle) return;
		if (sched.wakeAt - now <= sched.activeBaseMs * 1.2) return;
		const generation = this.pollGenerations.get(accountId);
		const tokenProvider = this.tokenProviders.get(accountId);
		if (generation === undefined || !tokenProvider) return;
		const hold = await Promise.resolve()
			.then(() => hook(accountId))
			.catch(() => false);
		if (hold !== true) return;
		// Only the timer this decision was about may be replaced.
		if (this.pollGenerations.get(accountId) !== generation) return;
		if (this.pollSchedule.get(accountId) !== sched) return;
		const existing = this.pollTimeouts.get(accountId);
		if (existing) clearTimeout(existing);
		this.pollTimeouts.delete(accountId);
		this.pollSchedule.delete(accountId);
		this.armNextPoll(
			accountId,
			tokenProvider,
			generation,
			sched.activeBaseMs,
			this.providerTypes.get(accountId),
			this.customEndpoints.get(accountId),
			null,
			this.lastActivityAt.get(accountId) ?? null,
			true,
		);
	}

	/**
	 * The healthy cadence (ms, before jitter) the account's poller was last
	 * armed on, or null before its first healthy arm or without a poller. A
	 * failure backoff leaves it at the cadence the backoff interrupted, idle
	 * or active, and a reading taken during the backoff is bound by that one:
	 * the cadence in force when it was acquired.
	 */
	pollCadenceMs(accountId: string): number | null {
		return this.pollCadences.get(accountId) ?? null;
	}

	/**
	 * A poller outside this cache (the Codex one) armed the account's next
	 * healthy read on `cadenceMs`, or holds no schedule for it (null).
	 * `pollRead` is the read this arm follows, the token that read passed to
	 * {@link set} with its own reading.
	 */
	notePollCadence(
		accountId: string,
		cadenceMs: number | null,
		pollRead: symbol | null = null,
	): void {
		if (cadenceMs === null) this.pollCadences.delete(accountId);
		else this.recordPollCadence(accountId, cadenceMs, pollRead);
	}

	/**
	 * The cadence of the poll that replaces the cached reading, never moved by
	 * an arm the reading did not come from. A scheduled read's reading takes
	 * the cadence that read's own healthy re-arm sets; any other reading
	 * (traffic, an on-demand or manual refresh) keeps the one in force when it
	 * was taken. Null without a reading, for a restored one, or before any arm.
	 * E.g. a refresh taken while armed idle (9 min) keeps 9 min when traffic
	 * re-arms to active (90 s); one taken at 90 s keeps 90 s when a later arm
	 * goes idle.
	 */
	observationCadenceMs(accountId: string): number | null {
		return this.cache.get(accountId)?.cadenceMs ?? null;
	}

	/**
	 * The healthy cadence just armed. `pollRead` settles the reading that read
	 * wrote, if it is still the cached one.
	 */
	private recordPollCadence(
		accountId: string,
		cadenceMs: number,
		pollRead: symbol | null = null,
	): void {
		this.pollCadences.set(accountId, cadenceMs);
		const entry = this.cache.get(accountId);
		if (pollRead !== null && entry?.pollRead === pollRead) {
			entry.cadenceMs = cadenceMs;
			delete entry.pollRead;
		}
	}

	/** A reading written now: the cadence in force, and the read it came from. */
	private acquisitionCadence(
		accountId: string,
		pollRead: symbol | null,
	): Pick<UsageCacheEntry, "cadenceMs" | "pollRead"> {
		return {
			cadenceMs: this.pollCadences.get(accountId) ?? null,
			...(pollRead !== null ? { pollRead } : {}),
		};
	}

	/**
	 * An account-wide quota cooldown was just applied. Its header readings stop
	 * counting: they are cleared and the epoch is reissued, so the headers of the
	 * 429 that caused the cooldown (recorded when it is forwarded, under the
	 * epoch captured before sending) are refused. An account sleeping on an idle
	 * timer is re-armed straight onto the active cadence, since polling is the
	 * only channel that observes the account recover; a pending wake sooner than
	 * the shortest active delay is kept. A no-op without a live poller.
	 */
	noteAccountWideCooldown(accountId: string, now: number = Date.now()): void {
		if (!this.headerEpochs.has(accountId)) return;
		this.reissueHeaderEpoch(accountId);
		const sched = this.pollSchedule.get(accountId);
		if (!sched?.isIdle) return;
		if (sched.wakeAt - now <= sched.activeBaseMs * 0.8) return;
		const tokenProvider = this.tokenProviders.get(accountId);
		const generation = this.pollGenerations.get(accountId);
		if (!tokenProvider || generation === undefined) return;
		const existing = this.pollTimeouts.get(accountId);
		if (existing) clearTimeout(existing);
		this.pollTimeouts.delete(accountId);
		this.pollSchedule.delete(accountId);
		this.armNextPoll(
			accountId,
			tokenProvider,
			generation,
			sched.activeBaseMs,
			this.providerTypes.get(accountId),
			this.customEndpoints.get(accountId),
			null,
			now,
		);
	}

	/**
	 * Start polling for an account's usage data
	 */
	startPolling(
		accountId: string,
		accessTokenOrProvider: string | AccessTokenProvider,
		provider?: string,
		intervalMs?: number,
		customEndpoint?: string | null,
		onWindowReset?: (accountId: string) => void,
		onCapacityRestored?: (evidence: CapacityRestoredEvidence) => void,
		onUsagePermissionDenied?: (accountId: string) => void,
		onUsageRecovered?: (accountId: string) => void,
		onTokenRefreshFailure?: (
			accountId: string,
			error: unknown,
		) => boolean | Promise<boolean>,
		policy?: PollingPolicy,
		onDevinMetadata?: DevinUsageMetadataCallback | DevinPollingCallbacks,
	) {
		// Check if provider supports usage tracking
		if (provider && !supportsUsageTracking(provider)) {
			log.info(
				`Skipping usage polling for account ${accountId} - provider ${provider} does not support usage tracking`,
			);
			return;
		}

		// Stop existing polling if any to prevent leaks. DELETE the map entry (not
		// just clearTimeout): a lingering entry would make armAfterResolve's
		// `pollTimeouts.has` guard refuse to arm this fresh generation's timer,
		// leaving a demand-aware poller replaced via startPolling (without a prior
		// stopPolling) permanently unscheduled.
		const existing = this.pollTimeouts.get(accountId);
		if (existing) {
			clearTimeout(existing);
			this.pollTimeouts.delete(accountId);
			log.warn(
				`Clearing existing polling timeout for account ${accountId} before starting new one`,
			);
		}

		// Bump the per-account poll generation: any timer or async cold-start
		// resolver still pending from a prior startPolling is now superseded and
		// must never (re)arm — even if the caller reuses the same tokenProvider
		// reference (which defeats the identity guard). Every (re)arm is gated on
		// this exact generation value.
		const generation = (this.pollGenerations.get(accountId) ?? 0) + 1;
		this.pollGenerations.set(accountId, generation);

		// Reset failure count and denial transition for this generation.
		this.failureCounts.delete(accountId);
		this.usagePermissionDeniedAccounts.delete(accountId);
		if (policy?.onAnthropicUsageObservation)
			this.anthropicUsageObservers.set(
				accountId,
				policy.onAnthropicUsageObservation,
			);
		else this.anthropicUsageObservers.delete(accountId);
		if (policy?.onAnthropicLimitReached)
			this.anthropicLimitReachedCallbacks.set(
				accountId,
				policy.onAnthropicLimitReached,
			);
		else this.anthropicLimitReachedCallbacks.delete(accountId);
		this.anthropicObservationVersions.set(accountId, 0);
		this.anthropicObservationTasks.delete(accountId);
		this.headerWindows.delete(accountId);
		this.headerEpochs.set(accountId, ++this.nextHeaderEpoch);

		// Store the token provider (either a static token or a function)
		const tokenProvider: AccessTokenProvider =
			typeof accessTokenOrProvider === "string"
				? async () => accessTokenOrProvider
				: accessTokenOrProvider;
		this.tokenProviders.set(accountId, tokenProvider);

		// Store provider type, custom endpoint, and window-reset callback for this account
		if (provider) {
			this.providerTypes.set(accountId, provider);
		}
		if (customEndpoint !== undefined) {
			this.customEndpoints.set(accountId, customEndpoint);
		}
		if (onWindowReset) {
			this.windowResetCallbacks.set(accountId, onWindowReset);
		} else {
			this.windowResetCallbacks.delete(accountId);
		}
		if (onCapacityRestored) {
			this.capacityRestoredCallbacks.set(accountId, onCapacityRestored);
		} else {
			this.capacityRestoredCallbacks.delete(accountId);
		}
		if (onUsagePermissionDenied) {
			this.usagePermissionDeniedCallbacks.set(
				accountId,
				onUsagePermissionDenied,
			);
		} else {
			this.usagePermissionDeniedCallbacks.delete(accountId);
		}
		if (onUsageRecovered) {
			this.usageRecoveredCallbacks.set(accountId, onUsageRecovered);
		} else {
			this.usageRecoveredCallbacks.delete(accountId);
		}
		if (onTokenRefreshFailure) {
			this.tokenRefreshFailureHandlers.set(accountId, onTokenRefreshFailure);
		} else {
			this.tokenRefreshFailureHandlers.delete(accountId);
		}
		if (onDevinMetadata)
			this.devinMetadataCallbacks.set(
				accountId,
				typeof onDevinMetadata === "function"
					? { onMetadata: onDevinMetadata }
					: onDevinMetadata,
			);
		else this.devinMetadataCallbacks.delete(accountId);
		// Demand-aware polling policy (Anthropic only). Absent → fixed cadence.
		if (policy) {
			this.pollingPolicies.set(accountId, policy);
		} else {
			this.pollingPolicies.delete(accountId);
		}
		// Fresh start: drop any stale activity/schedule bookkeeping from a prior
		// generation so cadence decisions start from a clean slate.
		this.lastActivityAt.delete(accountId);
		this.resolvedLastActivityAt.delete(accountId);
		this.pollSchedule.delete(accountId);
		this.pollCadences.delete(accountId);

		// Default to 90s if not provided
		const baseIntervalMs = intervalMs ?? 90000;

		// First fetch — immediate by default, deferred by `policy.initialDelayMs`
		// (see its doc: the boot stagger defers only the fetch; registration
		// above already happened, so refreshNow works during the delay).
		const runFirstFetch = async () => {
			const pollRead = Symbol("poll read");
			// A throw is a failed poll and the loop is still armed, as on the
			// scheduled tick: polling is the only channel that observes recovery.
			let success = false;
			let superseded = false;
			let retryAfterMs: number | null = null;
			try {
				const outcome = await this.fetchAndCache(
					accountId,
					tokenProvider,
					generation,
					provider,
					customEndpoint,
					pollRead,
				);
				success = outcome.success;
				// A superseded result says nothing about THIS poller, so it must not
				// seed a failure streak, and neither does a fetch deferred by the
				// rate-limit deadline. A fenced one still starts the loop below.
				superseded = outcome.superseded === true || outcome.deferred === true;
				retryAfterMs = outcome.retryAfterMs;
			} catch (error) {
				log.error(
					`First usage poll threw for account ${accountId}; counting it as a failed poll`,
					error,
				);
			}
			// Generation + identity guards: only start the loop if this generation
			// is still current (a concurrent restart/replacement may have
			// superseded it). scheduleNextPoll re-checks the generation too.
			if (
				this.pollGenerations.get(accountId) !== generation ||
				this.tokenProviders.get(accountId) !== tokenProvider
			) {
				return;
			}
			if (!success && !superseded) this.failureCounts.set(accountId, 1);
			try {
				this.scheduleNextPoll(
					accountId,
					tokenProvider,
					generation,
					baseIntervalMs,
					provider,
					customEndpoint,
					retryAfterMs,
					pollRead,
				);
			} catch (error) {
				log.error(
					`Failed to arm the first usage poll for account ${accountId}`,
					error,
				);
			}
		};

		const initialDelayMs = Math.max(0, policy?.initialDelayMs ?? 0);
		if (initialDelayMs > 0) {
			// The deferred first fetch is a first-class scheduled poll: tracked in
			// pollTimeouts/pollSchedule so stopPolling and a replacement
			// startPolling clear it, and generation+identity-guarded at fire time
			// like every armed tick. isIdle:false keeps noteActivity's idle re-arm
			// off it (traffic must not bypass the boot stagger), and a healthy
			// refreshNow during the delay leaves it in place
			// (rearmAfterOnDemandSuccess only replaces backoff timers).
			const timeoutId = setTimeout(() => {
				this.pollTimeouts.delete(accountId);
				this.pollSchedule.delete(accountId);
				if (this.pollGenerations.get(accountId) !== generation) return;
				if (this.tokenProviders.get(accountId) !== tokenProvider) return;
				void runFirstFetch();
			}, initialDelayMs);
			this.pollTimeouts.set(accountId, timeoutId);
			this.pollSchedule.set(accountId, {
				wakeAt: Date.now() + initialDelayMs,
				isIdle: false,
				activeBaseMs: baseIntervalMs,
			});
		} else {
			void runFirstFetch();
		}

		log.debug(
			`Started usage polling for account ${accountId} (provider: ${provider}) with base interval ${Math.round(baseIntervalMs / 1000)}s${initialDelayMs > 0 ? ` (first fetch in ${Math.round(initialDelayMs / 1000)}s)` : ""}`,
		);
	}

	/** Wait for the latest profile diagnosis so management can return its saved state. */
	async waitForAnthropicUsageObservation(accountId: string): Promise<void> {
		const task = this.anthropicObservationTasks.get(accountId);
		if (task) await task;
	}

	/**
	 * Trigger an immediate usage fetch for an account that already has polling configured.
	 * Returns false when no polling/token provider is configured, when the fetch
	 * fails, and without a request while the usage rate-limit deadline stands or
	 * an Anthropic account is inside its read gap.
	 *
	 * On success the failure streak is cleared and a backed-off poll loop is
	 * re-armed to the healthy cadence — see {@link rearmAfterOnDemandSuccess}.
	 */
	async refreshNow(accountId: string): Promise<boolean> {
		const tokenProvider = this.tokenProviders.get(accountId);
		if (!tokenProvider) {
			return false;
		}
		// On-demand fetches join the CURRENT generation (same lifecycle as the
		// token provider: both are installed by startPolling and dropped by
		// stopPolling), so they dedup with a concurrent scheduled poll and their
		// result is applied under the same guards.
		const generation = this.pollGenerations.get(accountId);
		if (generation === undefined) {
			return false;
		}

		const provider = this.providerTypes.get(accountId);
		const customEndpoint = this.customEndpoints.get(accountId);
		const { success } = await this.fetchAndCache(
			accountId,
			tokenProvider,
			generation,
			provider,
			customEndpoint,
		);
		if (success) this.rearmAfterOnDemandSuccess(accountId, tokenProvider);
		return success;
	}

	/**
	 * Fence off every usage fetch that is already in flight for the account, then
	 * fetch afresh. For an event that invalidates the upstream reading, such as a
	 * claimed reset: a fetch that left before it can land afterwards with the old
	 * (exhausted) reading, and neither {@link delete} nor {@link refreshNow} stops
	 * that, since refreshNow joins the in-flight fetch. A fenced fetch writes
	 * nothing and fires no callback; the poll loop that issued it keeps running.
	 *
	 * Resolves to the fresh fetch's success, false when no poller is registered.
	 */
	async fenceAndRefetch(accountId: string): Promise<boolean> {
		if (!this.tokenProviders.has(accountId)) return false;
		this.fences.set(accountId, (this.fences.get(accountId) ?? 0) + 1);
		this.reissueHeaderEpoch(accountId);
		return this.refreshNow(accountId);
	}

	/**
	 * Record a 429 from the shared `/oauth/usage` bucket that a caller outside
	 * the poll observed. A shorter deadline never replaces a longer one already
	 * recorded.
	 */
	noteRateLimited(accountId: string, untilMs: number): void {
		const existing = this.usageRateLimitedUntil.get(accountId);
		if (existing === undefined || untilMs > existing.until) {
			this.usageRateLimitedUntil.set(accountId, {
				until: untilMs,
				recordedAt: Date.now(),
			});
		}
	}

	/** Persist every Anthropic usage read and reading from now on. */
	setAnthropicUsageReadStore(store: AnthropicUsageReadStore | null): void {
		this.anthropicReadStore = store;
	}

	/**
	 * A slot for one `/api/oauth/usage` request outside the poll, or the time
	 * until the account's next one. Commit it just before sending.
	 */
	tryAcquireAnthropicUsageRead(accountId: string): UsageReadGrant {
		return this.anthropicReadBudget.tryAcquire(accountId);
	}

	/**
	 * A `/api/oauth/usage` request that did not wait for a slot is going out now;
	 * the account's next admitted read waits a full gap after it.
	 */
	noteAnthropicUsageRead(accountId: string): void {
		this.anthropicReadBudget.recordRead(accountId);
	}

	/** Time until the account's next admitted usage read, without taking it. */
	anthropicUsageReadWaitMs(accountId: string): number {
		return this.anthropicReadBudget.waitMs(accountId);
	}

	/**
	 * Take back what the last process knew: its last read starts the account's
	 * gap, and its last reading is cached at its observation time, so it ages
	 * out of routing exactly as it would have without the restart. A reading is
	 * never written over one this process already holds, and one stamped in the
	 * future is dropped: it would pass for evidence newer than anything since.
	 */
	restoreAnthropicUsageRead(
		accountId: string,
		restored: {
			lastReadAt: number | null;
			reading: UsageData | null;
			readingObservedAt: number | null;
		},
	): void {
		const observedAt =
			restored.readingObservedAt !== null &&
			restored.readingObservedAt <= Date.now()
				? restored.readingObservedAt
				: null;
		// The two are persisted separately, so a reading can outlive the write
		// of the read that fetched it.
		const lastRead = Math.max(
			restored.lastReadAt ?? Number.NEGATIVE_INFINITY,
			observedAt ?? Number.NEGATIVE_INFINITY,
		);
		if (Number.isFinite(lastRead))
			this.anthropicReadBudget.seed(accountId, lastRead);
		if (restored.reading === null || observedAt === null) return;
		if (this.cache.has(accountId)) return;
		// The previous process's cadence is unknown and no arm here vouches for
		// it, so the reading gets the strictest bound.
		this.cache.set(accountId, {
			data: restored.reading,
			timestamp: observedAt,
			observedAtMs: observedAt,
			restored: true,
			cadenceMs: null,
		});
	}

	/** Cache and persist an Anthropic reading fetched outside the poll. */
	setAnthropicReading(accountId: string, data: UsageData): void {
		this.set(accountId, data);
		this.anthropicReadStore?.recordReading(
			accountId,
			data,
			this.peekWrittenAt(accountId) ?? Date.now(),
		);
	}

	/**
	 * An on-demand fetch just proved the account healthy. Two consequences:
	 *
	 *  1. The consecutive-failure streak is disproven → cleared unconditionally.
	 *  2. If the loop was sitting in exponential backoff, its pending wake can be
	 *     far beyond {@link USAGE_CACHE_TTL_MS} (the ceiling is 30 minutes), so
	 *     the reading we just wrote would expire long before the next poll
	 *     replaced it. Re-arm the timer onto the healthy cadence instead.
	 *
	 * Deliberately a NO-OP when the account was already healthy: `refreshNow` is
	 * called from the dashboard's refresh button and account priming, and pushing
	 * the pending wake out on every call would let a polling dashboard postpone
	 * scheduled polling indefinitely.
	 *
	 * Guards mirror `noteActivity()`: the token-provider identity check refuses to
	 * resurrect a stopped or replaced poller (stopPolling removes it), and the
	 * generation must still be live. A missing schedule entry means a poll tick is
	 * currently executing — it will reschedule itself off the (now cleared) failure
	 * count, so there is nothing to do.
	 */
	private rearmAfterOnDemandSuccess(
		accountId: string,
		tokenProvider: AccessTokenProvider,
	): void {
		if (this.tokenProviders.get(accountId) !== tokenProvider) return;
		const hadFailures = (this.failureCounts.get(accountId) ?? 0) > 0;
		this.failureCounts.delete(accountId);
		if (!hadFailures) return;

		const generation = this.pollGenerations.get(accountId);
		if (generation === undefined) return;
		const sched = this.pollSchedule.get(accountId);
		if (!sched) return; // a tick is in flight; it reschedules itself

		const existing = this.pollTimeouts.get(accountId);
		if (existing) clearTimeout(existing);
		this.pollTimeouts.delete(accountId);
		this.pollSchedule.delete(accountId);
		log.debug(
			`On-demand usage refresh succeeded for account ${accountId} — clearing backoff and re-arming the poll schedule`,
		);
		// failureCounts is now empty → scheduleNextPoll takes the healthy cadence.
		this.scheduleNextPoll(
			accountId,
			tokenProvider,
			generation,
			sched.activeBaseMs,
			this.providerTypes.get(accountId),
			this.customEndpoints.get(accountId),
			null,
		);
	}

	/**
	 * Stop polling for an account
	 */
	stopPolling(accountId: string) {
		const timeout = this.pollTimeouts.get(accountId);
		if (timeout) {
			clearTimeout(timeout);
			this.pollTimeouts.delete(accountId);
		}
		this.headerWindows.delete(accountId);
		this.headerEpochs.delete(accountId);
		if (this.tokenProviders.has(accountId)) {
			this.tokenProviders.delete(accountId);
			this.failureCounts.delete(accountId);
			this.windowResetCallbacks.delete(accountId);
			this.devinMetadataCallbacks.delete(accountId);
			this.capacityRestoredCallbacks.delete(accountId);
			this.usagePermissionDeniedCallbacks.delete(accountId);
			this.usageRecoveredCallbacks.delete(accountId);
			this.anthropicUsageObservers.delete(accountId);
			this.anthropicObservationTasks.delete(accountId);
			this.anthropicObservationVersions.delete(accountId);
			this.anthropicLimitReachedCallbacks.delete(accountId);
			this.tokenRefreshFailureHandlers.delete(accountId);
			this.usagePermissionDeniedAccounts.delete(accountId);
			this.hasSucceededOnce.delete(accountId);
			// Clean up cache entry when polling stops to prevent memory leaks
			this.cache.delete(accountId);
			this.usageRateLimitedUntil.delete(accountId);
			// Clear any in-flight fetch so it doesn't linger after polling stops.
			this.inFlightFetches.delete(accountId);
			this.fences.delete(accountId);
			// Demand-aware polling bookkeeping.
			this.pollingPolicies.delete(accountId);
			this.lastActivityAt.delete(accountId);
			this.resolvedLastActivityAt.delete(accountId);
			this.pollSchedule.delete(accountId);
			this.pollCadences.delete(accountId);
			// Drop the generation so any pending async resolver from this poller
			// bails on the generation guard (and doesn't leak an entry).
			this.pollGenerations.delete(accountId);
			log.info(
				`Stopped usage polling and cleared cache for account ${accountId}`,
			);
		}
	}

	/**
	 * Fetch and cache usage data.
	 * Returns { success, retryAfterMs } where retryAfterMs is set when the
	 * server returns a retry-after header on a 429 response.
	 */
	private async fetchAndCache(
		accountId: string,
		tokenProvider: AccessTokenProvider,
		generation: number,
		provider?: string,
		customEndpoint?: string | null,
		pollRead: symbol | null = null,
	): Promise<UsageFetchOutcome> {
		// The usage endpoint's rate limit is shared with every other reader of it,
		// so while its deadline stands no fetch is sent; the poll re-arms for it.
		const limitedUntil = this.getRateLimitedUntil(accountId);
		if (limitedUntil !== null) {
			return {
				success: false,
				retryAfterMs: Math.max(0, limitedUntil - Date.now()),
				deferred: true,
			};
		}
		// Deduplicate concurrent fetches for the same account — return the existing
		// in-flight promise rather than starting a second HTTP request — but ONLY
		// within the same poll generation. A newer generation must issue (and apply)
		// its own fetch; reusing a superseded generation's promise would give it a
		// result its own guards reject, i.e. no fetch at all.
		const fence = this.fences.get(accountId) ?? 0;
		const inflight = this.inFlightFetches.get(accountId);
		if (
			inflight &&
			inflight.generation === generation &&
			inflight.fence === fence
		) {
			log.debug(
				`Reusing in-flight fetch for account ${accountId} — skipping duplicate request`,
			);
			// A scheduled read that joins an on-demand fetch re-arms after it, so a
			// reading the fetch has yet to write is that read's.
			if (pollRead !== null && inflight.origin.pollRead === null)
				inflight.origin.pollRead = pollRead;
			return inflight.promise;
		}

		const origin: FetchOrigin = { pollRead };
		const promise = this._doFetchAndCache(
			accountId,
			tokenProvider,
			generation,
			fence,
			origin,
			provider,
			customEndpoint,
		);
		this.inFlightFetches.set(accountId, {
			generation,
			fence,
			promise,
			origin,
		});
		// Identity-guarded: a restart (stopPolling + startPolling) during this
		// fetch may have installed a newer in-flight entry for the same account;
		// only clear our own so we don't wipe the current generation's dedup.
		//
		// then(cleanup, cleanup) rather than finally(cleanup): finally returns a
		// NEW promise that rejects whenever this one does, and nothing awaits that
		// copy, so a rejection the caller already handles still escapes as an
		// unhandledRejection.
		const clearInFlight = () => {
			if (this.inFlightFetches.get(accountId)?.promise === promise) {
				this.inFlightFetches.delete(accountId);
			}
		};
		void promise.then(clearInFlight, clearInFlight);
		return promise;
	}

	/**
	 * True while `generation` is still this account's live poll generation AND the
	 * token provider is still the one that issued the fetch. Re-checked at every
	 * await boundary inside a fetch: a superseded in-flight fetch must neither
	 * write the cache nor invoke any callback (its reading belongs to a poller that
	 * no longer exists — e.g. a reauth swapped the credentials underneath it).
	 */
	private isLiveFetchGeneration(
		accountId: string,
		generation: number,
		tokenProvider: AccessTokenProvider,
	): boolean {
		return (
			this.pollGenerations.get(accountId) === generation &&
			this.tokenProviders.get(accountId) === tokenProvider
		);
	}

	private async _doFetchAndCache(
		accountId: string,
		tokenProvider: AccessTokenProvider,
		generation: number,
		fence: number,
		origin: FetchOrigin,
		provider?: string,
		customEndpoint?: string | null,
	): Promise<UsageFetchOutcome> {
		const isCurrent = () =>
			this.isLiveFetchGeneration(accountId, generation, tokenProvider) &&
			(this.fences.get(accountId) ?? 0) === fence;
		/** A superseded fetch reports failure without touching any shared state. */
		const superseded = {
			success: false,
			retryAfterMs: null,
			superseded: true,
		} as const;
		try {
			// Get a fresh access token or API key on each fetch
			let token: string;
			try {
				token = await tokenProvider();
			} catch (tokenError) {
				// Generation guard BEFORE the failure handler: a rejection belonging to
				// a superseded generation must not invoke the current poller's
				// onTokenRefreshFailure (which can halt polling for the live account).
				if (!isCurrent()) {
					return superseded;
				}
				// Handle token provider errors that might result in empty objects
				const tokenErrorMessage =
					tokenError instanceof Error
						? tokenError.message
						: typeof tokenError === "object" && tokenError !== null
							? JSON.stringify(tokenError)
							: String(tokenError);

				// Give the owner a chance to halt polling on an unrecoverable
				// failure (dead refresh token on a paused account → manual reauth
				// required). stopPolling() removes the token provider so neither the
				// immediate-fetch nor scheduleNextPoll will reschedule this account.
				const halt = this.tokenRefreshFailureHandlers.get(accountId);
				if (halt) {
					let shouldStop = false;
					try {
						shouldStop = await halt(accountId, tokenError);
					} catch (handlerError) {
						log.warn(
							`onTokenRefreshFailure handler threw for account ${accountId}: ${
								handlerError instanceof Error
									? handlerError.message
									: String(handlerError)
							}`,
						);
					}
					// The handler AWAITS (it reads the account from the DB), so the
					// generation must be re-checked after it settles — resolved OR
					// thrown. A reauth can start a new poller during that lookup, and
					// acting on the stale verdict here would call stopPolling() on the
					// LIVE generation, tearing down its token provider, callbacks and
					// cache and leaving the account unpolled until an explicit restart.
					if (!isCurrent()) {
						return superseded;
					}
					if (shouldStop) {
						log.info(
							`Halting usage polling for account ${accountId}: refresh token unrecoverable and account paused — reauth to resume`,
						);
						this.stopPolling(accountId);
						return { success: false, retryAfterMs: null };
					}
				}

				log.warn(
					`Token provider failed for account ${accountId}: ${tokenErrorMessage || "Unknown error"}`,
				);
				return { success: false, retryAfterMs: null };
			}

			// Generation guard after the (awaited) token resolution.
			if (!isCurrent()) {
				return superseded;
			}

			// Validate token before proceeding
			if (!token || (typeof token === "string" && token.trim() === "")) {
				log.warn(
					`No valid token available for account ${accountId}, skipping usage fetch`,
				);
				return { success: false, retryAfterMs: null };
			}

			// Fetch data based on provider type
			let data: AnyUsageData | null = null;

			if (provider === "devin") {
				try {
					data = (
						await devinClient.getAccount(token, customEndpoint ?? undefined)
					).usage;
				} catch (error) {
					if (!isCurrent()) return superseded;
					if (error instanceof DevinSessionAuthenticationError) {
						try {
							await this.devinMetadataCallbacks
								.get(accountId)
								?.onAuthenticationFailure?.(token, () => isCurrent());
						} catch {
							log.warn(
								`Devin authentication callback failed for account ${accountId}`,
							);
						}
						if (!isCurrent()) return superseded;
					}
					throw error;
				}
				if (!isCurrent()) return superseded;
				const onMetadata =
					this.devinMetadataCallbacks.get(accountId)?.onMetadata;
				if (onMetadata) {
					try {
						await onMetadata(data, token, () => isCurrent());
					} catch {
						// Identity persistence is best-effort; a successful quota read remains usable.
						log.warn(`Devin metadata callback failed for account ${accountId}`);
					}
					if (!isCurrent()) return superseded;
				}
				const callback = this.windowResetCallbacks.get(accountId);
				if (callback)
					this.notifyWindowReset(accountId, data, "devin", callback);
				this.writeFetchedEntry(accountId, data, origin.pollRead);
				return { success: true, retryAfterMs: null };
			} else if (provider === "zai") {
				// Fetch Zai usage data. `fetchStartedAt` is the causal boundary the
				// capacity-restored listener compares a cooldown's write instant
				// against, so it is captured BEFORE the request goes out.
				const fetchStartedAt = Date.now();
				const outcome = await fetchZaiUsage(token);
				if (!isCurrent()) return superseded;
				if (outcome.status === "unrecognized") {
					// The endpoint answered; we could not read its quota rows. Nothing to
					// cache, but nothing failed — a failure here would back the poller
					// off toward MAX_BACKOFF_MS and space out the very warning that
					// names the unreadable type.
					return { success: true, retryAfterMs: null };
				}
				data = outcome.status === "ok" ? outcome.data : null;
				if (data) {
					// Import Zai helper functions
					const {
						getRepresentativeZaiUtilization,
						getRepresentativeZaiWindow,
					} = await import("./zai-usage-fetcher");
					// The dynamic import is another await boundary — re-check before any
					// cache write or callback.
					if (!isCurrent()) return superseded;

					const callback = this.windowResetCallbacks.get(accountId);
					if (callback)
						this.notifyWindowReset(accountId, data, "zai", callback);
					this.writeFetchedEntry(accountId, data, origin.pollRead);
					const utilization = getRepresentativeZaiUtilization(
						data as ZaiUsageData,
					);
					// Report capacity-restored evidence on EVERY successful poll that
					// sees account-wide headroom, exactly as the Anthropic arm does:
					// polling is the ONLY channel that observes a locked account
					// recovering, so without this a Zai cooldown is never released
					// early. The poller REPORTS; the listener decides.
					if (shouldReportCapacityRestored(utilization)) {
						const capacityCallback =
							this.capacityRestoredCallbacks.get(accountId);
						if (capacityCallback)
							capacityCallback({
								accountId,
								utilization,
								// Zai has no overage axis.
								extraUsageUtilization: null,
								fetchStartedAt,
								observedWindows: collectZaiObservedWindows(
									data as ZaiUsageData,
								),
							});
					}
					const window = getRepresentativeZaiWindow(data as ZaiUsageData);
					log.debug(
						`Successfully fetched Zai usage data for account ${accountId}: ${utilization}% (${window} window)`,
					);
					return { success: true, retryAfterMs: null };
				}
			} else if (provider === "kilo") {
				// Fetch Kilo usage data
				data = await fetchKiloUsageData(token);
				if (!isCurrent()) return superseded;
				if (data) {
					this.writeFetchedEntry(accountId, data, origin.pollRead);
					const utilization = getRepresentativeKiloUtilization(
						data as KiloUsageData,
					);
					const window = getRepresentativeKiloWindow(data as KiloUsageData);
					log.debug(
						`Successfully fetched Kilo usage data for account ${accountId}: $${(data as KiloUsageData).remainingUsd.toFixed(2)} remaining (${utilization?.toFixed(1)}% used, ${window})`,
					);
					return { success: true, retryAfterMs: null };
				}
			} else if (provider === "minimax") {
				// MiniMax Token Plan remains — a metadata-only GET that costs zero
				// quota. Request forwarding still goes through the generic
				// anthropic-compatible path; this is polling only.
				data = await fetchMinimaxUsageData(token);
				if (!isCurrent()) return superseded;
				if (data) {
					// BEFORE the cache write: the roll is detected by comparing the new
					// reset against the CACHED baseline, so replacing the baseline first
					// would make every rollover invisible (mirrors the zai/anthropic
					// dispatchers).
					const callback = this.windowResetCallbacks.get(accountId);
					if (callback)
						this.notifyWindowReset(accountId, data, "minimax", callback);
					this.writeFetchedEntry(accountId, data, origin.pollRead);
					const utilization = getRepresentativeMinimaxUtilization(
						data as MinimaxUsageData,
					);
					const window = getRepresentativeMinimaxWindow(
						data as MinimaxUsageData,
					);
					log.debug(
						`Successfully fetched Minimax usage data for account ${accountId}: ${utilization?.toFixed(1)}% used (${window} window)`,
					);
					return { success: true, retryAfterMs: null };
				}
			} else if (provider === "alibaba-coding-plan") {
				// Fetch Alibaba Coding Plan usage data
				data = await fetchAlibabaCodingPlanUsageData(token);
				if (!isCurrent()) return superseded;
				if (data) {
					this.writeFetchedEntry(accountId, data, origin.pollRead);
					const utilization = getRepresentativeAlibabaCodingPlanUtilization(
						data as AlibabaCodingPlanUsageData,
					);
					const window = getRepresentativeAlibabaCodingPlanWindow(
						data as AlibabaCodingPlanUsageData,
					);
					log.debug(
						`Successfully fetched Alibaba Coding Plan usage data for account ${accountId}: ${utilization?.toFixed(1)}% used (${window} window)`,
					);
					return { success: true, retryAfterMs: null };
				}
			} else if (provider === "grok-subscription") {
				// One weekly pool, read from the billing endpoint. `fetchStartedAt` is
				// the causal boundary evidence drawn from this reading has to be
				// ordered against: a cooldown written while this request was in flight
				// is temporally ambiguous against whatever the response reports, so the
				// instant the request LEFT is the one that matters, not the instant it
				// landed.
				const fetchStartedAt = Date.now();
				const outcome = await fetchGrokSubscriptionUsage(token, { accountId });
				if (!isCurrent()) return superseded;
				if (outcome.status === "unrecognized") {
					// The endpoint answered in a shape this parser does not know.
					// Nothing to cache, but nothing failed — a failure here would back
					// the poller off toward MAX_BACKOFF_MS and space out the very
					// warning that names the unreadable shape. The previous reading
					// stands.
					return { success: true, retryAfterMs: null };
				}
				data = outcome.status === "ok" ? outcome.data : null;
				if (data) {
					// Before the cache write, as on every other branch: the comparison
					// needs the PREVIOUS reading as its baseline. The weekly pool is
					// the only window, so its refill is the only roll there is.
					const callback = this.windowResetCallbacks.get(accountId);
					if (callback)
						this.notifyWindowReset(
							accountId,
							data,
							"grok-subscription",
							callback,
						);
					this.writeFetchedEntry(accountId, data, origin.pollRead);
					const reading = data as GrokSubscriptionUsageData;
					const weekly = reading.weeklyUtilization;
					// Report capacity-restored evidence on EVERY successful poll that
					// sees headroom in the weekly pool, exactly as the Anthropic and Zai
					// arms do: polling is the ONLY channel that observes a locked
					// account recovering. The poller REPORTS; the listener decides.
					//
					// The gate takes the reading as it is: an UNKNOWN percentage is not
					// evidence of headroom and never reaches it, so no report is made at
					// 0% utilization or 100 headroom for an account nobody measured.
					if (shouldReportCapacityRestored(weekly)) {
						const capacityCallback =
							this.capacityRestoredCallbacks.get(accountId);
						if (capacityCallback)
							capacityCallback({
								accountId,
								utilization: weekly,
								// No overage axis: on-demand spend is cents against a cap,
								// not a utilization window.
								extraUsageUtilization: null,
								fetchStartedAt,
								// The one window there is. The parser only returns data for
								// a period that has NOT ended, so this reset is in the
								// future by construction.
								observedWindows: [
									{ resetMs: reading.weeklyResetAt, utilization: weekly },
								],
							});
					}
					log.debug(
						`Successfully fetched Grok subscription usage for account ${accountId}: ${
							weekly === null
								? "weekly utilization unknown"
								: `${weekly}% weekly`
						} in ${Date.now() - fetchStartedAt}ms`,
					);
					return { success: true, retryAfterMs: null };
				}
			} else {
				// Default to Anthropic usage data. `fetchStartedAt` is the causal
				// boundary reported with capacity-restored evidence: FETCH START, not
				// response completion — a cooldown written while this request was in
				// flight is temporally ambiguous and must wait for the next poll.
				// Checked again here: a deadline can be recorded while the token
				// provider is awaited.
				const limitedUntil = this.getRateLimitedUntil(accountId);
				if (limitedUntil !== null) {
					return {
						success: false,
						retryAfterMs: Math.max(0, limitedUntil - Date.now()),
						deferred: true,
					};
				}
				const grant = this.tryAcquireAnthropicUsageRead(accountId);
				if (!("slot" in grant)) {
					log.debug(
						`Usage read for account ${accountId} deferred ${Math.round(grant.waitMs / 1000)}s by the per-account read gap`,
					);
					return {
						success: false,
						retryAfterMs: grant.waitMs,
						deferred: true,
					};
				}
				grant.slot.commit();
				const fetchStartedAt = Date.now();
				const result = await fetchUsageData(token);
				if (!isCurrent()) return superseded;
				const observer = this.anthropicUsageObservers.get(accountId);
				if (observer) {
					const version =
						(this.anthropicObservationVersions.get(accountId) ?? 0) + 1;
					this.anthropicObservationVersions.set(accountId, version);
					const observation = {
						accountId,
						accessToken: token,
						outcome: result.data
							? "success"
							: result.failureKind === "usage_permission_denied"
								? "permission_denied"
								: "unavailable",
						firstPermissionDenial:
							result.failureKind === "usage_permission_denied" &&
							!this.usagePermissionDeniedAccounts.has(accountId),
						isCurrent: () =>
							isCurrent() &&
							this.anthropicObservationVersions.get(accountId) === version,
					} satisfies AnthropicUsageObservation;
					const task = Promise.resolve()
						.then(() => observer(observation))
						.catch((error) => {
							log.warn(
								`Usage observation callback failed for account ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
							);
						});
					this.anthropicObservationTasks.set(accountId, task);
				}
				if (result.data) {
					// Usage-access recovery: fire usageRecovered on the
					// failure→success transition, and also on the FIRST success of this
					// process so a 'usage_permission_denied' pause persisted before a
					// restart is lifted once usage access returns. The callback is
					// expected to check the account's pause_reason and no-op otherwise.
					const wasDenied =
						this.usagePermissionDeniedAccounts.delete(accountId);
					const firstSuccess = !this.hasSucceededOnce.has(accountId);
					this.hasSucceededOnce.add(accountId);
					if (wasDenied || firstSuccess) {
						const recoveredCallback =
							this.usageRecoveredCallbacks.get(accountId);
						if (recoveredCallback) recoveredCallback(accountId);
					}
					// The usage endpoint answered, so its own 429 throttle (a per-IP limit
					// on /oauth/usage, unrelated to the account's quota) is over — unless
					// the deadline was recorded after this request left. Four live
					// consumers read this map; it is NOT the capacity-restored gate.
					const deadline = this.usageRateLimitedUntil.get(accountId);
					if (deadline && fetchStartedAt > deadline.recordedAt) {
						this.usageRateLimitedUntil.delete(accountId);
					}
					const callback = this.windowResetCallbacks.get(accountId);
					if (callback)
						this.notifyWindowReset(
							accountId,
							result.data,
							"anthropic",
							callback,
						);
					const limitReached =
						this.anthropicLimitReachedCallbacks.get(accountId);
					const previous = this.cache.get(accountId);
					if (
						limitReached &&
						(provider ?? "anthropic") === "anthropic" &&
						previous &&
						anthropicReachedNewLimit(
							previous.data as AnthropicUsageData,
							result.data as AnthropicUsageData,
						)
					) {
						limitReached(accountId);
					}
					const observedAt = this.writeFetchedEntry(
						accountId,
						result.data,
						origin.pollRead,
					);
					this.anthropicReadStore?.recordReading(
						accountId,
						result.data as UsageData,
						observedAt,
					);
					const utilization = getRepresentativeUtilization(
						result.data as UsageData,
					);
					// Report capacity-restored evidence on EVERY successful poll that
					// sees account-wide headroom (level-triggered — no crossing to miss,
					// nothing to lose across a restart, and a refused clear simply retries
					// on the next poll). The representative is MAX(session, weeklyAll) plus
					// the OAuth-apps weekly, so "< 100" means NO account-wide window is
					// spent — strictly stronger than "the binding window recovered".
					//
					// The poller does not decide whether the cooldown may be cleared: it
					// does not know the cooldown's reason or age. It reports; the listener
					// (apps/server/src/capacity-restored.ts) decides.
					if (shouldReportCapacityRestored(utilization)) {
						const capacityCallback =
							this.capacityRestoredCallbacks.get(accountId);
						if (capacityCallback)
							capacityCallback({
								accountId,
								utilization,
								extraUsageUtilization:
									(result.data as UsageData).extra_usage?.utilization ?? null,
								fetchStartedAt,
								observedWindows: collectObservedWindows(
									result.data as AnthropicUsageData,
								),
							});
					}
					const window = getRepresentativeWindow(result.data as UsageData);
					log.debug(
						`Successfully fetched usage data for account ${accountId}: ${utilization}% (${window} window)`,
					);
					return { success: true, retryAfterMs: null };
				}
				// Only a successful fetch clears the deadline; a failure can only
				// extend it.
				if (result.rateLimited) {
					this.noteRateLimited(
						accountId,
						Date.now() + (result.retryAfterMs ?? USAGE_RATE_LIMITED_DEFAULT_MS),
					);
				}
				// Usage-access denial detection: fire the callback once per
				// transition into the denied state (not on every failing poll).
				if (
					result.failureKind === "usage_permission_denied" &&
					!this.usagePermissionDeniedAccounts.has(accountId)
				) {
					this.usagePermissionDeniedAccounts.add(accountId);
					log.warn(
						`Usage endpoint reports permission denied for account ${accountId}`,
					);
					const deniedCallback =
						this.usagePermissionDeniedCallbacks.get(accountId);
					if (deniedCallback) deniedCallback(accountId);
				}
				return { success: false, retryAfterMs: result.retryAfterMs };
			}

			return { success: false, retryAfterMs: null };
		} catch (error) {
			// Ensure we have a proper error object for logging
			const errorMessage =
				error instanceof Error
					? error.message
					: typeof error === "object" && error !== null
						? JSON.stringify(error)
						: String(error);

			log.error(
				`Error fetching usage data for account ${accountId}:`,
				errorMessage || "Unknown error",
			);
			return { success: false, retryAfterMs: null };
		}
	}

	/**
	 * Clean up stale cache entries older than maxAgeMs
	 */
	cleanupStaleEntries(maxAgeMs: number = USAGE_CACHE_TTL_MS): void {
		const now = Date.now();
		let cleanedCount = 0;

		for (const [accountId, cached] of this.cache.entries()) {
			if (now - cached.timestamp > maxAgeMs) {
				this.cache.delete(accountId);
				cleanedCount++;
			}
		}

		if (cleanedCount > 0) {
			log.debug(`Cleaned up ${cleanedCount} stale usage cache entries`);
		}
	}

	/**
	 * Get cached usage data for an account
	 */
	get(accountId: string): AnyUsageData | null {
		const cached = this.cache.get(accountId);
		if (!cached) return null;

		// Clean up stale entries while accessing
		const age = Date.now() - cached.timestamp;
		if (age > USAGE_CACHE_TTL_MS) {
			// 10 minutes max age
			this.cache.delete(accountId);
			log.debug(
				`Removed stale cache entry for account ${accountId} (age: ${Math.round(age / 1000)}s)`,
			);
			return null;
		}

		return cached.data;
	}

	/**
	 * Non-evicting read of cached usage data. Returns the cached data, or null if
	 * the entry is missing OR stale (age > USAGE_CACHE_TTL_MS). Unlike get(), this
	 * NEVER deletes the entry — a stale entry stays in the map so that later
	 * eviction (via get()/getAge()/cleanupStaleEntries) and window-reset
	 * comparisons (notifyWindowReset reads the raw map) behave as if no read
	 * happened. Use for pure observers/inspection that must not mutate cache state.
	 */
	peek(accountId: string): AnyUsageData | null {
		const cached = this.cache.get(accountId);
		if (!cached) return null;

		const age = Date.now() - cached.timestamp;
		if (age > USAGE_CACHE_TTL_MS) return null; // stale — but do NOT evict

		return cached.data;
	}

	/**
	 * Non-evicting DATA + AGE read for the DASHBOARD's freshness display.
	 *
	 * Returns the cached data together with its TRUE age even when the entry is
	 * past {@link USAGE_CACHE_TTL_MS} — a reading that is a few minutes past the
	 * ROUTING freshness bar is not "unavailable", it is live data with an age, and
	 * the UI renders it as such ("as of HH:MM") rather than falling back to the
	 * persisted snapshot and its amber "Live usage unavailable" banner. Returns
	 * null only when there is NO entry, or the entry is older than
	 * {@link UI_STALE_HORIZON_MS} (at which point showing it would be misleading
	 * and the snapshot fallback is the honest answer).
	 *
	 * NEVER evicts — like peek()/peekAge(), a stale entry is left in the map so
	 * eviction and window-reset comparisons behave as if no read happened. Do NOT
	 * use for routing/throttling/capacity decisions; those go through
	 * getFreshPollCapacity/getFreshRoutingUsage, which enforce freshness bounds.
	 *
	 * Returns THREE fields on purpose, and the first two are NOT interchangeable:
	 *  - `sampledAtMs` is the entry's ABSOLUTE WRITE time, i.e. the anchor of the
	 *    `ageMs` this read is built around. Callers must never reconstruct it as
	 *    `theirNow - ageMs`: a request handler's `now` is captured before its DB
	 *    round-trips, so that subtraction reports the reading as older than it is
	 *    by the handler's own elapsed time.
	 *  - `observedAtMs` is when the reading was OBSERVED at the provider, or null
	 *    when the writer could not honestly say (a reconstruction — see
	 *    {@link UsageCache.setUntimed}). This is the field to serialize as an "as
	 *    of" stamp and the only one a projection may anchor to. It equals
	 *    `sampledAtMs` for every live fetch, which is exactly why substituting one
	 *    for the other looks correct until a recovered reading is re-read.
	 *  - `ageMs` is the age against the clock AT READ TIME, for freshness gating
	 *    (e.g. "is this still within the routing TTL?") without a second clock
	 *    read that could disagree with the one that admitted the entry.
	 */
	peekWithAge(accountId: string): {
		data: AnyUsageData;
		ageMs: number;
		sampledAtMs: number;
		observedAtMs: number | null;
	} | null {
		const cached = this.cache.get(accountId);
		if (!cached) return null;

		const ageMs = Date.now() - cached.timestamp;
		if (ageMs > UI_STALE_HORIZON_MS) return null; // too old to show — do NOT evict

		return {
			data: cached.data,
			ageMs,
			sampledAtMs: cached.timestamp,
			observedAtMs: cached.observedAtMs,
		};
	}

	/**
	 * Cache a reading that was JUST OBSERVED — a live usage fetch, or usage
	 * headers parsed off a response that has only now come back. Both the write
	 * time and the observation time are `now`.
	 *
	 * A writer holding a reading it did not just observe must NOT use this: it
	 * would stamp reconstructed data with the insertion instant and hand every
	 * later reader a confident, wrong observation time. Use
	 * {@link UsageCache.setUntimed}.
	 *
	 * `pollRead` names the scheduled read of a poller outside this cache that
	 * took the reading (see {@link notePollCadence}); null for traffic and any
	 * other writer.
	 */
	set(
		accountId: string,
		data: AnyUsageData,
		pollRead: symbol | null = null,
	): void {
		this.writeFetchedEntry(accountId, data, pollRead);

		// Periodic cleanup of stale entries to prevent memory bloat
		// Run cleanup every 100 sets to balance performance and memory
		if (this.cache.size % 100 === 0) {
			this.cleanupStaleEntries();
		}
	}

	/**
	 * Cache a RECONSTRUCTED reading — one recovered from a stored artefact rather
	 * than observed now, with no trustworthy observation time.
	 *
	 * Today's single caller is the Codex stored-payload recovery: it rebuilds
	 * usage from whatever request payload happened to be retained, so the headers
	 * can predate this write by hours. The entry's FRESHNESS is deliberately the
	 * write time (the routing/TTL contract is about how long the proxy may keep
	 * acting on a re-seeded reading, and that is unchanged); its OBSERVATION time
	 * is null, and stays null for every subsequent read, so display stamps and
	 * observation-anchored projections keep degrading exactly as they did on the
	 * request that performed the recovery.
	 */
	setUntimed(accountId: string, data: AnyUsageData): void {
		this.cache.set(accountId, {
			data,
			timestamp: Date.now(),
			observedAtMs: null,
			...this.acquisitionCadence(accountId, null),
		});

		if (this.cache.size % 100 === 0) {
			this.cleanupStaleEntries();
		}
	}

	/**
	 * Test-only: seed the cache with an explicit age so freshness-bounded readers
	 * (`getFreshPollCapacity`, `getFreshRoutingUsage`) can be exercised at a
	 * chosen point.
	 *
	 * The 429 ladder in proxy-operations reads the same cache through two
	 * DIFFERENT bounds — 180s for the account-wide/family rungs, 120s for the
	 * burst classifier — so the band between them is a real, reachable state with
	 * its own behaviour, and `set()` (always age 0) cannot construct it. Mirrors
	 * `resetRateLimitProbeGatesForTests`; never called from production paths.
	 */
	setWithAgeForTests(
		accountId: string,
		data: AnyUsageData,
		ageMs: number,
		/** The cadence it is bound by; omitted, as {@link set} would bind it. */
		cadenceMs?: number | null,
		/** As {@link set} takes it, when `cadenceMs` is omitted. */
		pollRead: symbol | null = null,
	): void {
		// A live fetch that happened `ageMs` ago: both instants move back together,
		// because that is what the entry this constructs stands in for.
		const writtenAt = Date.now() - ageMs;
		this.cache.set(accountId, {
			data,
			timestamp: writtenAt,
			observedAtMs: writtenAt,
			...(cadenceMs === undefined
				? this.acquisitionCadence(accountId, pollRead)
				: { cadenceMs }),
		});
	}

	/**
	 * Check if the usage window has reset by comparing the new data's reset time
	 * against the previously cached data, and fire the callback if it has advanced.
	 * Should be called after successfully fetching new data, before updating the cache.
	 * No-ops on the first poll (no previous data) to avoid spurious resets.
	 *
	 * A genuine window roll is detected only when the previously-tracked reset
	 * time has actually ARRIVED (`prevResetAt <= now`) and a new, later reset is
	 * reported. The provider returns a `resets_at` that drifts forward by a few
	 * hundred ms on every poll while the SAME window is still in the future
	 * (e.g. 10:40:00.641Z → 10:40:00.856Z); without the `prevResetAt <= now`
	 * guard that sub-second drift was mis-detected as a reset on every poll,
	 * firing the callback (which bumps `session_start` / resets session tracking)
	 * ~once per poll and churning state continuously.
	 */
	notifyWindowReset(
		accountId: string,
		newData: AnyUsageData,
		provider: string,
		callback: (accountId: string) => void,
		now: number = Date.now(),
	): void {
		const previous = this.cache.get(accountId);
		if (!previous) return; // first poll — no baseline to compare against

		// Compare like windows. Comparing whichever window currently wins by
		// utilization can mistake a winner change for a reset of one window.
		const pairs =
			provider === "devin"
				? (["daily", "weekly"] as const).map((key) => ({
						prevResetAt:
							(previous.data as DevinUsageData)[key]?.resetAt ?? null,
						newResetAt: (newData as DevinUsageData)[key]?.resetAt ?? null,
					}))
				: provider === "zai"
					? (["tokens_limit", "tokens_limit_weekly"] as const).map((key) => ({
							prevResetAt:
								(previous.data as ZaiUsageData)[key]?.resetAt ?? null,
							newResetAt: (newData as ZaiUsageData)[key]?.resetAt ?? null,
						}))
					: [
							{
								prevResetAt: extractWindowResetTime(previous.data, provider),
								newResetAt: extractWindowResetTime(newData, provider),
							},
						];
		const rolled = pairs.find(({ prevResetAt, newResetAt }) =>
			isGenuineWindowRoll(prevResetAt, newResetAt, now),
		);
		if (!rolled) return;
		const { prevResetAt, newResetAt } = rolled;

		if (isGenuineWindowRoll(prevResetAt, newResetAt, now)) {
			// isGenuineWindowRoll guarantees both are non-null here; the assertions
			// keep the log line's ISO formatting identical to the prior inline guard.
			log.info(
				`Usage window reset detected for account ${accountId} (${provider}): ` +
					// biome-ignore lint/style/noNonNullAssertion: non-null guaranteed by isGenuineWindowRoll
					`${new Date(prevResetAt!).toISOString()} → ${new Date(newResetAt!).toISOString()}`,
			);
			callback(accountId);
		}
	}

	/**
	 * Returns the timestamp (ms since epoch) until which the usage API is rate-limited
	 * for this account, or null if not currently rate-limited.
	 */
	getRateLimitedUntil(accountId: string): number | null {
		const entry = this.usageRateLimitedUntil.get(accountId);
		if (entry === undefined) return null;
		if (Date.now() >= entry.until) {
			this.usageRateLimitedUntil.delete(accountId);
			return null;
		}
		return entry.until;
	}

	/**
	 * Get cached data age in milliseconds
	 */
	getAge(accountId: string): number | null {
		const cached = this.cache.get(accountId);
		if (!cached) return null;

		const age = Date.now() - cached.timestamp;
		// Clean up if too old
		if (age > USAGE_CACHE_TTL_MS) {
			// 10 minutes max age
			this.cache.delete(accountId);
			return null;
		}

		return age;
	}

	/**
	 * Non-evicting read of cached data age in milliseconds. Returns the age of the
	 * entry if one exists (EVEN IF stale, i.e. age > USAGE_CACHE_TTL_MS), or null
	 * only when there is no entry at all. This deliberately differs from getAge(),
	 * which treats a stale entry as absent (returns null) and evicts it. peekAge()
	 * NEVER deletes, so callers can inspect true age — including staleness — for
	 * pure observation without mutating cache state. Pair with peek() (which
	 * returns null once stale) when staleness should gate the data itself.
	 */
	peekAge(accountId: string): number | null {
		const cached = this.cache.get(accountId);
		if (!cached) return null;
		return Date.now() - cached.timestamp;
	}

	/**
	 * Non-evicting read of the entry's ABSOLUTE write time (epoch ms), for
	 * before/after comparisons. Returns the entry's TRUE timestamp even when the
	 * entry is stale (like peekAge()), and null ONLY when there is no entry at
	 * all. Never deletes.
	 *
	 * Use this instead of reconstructing the instant as `theirNow - peekAge()` —
	 * the same rule peekWithAge()'s `sampledAtMs` states. That subtraction takes
	 * TWO clock reads, so it yields `timestamp - δ` for whatever δ elapsed between
	 * them (0 normally, ≥1 across a millisecond boundary or a GC pause). A caller
	 * that compares the write time before and against after an await — the Codex
	 * coordinator's supersession guard — then sees a phantom "advance" whenever δ
	 * differs between its two evaluations, and skips applying a read that nothing
	 * actually superseded.
	 */
	peekWrittenAt(accountId: string): number | null {
		const cached = this.cache.get(accountId);
		if (!cached) return null;
		return cached.timestamp;
	}

	/**
	 * Clear cached data for a specific account
	 */
	delete(accountId: string): void {
		this.cache.delete(accountId);
		this.reissueHeaderEpoch(accountId);
		log.debug(`Cleared usage cache for account ${accountId}`);
	}

	/**
	 * An upstream request that may consume this account's quota is being sent.
	 * Call the returned function once it is over (body ended, cancelled or the
	 * send failed); a second call is a no-op. Until then, and for any poll
	 * observed before it ended, idle trust is off (see {@link pollFreshAtMs}).
	 */
	beginQuotaUse(accountId: string): () => void {
		const token = Symbol(accountId);
		const startedAt = Date.now();
		let flights = this.quotaUseInFlight.get(accountId);
		if (!flights) {
			flights = new Set();
			this.quotaUseInFlight.set(accountId, flights);
		}
		flights.add(token);
		this.noteQuotaUseAt(accountId, startedAt);
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			const current = this.quotaUseInFlight.get(accountId);
			current?.delete(token);
			if (current?.size === 0) this.quotaUseInFlight.delete(accountId);
			this.noteQuotaUseAt(accountId, Date.now());
		};
	}

	private noteQuotaUseAt(accountId: string, at: number): void {
		const previous = this.lastQuotaUseAt.get(accountId);
		if (previous === undefined || at > previous)
			this.lastQuotaUseAt.set(accountId, at);
	}

	/**
	 * The instant freshness bounds measure a poll entry from.
	 *
	 * Normally its write time. An account that has consumed nothing since the
	 * poll was observed cannot have moved: its windows only rise with use and
	 * only fall at a reset, which `getAccountCapacitySignal` already reads as
	 * unknown once the reset passes. Such a poll counts as current (`now`),
	 * provided all of:
	 *  - a demand-aware poller is live (Anthropic);
	 *  - the entry is within {@link USAGE_CACHE_TTL_MS} of its write, and was
	 *    read by this process: a restored reading's stored last use can have
	 *    missed a write lost with the previous process;
	 *  - no upstream send is in flight;
	 *  - the account's latest known use (noteActivity, beginQuotaUse, or the
	 *    cold-start resolver's stored last use) is known and at or before the
	 *    poll's observation time (its write time when that is unknown).
	 * This trusts that nothing outside this process uses the account.
	 */
	private pollFreshAtMs(
		accountId: string,
		entry: UsageCacheEntry,
		now: number,
	): number {
		if (!this.pollingPolicies.get(accountId)?.demandAware)
			return entry.timestamp;
		if (now - entry.timestamp > USAGE_CACHE_TTL_MS) return entry.timestamp;
		if (entry.restored) return entry.timestamp;
		if (this.quotaUseInFlight.has(accountId)) return entry.timestamp;
		const known = [
			this.lastActivityAt.get(accountId),
			this.lastQuotaUseAt.get(accountId),
			this.resolvedLastActivityAt.get(accountId),
		].filter((at): at is number => at !== undefined);
		if (known.length === 0) return entry.timestamp;
		const observedAt = entry.observedAtMs ?? entry.timestamp;
		return Math.max(...known) <= observedAt
			? Math.max(now, entry.timestamp)
			: entry.timestamp;
	}

	/**
	 * Non-evicting: the instant freshness bounds measure the account's poll
	 * entry from (see {@link pollFreshAtMs}), or null without an entry.
	 */
	peekPollFreshAt(accountId: string, now: number = Date.now()): number | null {
		const cached = this.cache.get(accountId);
		return cached ? this.pollFreshAtMs(accountId, cached, now) : null;
	}

	/**
	 * The epoch this account's response headers are recorded under. Capture it
	 * before the request is sent and hand it to {@link recordUsageHeaders} with
	 * the response. Null without a live poller: poll writes are bound to one, and
	 * header readings follow the same lifecycle.
	 */
	usageHeaderEpoch(accountId: string): number | null {
		return this.headerEpochs.get(accountId) ?? null;
	}

	/**
	 * Take the account-wide 5h/7d readings of one Anthropic response, and
	 * whether it carried the 5h claim at all (`classifyFiveHourClaimShape`).
	 * Dropped unless `epoch` is still the account's, so a response sent before
	 * the poller stopped, restarted or was fenced cannot repopulate the store
	 * afterwards. Merged as `mergeHeaderWindows` says, each reading stamped
	 * with the poll cadence in force, which no later arm moves. Writes nothing
	 * to the database.
	 */
	recordUsageHeaders(
		accountId: string,
		epoch: number | null,
		claims: readonly ExtractedClaimReading[],
		observedAtMs: number,
		fiveHourShape: FiveHourClaimShape = "unknown",
	): void {
		if (epoch === null || this.headerEpochs.get(accountId) !== epoch) return;
		const incoming = headerWindowsFromClaims(
			claims,
			observedAtMs,
			fiveHourShape,
			this.pollCadences.get(accountId) ?? null,
		);
		if (
			incoming.fiveHour === null &&
			incoming.sevenDay === null &&
			incoming.fiveHourShape === null
		)
			return;
		this.headerWindows.set(
			accountId,
			mergeHeaderWindows(this.headerWindows.get(accountId), incoming),
		);
	}

	private reissueHeaderEpoch(accountId: string): void {
		this.headerWindows.delete(accountId);
		if (this.headerEpochs.has(accountId))
			this.headerEpochs.set(accountId, ++this.nextHeaderEpoch);
	}

	/**
	 * Non-evicting read of the poll reading with its 5h/7d windows brought up to
	 * date from recorded headers (Anthropic only; see `buildUsageView`), or null
	 * without a poll reading written within `horizonMs`. Header readings and 5h
	 * shape evidence observed longer ago than `horizonMs` are left out. Freshness
	 * is the caller's to
	 * judge, per axis; {@link getFreshRoutingUsage} is the routing gate.
	 */
	peekUsageView(
		accountId: string,
		provider: string,
		now: number = Date.now(),
		horizonMs: number = USAGE_CACHE_TTL_MS,
	): UsageView | null {
		const cached = this.cache.get(accountId);
		if (!cached || now - cached.timestamp > horizonMs) return null;
		const stored =
			provider === "anthropic" ? this.headerWindows.get(accountId) : undefined;
		const within = <T extends { observedAtMs: number }>(reading: T | null) =>
			reading !== null && now - reading.observedAtMs <= horizonMs
				? reading
				: null;
		const fiveHour = within(stored?.fiveHour ?? null);
		const sevenDay = within(stored?.sevenDay ?? null);
		const fiveHourShape = within(stored?.fiveHourShape ?? null);
		const absentAtMs = stored?.fiveHourAbsentAtMs ?? null;
		const fiveHourAbsentAtMs =
			absentAtMs !== null && now - absentAtMs <= horizonMs ? absentAtMs : null;
		return buildUsageView(
			{
				data: cached.data,
				writtenAtMs: cached.timestamp,
				observedAtMs: cached.observedAtMs,
				freshAtMs: this.pollFreshAtMs(accountId, cached, now),
				cadenceMs: cached.cadenceMs,
			},
			fiveHour || sevenDay || fiveHourShape || fiveHourAbsentAtMs !== null
				? { fiveHour, sevenDay, fiveHourShape, fiveHourAbsentAtMs }
				: null,
			now,
		);
	}

	/**
	 * Clear all cached data and stop all polling
	 */
	clear() {
		for (const accountId of this.tokenProviders.keys()) {
			this.stopPolling(accountId);
		}
		this.cache.clear();
		this.usageRateLimitedUntil.clear();
		this.fences.clear();
		this.headerWindows.clear();
		this.headerEpochs.clear();
		this.quotaUseInFlight.clear();
		this.lastQuotaUseAt.clear();
		this.resolvedLastActivityAt.clear();
		this.anthropicReadBudget.clear();
		log.info("Cleared all usage cache and stopped polling");
	}
}

// Export singleton instance
export const usageCache = new UsageCache();
