import type {
	AccountBurnAnchors,
	AccountUsagePrediction,
	FullUsageData,
	RunwayBand,
	RunwayKeyEntry,
	RunwayOutcome,
	UsageBurnAnchor,
	UsageCeilings,
} from "@clankermux/types";
import { isAccountAllowedByPin, type RoutingPin } from "./api-key-pin";
import {
	computeCapacityRunway,
	computeCapacityRunwayBand,
	type LifetimeConfidence,
	type RunwayAccountInput,
	type RunwayCeilingHold,
	type RunwayResetCreditBank,
	type RunwayWindowInput,
} from "./capacity-runway";
import type { ModelFamily } from "./model-mappings";
import type { ScopedFamilyLimit } from "./scoped-limits";
import { computeWindowStartMs } from "./throttle-utils";
import {
	evaluateUsageCeilings,
	hasUsageCeiling,
	isAccountWideUsageCeilingAxis,
	type UsageAxisEvidence,
	type UsageCeilingBlocker,
} from "./usage-ceilings";
import { normalizeAnthropicUsage } from "./usage-normalizer";
import {
	DAILY_ELIGIBLE_PROVIDERS,
	type ExtractedValue,
	extractDaily,
	extractFiveHour,
	extractSevenDay,
	FIVE_HOUR_ELIGIBLE_PROVIDERS,
	SEVEN_DAY_ELIGIBLE_PROVIDERS,
} from "./usage-window-extract";

/**
 * Quota runway per API key.
 *
 * Per KEY rather than pool-wide, because a provider-pinned key runs out when
 * its own provider's accounts run out however healthy the rest of the pool is.
 *
 * Lives in core rather than the dashboard because the SERVER composes it now
 * (`GET /api/runway`): resolving each key's pin to its eligible accounts and
 * mapping those onto the runway model is the part a non-dashboard client would
 * otherwise have to reimplement.
 *
 * Paused accounts are excluded: their capacity is not part of the active
 * workload. Temporary rate-limit cooldowns, throttling and overload are not
 * exclusions from this quota projection; the quota windows model recovery.
 */

/**
 * Name of the synthetic row that stands in for the whole pool when no API key
 * is active.
 *
 * The pool is IDLE in that state, not open: agent traffic requires a client
 * key, so with none active nothing can reach these accounts. The row exists so
 * the per-key breakdown can still show what the pool holds; it is emitted
 * inactive, which keeps it out of the headline count and out of
 * {@link worstKeyRunway}.
 */
export const IDLE_POOL_KEY_NAME = "No active clients (pool idle)";

/**
 * The account fields the runway needs, and nothing else. Narrow on purpose so
 * both callers can satisfy it: the server builds these straight off
 * `getAllAccounts()` + the usage cache, and `AccountResponse` structurally
 * satisfies it as-is.
 *
 * `prediction` is OPTIONAL because `AccountResponse.prediction` is declared
 * optional; requiring it here would leave `AccountResponse` unassignable.
 */
export interface RunwayAccountSource {
	id: string;
	name: string;
	provider: string;
	/** Paused accounts contribute neither capacity nor pacing constraints. */
	disabled?: boolean;
	paused?: boolean;
	usageData: FullUsageData | null;
	prediction?: AccountUsagePrediction | null;
	/**
	 * Pre-extracted window readings, used ONLY when `usageData` is null.
	 *
	 * The server's persisted `usage_snapshots` history stores the four scalars
	 * these windows are made of, not a provider usage payload, so a caller
	 * restoring an account from a snapshot has nothing to put in `usageData`
	 * short of fabricating a payload shape. Feeding the already-extracted
	 * readings instead keeps the extractors the single place that knows how each
	 * provider's payload is laid out.
	 *
	 * Optional, so `AccountResponse` still structurally satisfies this interface.
	 */
	windowObservations?: RunwayWindowObservations | null;
	/**
	 * When the reading behind `usageData` / `windowObservations` was OBSERVED.
	 *
	 * Required for the weekly window's full-confidence projection, which anchors
	 * its ETA to the reading rather than to `now` so it cannot drift between
	 * polls (see `WindowExhaustionInput.observedAtMs`). A caller that
	 * cannot say honestly passes null, and the weekly window falls back to the
	 * amber-capped now-anchored estimate — never a substituted `Date.now()`.
	 */
	usageObservedAtMs?: number | null;
	/**
	 * Last observed mid-window downward revision per window (gift reset /
	 * applied reset credit), keyed to the SAME resolved reading as
	 * `usageObservedAtMs`. The estimator validates each anchor against the
	 * projected window's reset identity, so a stale entry degrades to the
	 * structural estimate rather than distorting it.
	 */
	burnAnchors?: AccountBurnAnchors | null;
	/**
	 * Modeled reset-credit bank for the scan (see
	 * {@link RunwayResetCreditBank}). Assembled by the caller from the credit
	 * cache and the account's auto-apply opt-ins; absent → no credits modeled.
	 */
	codexResetCredits?: RunwayResetCreditBank | null;
	/**
	 * The account's usage ceilings. A ceilinged window is projected to its
	 * ceiling rather than to 100%: past it the account serves nothing.
	 */
	usageCeilings?: UsageCeilings | null;
	/**
	 * The ceiling evidence routing judges the account on, which can see what
	 * the windows above cannot (a fresher header reading, the OAuth-apps
	 * window). Absent: only the windows' own readings count.
	 */
	usageCeilingEvidence?: RunwayUsageCeilingEvidence | null;
}

/** Usage-ceiling evidence, read by the caller at `atMs` and judged there. */
export interface RunwayUsageCeilingEvidence {
	atMs: number;
	axes: readonly UsageAxisEvidence[];
}

/**
 * The two account-wide quota windows, already extracted from whatever source
 * produced them. `null` for a window the source could not read; `{ pct: null }`
 * for one it read as carrying no percentage — the same distinction the
 * extractors draw.
 */
export interface RunwayWindowObservations {
	fiveHour: ExtractedValue | null;
	/**
	 * True when the payload this resolution came from states the account has NO
	 * 5-hour window (`fiveHourKnownAbsent`). A null `fiveHour` does not say that
	 * on its own. Absent when there was no payload (snapshot restore), which
	 * claims nothing either way.
	 */
	fiveHourAbsent?: boolean;
	sevenDay: ExtractedValue | null;
	/**
	 * The account-wide daily window, for the providers that run one.
	 *
	 * Optional, like the scoped readings below and for the same reason: the
	 * persisted `usage_snapshots` history stores the two other account-wide
	 * scalars and nothing else, so a reading restored from it genuinely has no
	 * daily evidence. No daily-window provider is recorded into that history, so
	 * in practice the field is absent exactly when the resolution came from a
	 * snapshot.
	 */
	daily?: ExtractedValue | null;
	/**
	 * Per-model-family scoped weekly readings from the SAME resolution as the
	 * account-wide windows above, or absent when the resolution carried none.
	 *
	 * Optional because the persisted `usage_snapshots` history stores the two
	 * account-wide windows' scalars and nothing else, so a reading restored from
	 * it genuinely has no scoped evidence. Absent is not empty: a family scan
	 * DROPS an account with no scoped reading rather than pooling it on its
	 * account-wide windows alone, which is the conservative direction.
	 */
	weeklyScoped?: ScopedFamilyLimit[] | null;
	/**
	 * Families with ANY `weekly_scoped` entry in the payload this resolution came
	 * from, usable or not; absent when the resolution carried no payload
	 * (snapshot restore), which is why it is optional and why absent must stay
	 * distinct from empty.
	 *
	 * Empty means the payload was read and named no family. Absent means there
	 * was no payload to name one. Collapsing the two would let a snapshot restore
	 * assert that an account has used nothing this week.
	 */
	weeklyScopedPresent?: ModelFamily[];
	/**
	 * Families whose entry in that payload is the IDLE form (0%, no reset) —
	 * Anthropic's other way of stating a window with no usage this week; absent
	 * when the resolution carried no payload (snapshot restore), which is why it
	 * is optional and why absent must stay distinct from empty.
	 *
	 * Empty means the payload was read and named no idle entry. Absent means
	 * there was no payload to name one. Collapsing the two would let a snapshot
	 * restore assert that an account has used nothing this week.
	 */
	weeklyScopedIdle?: ModelFamily[];
}

/**
 * One runway row. The same declaration the `/api/runway` response serves
 * ({@link RunwayKeyEntry}), aliased rather than restated so the computed row and
 * the wire row cannot drift apart.
 */
export type KeyRunway = RunwayKeyEntry;

/**
 * Length of a per-model-family scoped weekly window.
 *
 * The providers that report one report it alongside the account-wide weekly
 * window and with the SAME reset instant, so the account-wide cycle length is
 * the scoped window's cycle length. Asserted rather than assumed:
 * {@link scopedWeeklyWindowFor} only emits a window when the two resets agree,
 * because a structural start derived from the wrong cycle length would put a
 * fabricated denominator under every figure built on it.
 */
const SCOPED_WEEKLY_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How close two reset instants may sit and still count as the same reset.
 * Providers report the scoped and account-wide resets from one clock but
 * serialise them separately, so they differ by a millisecond or two.
 */
const SCOPED_RESET_MATCH_TOLERANCE_MS = 60_000;

/** The window kind naming one model family's scoped weekly quota. */
export function scopedWeeklyWindowKind(family: ModelFamily): string {
	return `weekly_scoped:${family}`;
}

/**
 * The scoped weekly window for one model family, or null when the account
 * states none this scan can stand behind.
 *
 * Deliberately NOT the exact kind `"seven_day"`: `buildPool` routes that kind
 * into the reset-credit path, and a scoped window carrying an account-wide
 * window's credit bank would have credits applied twice.
 *
 * No prediction and no burn anchor are attached, because none is recorded per
 * family — the estimator therefore falls through to the structural lifetime
 * average at LOW confidence, which is weaker than the account-wide weekly
 * window's validated `"full"` policy and must be disclosed by anything serving
 * the result.
 */
/**
 * Every per-model-family scoped weekly reading this account states, from the
 * SAME resolution the account-wide windows come from.
 *
 * Exported because family DISCOVERY and family WINDOW BUILDING must not read
 * different sources. They did once: discovery went through a helper that only
 * looked at `usageData`, while the server's runway scan deliberately resolves
 * every account into `windowObservations` and leaves `usageData` null. The
 * result was a feature that passed every test and returned no family rows at
 * all in production.
 */
export function scopedFamilyReadings(
	account: RunwayAccountSource,
	now: number,
): ScopedFamilyLimit[] | null {
	// A live payload wins; the pre-extracted readings are the FALLBACK for a
	// caller that resolved the account without one — the same precedence
	// `toRunwayAccountInput` applies to the account-wide windows, so all three
	// windows come from one resolution.
	//
	// Null is "no scoped evidence" and an empty array is "this account reports
	// none". Both suppress a scoped window; they are kept distinct because only
	// the first can be fixed by a fresher reading.
	if (account.usageData) {
		return normalizeAnthropicUsage(
			account.usageData as Parameters<typeof normalizeAnthropicUsage>[0],
			now,
		).weeklyScoped;
	}
	return account.windowObservations?.weeklyScoped ?? null;
}

/**
 * Every family this account's resolution NAMED a scoped weekly entry for,
 * usable or not, or null when the resolution carried no payload.
 *
 * Same precedence as {@link scopedFamilyReadings}, deliberately: presence and
 * readings have to describe one resolution, or a caller could see a family
 * "present" from a live payload while reading it as absent from an older
 * snapshot. Null is the snapshot case and is NOT an empty set — see
 * {@link RunwayWindowObservations.weeklyScopedPresent}.
 */
export function scopedFamilyPresence(
	account: RunwayAccountSource,
	now: number,
): ReadonlySet<ModelFamily> | null {
	if (account.usageData) {
		return new Set(
			normalizeAnthropicUsage(
				account.usageData as Parameters<typeof normalizeAnthropicUsage>[0],
				now,
			).weeklyScopedPresent,
		);
	}
	const present = account.windowObservations?.weeklyScopedPresent;
	return present ? new Set(present) : null;
}

/**
 * Every family this account's resolution named an IDLE scoped entry for (0%, no
 * reset), or null when the resolution carried no payload.
 *
 * Same precedence as {@link scopedFamilyPresence}, deliberately: idleness,
 * presence and readings have to describe one resolution, or a caller could see
 * a family idle from a live payload while reading it as absent from an older
 * snapshot. Null is the snapshot case and is NOT an empty set — see
 * {@link RunwayWindowObservations.weeklyScopedIdle}.
 */
export function scopedFamilyIdle(
	account: RunwayAccountSource,
	now: number,
): ReadonlySet<ModelFamily> | null {
	if (account.usageData) {
		return new Set(
			normalizeAnthropicUsage(
				account.usageData as Parameters<typeof normalizeAnthropicUsage>[0],
				now,
			).weeklyScopedIdle,
		);
	}
	const idle = account.windowObservations?.weeklyScopedIdle;
	return idle ? new Set(idle) : null;
}

/**
 * The account-wide weekly reset from the SAME resolution the scoped readings
 * come from, or null when unknown.
 *
 * Same precedence as {@link toRunwayAccountInput} applies to its windows. The
 * reset is evidence for the scoped-family classifier — it is what says whether
 * the week an absent family window would belong to has rolled over — so taking
 * it from a different resolution than the readings would decide that question
 * against the wrong week.
 */
export function accountWideWeeklyResetMs(
	account: RunwayAccountSource,
): number | null {
	if (account.usageData) {
		return extractSevenDay(account.usageData)?.resetMs ?? null;
	}
	return account.windowObservations?.sevenDay?.resetMs ?? null;
}

function scopedWeeklyWindowFor(
	account: RunwayAccountSource,
	family: ModelFamily,
	now: number,
	accountWideResetMs: number | null,
): RunwayWindowInput | null {
	const available = scopedFamilyReadings(account, now);
	if (!available) return null;
	const scoped = available.filter((limit) => limit.family === family);
	if (scoped.length === 0) return null;
	// Several scope display names can fold onto one family (an Opus 4 and an
	// Opus 4.5 surface). The BUSIEST is the binding one: the family is blocked
	// when any of its surfaces is spent.
	const limit = scoped.reduce((worst, candidate) =>
		candidate.percent > worst.percent ? candidate : worst,
	);
	if (
		accountWideResetMs == null ||
		Math.abs(limit.resetsAtMs - accountWideResetMs) >
			SCOPED_RESET_MATCH_TOLERANCE_MS
	) {
		// Without a matching account-wide reset the cycle length is a guess, and a
		// guessed denominator would silently scale every derived figure.
		return null;
	}
	return {
		windowKind: scopedWeeklyWindowKind(family),
		utilizationPct: limit.percent,
		resetsAtMs: limit.resetsAtMs,
		windowStartMs: computeWindowStartMs(
			limit.resetsAtMs,
			"seven_day",
			SCOPED_WEEKLY_DURATION_MS,
		),
		prediction: undefined,
		lifetimeConfidence: undefined,
		observedAtMs: account.usageObservedAtMs ?? null,
		anchor: null,
		...targetFor(account.usageCeilings?.weeklyPct),
	};
}

/** A window's `targetPct` for a ceiling, or nothing without one. */
function targetFor(
	ceilingPct: number | null | undefined,
): Pick<RunwayWindowInput, "targetPct"> {
	return ceilingPct != null ? { targetPct: ceilingPct } : {};
}

type CeilingConstraints = Pick<
	RunwayAccountInput,
	"ceilingHolds" | "ceilingUsageUnknown"
>;

/**
 * What the account's usage ceiling holds it on, judged on its
 * {@link RunwayAccountSource.usageCeilingEvidence}: with `family` null the
 * account-wide windows, with a family only that family's scoped ones. A
 * dated hold is a dead span until its reset; an undated one makes the
 * account unprojectable rather than spent for the whole horizon.
 */
function ceilingConstraints(
	account: RunwayAccountSource,
	family: ModelFamily | null,
): CeilingConstraints {
	const ceilings = account.usageCeilings;
	const evidence = account.usageCeilingEvidence;
	if (!ceilings || !evidence || !hasUsageCeiling(ceilings)) return {};
	const { blockers } = evaluateUsageCeilings(
		evidence.axes,
		ceilings,
		evidence.atMs,
	);
	const holds: RunwayCeilingHold[] = [];
	let unknown = false;
	for (const blocker of blockers) {
		const applies =
			family === null
				? isAccountWideUsageCeilingAxis(blocker.axis)
				: blocker.family === family;
		if (!applies) continue;
		if (blocker.reason === "usage_unknown" || blocker.resetAtMs === null) {
			unknown = true;
		} else {
			holds.push({
				windowKind: ceilingHoldWindowKind(blocker),
				untilMs: blocker.resetAtMs,
			});
		}
	}
	return {
		...(holds.length > 0 ? { ceilingHolds: holds } : {}),
		...(unknown ? { ceilingUsageUnknown: true } : {}),
	};
}

/** The runway window a blocker's dead span is attributed to. */
function ceilingHoldWindowKind(blocker: UsageCeilingBlocker): string {
	switch (blocker.axis) {
		case "five_hour":
			return "five_hour";
		case "weekly":
			return "seven_day";
		case "weekly_oauth_apps":
			return "seven_day_oauth_apps";
		case "weekly_scoped":
			return blocker.family
				? scopedWeeklyWindowKind(blocker.family)
				: "weekly_scoped";
	}
}

function mergeCeilingConstraints(
	a: CeilingConstraints,
	b: CeilingConstraints,
): CeilingConstraints {
	const holds = [...(a.ceilingHolds ?? []), ...(b.ceilingHolds ?? [])];
	return {
		...(holds.length > 0 ? { ceilingHolds: holds } : {}),
		...(a.ceilingUsageUnknown || b.ceilingUsageUnknown
			? { ceilingUsageUnknown: true }
			: {}),
	};
}

function windowInput(
	windowKind: "five_hour" | "seven_day" | "daily",
	extracted: ExtractedValue | null,
	prediction: RunwayWindowInput["prediction"],
	observedAtMs: number | null,
	anchor: UsageBurnAnchor | null,
	lifetimeConfidence?: LifetimeConfidence,
): RunwayWindowInput | null {
	if (extracted == null || extracted.pct == null) return null;
	return {
		windowKind,
		utilizationPct: extracted.pct,
		resetsAtMs: extracted.resetMs,
		windowStartMs:
			extracted.resetMs == null
				? null
				: computeWindowStartMs(extracted.resetMs, windowKind),
		prediction,
		lifetimeConfidence,
		// Carried on every window, not just the one that reads it today: both
		// windows come from the SAME resolved reading, so its observation time
		// describes both, and stating it only where the current policy happens to
		// consume it would make the field look like a property of the weekly window.
		observedAtMs,
		anchor,
	};
}

/**
 * Map one account onto the runway model's account-wide windows.
 *
 * A provider in NEITHER eligibility set exposes no account-wide quota window at
 * all (local models, pay-as-you-go), which is `unmetered` — positively known to
 * be in quota, NOT unknown. A provider eligible for one window only (zai has a
 * token window but no weekly one) contributes just that window and stays
 * metered.
 *
 * The only correct way to feed {@link computeCapacityRunway}: window
 * eligibility, `windowStartMs` derivation and the per-window {@link
 * LifetimeConfidence} policy are all decided here, so a caller that assembles a
 * `RunwayAccountInput` by hand silently opts out of all three. Every scan in the
 * codebase therefore reaches the model through {@link computeApiKeyRunways},
 * which maps through this — including `/public/v1/runway`, which serves a
 * de-identified projection of that one scan rather than running its own.
 */
export function toRunwayAccountInput(
	account: RunwayAccountSource,
): RunwayAccountInput {
	const hasFiveHour = FIVE_HOUR_ELIGIBLE_PROVIDERS.has(account.provider);
	const hasSevenDay = SEVEN_DAY_ELIGIBLE_PROVIDERS.has(account.provider);
	const hasDaily = DAILY_ELIGIBLE_PROVIDERS.has(account.provider);
	if (!hasFiveHour && !hasSevenDay && !hasDaily) {
		return {
			accountId: account.id,
			unmetered: true,
			windows: [],
			...ceilingConstraints(account, null),
		};
	}

	// A live payload always wins; the pre-extracted readings are a FALLBACK for
	// the caller that has no payload at all, never a merge. Mixing the two would
	// let one window come from a live read and the other from an older one, and
	// the runway would then be projected from two different instants.
	const usageData = account.usageData ?? null;
	const observations = usageData ? null : (account.windowObservations ?? null);
	// One instant for both windows, because both are read out of one resolution.
	const observedAtMs = account.usageObservedAtMs ?? null;
	const windows: RunwayWindowInput[] = [];
	if (hasFiveHour) {
		const window = windowInput(
			"five_hour",
			usageData ? extractFiveHour(usageData) : (observations?.fiveHour ?? null),
			account.prediction?.fiveHour,
			observedAtMs,
			account.burnAnchors?.fiveHour ?? null,
		);
		if (window)
			windows.push({
				...window,
				...targetFor(account.usageCeilings?.fiveHourPct),
			});
	}
	if (hasSevenDay) {
		const window = windowInput(
			"seven_day",
			usageData ? extractSevenDay(usageData) : (observations?.sevenDay ?? null),
			account.prediction?.sevenDay,
			observedAtMs,
			account.burnAnchors?.sevenDay ?? null,
			// The weekly display estimator IS the lifetime average (it beat the
			// regression on held-out data), so its projection is a measured best
			// estimate rather than a fallback nobody checked. It reaches red, so it
			// is anchored to `observedAtMs` above; with no observation time it
			// degrades back to the amber-capped now-anchored estimate.
			"full",
		);
		if (window)
			windows.push({
				...window,
				...targetFor(account.usageCeilings?.weeklyPct),
			});
	}
	if (hasDaily) {
		// No prediction and no anchor: the daily window is not recorded into
		// `usage_snapshots`, so there is no series behind either. The runway falls
		// back to the low-confidence lifetime slope, which is the honest answer —
		// and without this window a Devin account spent for the next six hours
		// projected a runway off its weekly reading alone.
		const window = windowInput(
			"daily",
			usageData ? extractDaily(usageData) : (observations?.daily ?? null),
			undefined,
			observedAtMs,
			null,
		);
		if (window) windows.push(window);
	}

	return {
		accountId: account.id,
		unmetered: false,
		windows,
		codexResetCredits: account.codexResetCredits ?? null,
		...ceilingConstraints(account, null),
	};
}

/**
 * Map one account onto the runway model AS SEEN BY one model family: its
 * account-wide windows plus that family's scoped weekly window.
 *
 * Null when the account states no usable scoped window for the family, so the
 * caller can drop it from the family pool rather than pool it on its
 * account-wide windows alone. That distinction is load-bearing: an account
 * pooled without its scoped window looks available for a family whose quota it
 * may have already spent, which is the one direction a capacity figure must
 * never err in. Dropping it can only SHORTEN the family's runway, matching how
 * {@link computeCapacityRunway} already treats an account it cannot project.
 *
 * Reached through {@link toRunwayAccountInput} rather than around it, so the
 * account-wide eligibility, window-start and confidence policies stay in one
 * place.
 */
export function toScopedFamilyRunwayInput(
	account: RunwayAccountSource,
	family: ModelFamily,
	now: number,
): RunwayAccountInput | null {
	const base = toRunwayAccountInput(account);
	if (base.unmetered) return null;
	const accountWideResetMs =
		base.windows.find((window) => window.windowKind === "seven_day")
			?.resetsAtMs ?? null;
	const scoped = scopedWeeklyWindowFor(
		account,
		family,
		now,
		accountWideResetMs,
	);
	if (scoped === null) return null;
	return {
		...base,
		windows: [...base.windows, scoped],
		...mergeCeilingConstraints(base, ceilingConstraints(account, family)),
	};
}

function runwayFor(
	pin: RoutingPin,
	accounts: RunwayAccountSource[],
	now: number,
): {
	eligibleAccountIds: string[];
	outcome: RunwayOutcome;
	band: RunwayBand | null;
} {
	const eligible = accounts.filter(
		(account) =>
			!account.disabled &&
			!account.paused &&
			isAccountAllowedByPin(pin, account),
	);
	const inputs = eligible.map(toRunwayAccountInput);
	const outcome = computeCapacityRunway(inputs, now);
	return {
		// The IDS, not a count: a consumer that wants the count takes `.length`,
		// but nothing can recover which accounts a key reaches from a number.
		eligibleAccountIds: eligible.map((account) => account.id),
		outcome,
		// Computed from the SAME inputs as the outcome above, so the band can
		// never bracket a scan the row does not report.
		band: computeCapacityRunwayBand(inputs, now, outcome),
	};
}

/**
 * What a runway needs to know about a key: who it is, whether it can route, and
 * where it may route to.
 *
 * Narrower than the `/api/api-keys` response on purpose. A runway is about
 * reachable capacity, which the harness a client is set up as cannot change,
 * so `computeRunwayScan` reads its keys straight out of the database instead
 * of shaping a response it would throw most of away. Both the database row and
 * the response shape satisfy this structurally.
 */
export interface RunwayKeyInput {
	id: string;
	name: string;
	isActive: boolean;
	pinnedAccountId: string | null;
	pinnedProviders: string[] | null;
	excludedProviders?: string[] | null;
}

/**
 * One runway row per API key. Inactive keys are listed (they still describe a
 * configured route) but are excluded from {@link worstKeyRunway}.
 *
 * With no active key at all, nothing can reach the pool: agent traffic requires
 * a client key. Exactly one synthetic row is emitted for the unpinned pool and
 * no per-key rows — a disabled key describes nothing that can happen — and that
 * row is INACTIVE, because a runway on it would claim reachable capacity no
 * client has.
 */
export function computeApiKeyRunways(
	keys: RunwayKeyInput[],
	accounts: RunwayAccountSource[],
	now: number,
): KeyRunway[] {
	const unpinned: RoutingPin = { accountId: null, providers: null };

	if (!keys.some((key) => key.isActive)) {
		return [
			{
				keyId: null,
				keyName: IDLE_POOL_KEY_NAME,
				isActive: false,
				pin: unpinned,
				...runwayFor(unpinned, accounts, now),
			},
		];
	}

	return keys.map((key) => {
		const pin: RoutingPin = {
			accountId: key.pinnedAccountId,
			providers: key.pinnedProviders,
			excludedProviders: key.excludedProviders ?? null,
		};
		return {
			keyId: key.id,
			keyName: key.name,
			isActive: key.isActive,
			pin,
			...runwayFor(pin, accounts, now),
		};
	});
}

/**
 * The outcome as it stands AT `now`.
 *
 * A `runway` whose `exhaustsAtMs` has passed with no newer data is not a
 * runway of zero, and it is not still counting down: the metric is a
 * projection throughout, and its own answer once the deadline passes is that
 * there is no quota. So it reads exactly as `out-now`, carrying the same
 * causes and unprojectable accounts.
 *
 * Outcome logic rather than presentation, so it lives here: the ranking in
 * {@link worstKeyRunway} and every surface that renders a row have to agree on
 * what a served row MEANS, or a headline can contradict the rows beneath it.
 */
export function effectiveRunwayOutcome(
	outcome: RunwayOutcome,
	now: number,
): RunwayOutcome {
	if (outcome.kind !== "runway") return outcome;
	if (outcome.exhaustsAtMs - now > 0) return outcome;
	return {
		kind: "out-now",
		causes: outcome.causes,
		unprojectableAccountIds: outcome.unprojectableAccountIds,
		// Carried through: accounts withheld for lack of evidence are still
		// withheld after the ETA lapses, so the lapsed row keeps disclosing that
		// its figure is a lower bound.
		...(outcome.learningAccountIds !== undefined
			? { learningAccountIds: outcome.learningAccountIds }
			: {}),
		// Carried through: an outage the scan reached only by ASSUMING credit
		// redemptions is still assumption-dependent after the ETA lapses.
		...(outcome.assumedResetCredits !== undefined
			? { assumedResetCredits: outcome.assumedResetCredits }
			: {}),
	};
}

/**
 * Severity order for the headline, worst first:
 *
 *  - `no-accounts`    — definite immediate unavailability: nothing to route to.
 *  - `out-now`        — definite, but the quota comes back.
 *  - `unknown`        — poisons the headline. It could be worse than any finite
 *                       value, so the headline must not claim better; the
 *                       per-key rows still show their own definite figures.
 *  - `runway`         — finite, shortest first.
 *  - `beyond-horizon` — no run-out modelled.
 */
const OUTCOME_SEVERITY: Record<RunwayOutcome["kind"], number> = {
	"no-accounts": 0,
	"out-now": 1,
	unknown: 2,
	runway: 3,
	"beyond-horizon": 4,
};

/**
 * The worst outcome among a set of runway-carrying rows, or null when the set is
 * empty. Generic over the row so the severity table and the shortest-remaining
 * tiebreak have exactly one home: a surface that ranks something other than
 * keys cannot restate them slightly differently and contradict the rows beneath
 * its own headline.
 *
 * Ranks the outcomes AT `now` rather than as served. The rows come from a poll,
 * so a `runway` whose deadline has since passed is already out of quota; ranking
 * the raw outcome would leave the headline reporting `unknown` while the row
 * beneath it reads "Out of quota".
 *
 * The shortest-first tiebreak compares REMAINING time for the same reason: the
 * ordering must not depend on when the response was generated, which is what
 * the served `durationMs` encodes.
 *
 * Rows the caller does not want ranked are filtered out BEFORE the call — see
 * {@link worstKeyRunway} for inactive keys and {@link summarizeKeyRunways} for
 * the `unknown` exclusion a headline needs.
 */
export function worstRunwayEntry<T extends { outcome: RunwayOutcome }>(
	entries: readonly T[],
	now: number,
): T | null {
	let worst: T | null = null;
	let worstOutcome: RunwayOutcome | null = null;
	for (const candidate of entries) {
		const candidateOutcome = effectiveRunwayOutcome(candidate.outcome, now);
		if (worst === null || worstOutcome === null) {
			worst = candidate;
			worstOutcome = candidateOutcome;
			continue;
		}
		const candidateRank = OUTCOME_SEVERITY[candidateOutcome.kind];
		const worstRank = OUTCOME_SEVERITY[worstOutcome.kind];
		if (candidateRank < worstRank) {
			worst = candidate;
			worstOutcome = candidateOutcome;
			continue;
		}
		if (
			candidateRank === worstRank &&
			candidateOutcome.kind === "runway" &&
			worstOutcome.kind === "runway"
		) {
			const candidateRemaining = candidateOutcome.exhaustsAtMs - now;
			const worstRemaining = worstOutcome.exhaustsAtMs - now;
			if (candidateRemaining < worstRemaining) {
				worst = candidate;
				worstOutcome = candidateOutcome;
			} else if (candidateRemaining === worstRemaining) {
				// Exactly as tied beyond-horizon rows break on `paceMargin`, and for
				// the same reason: the headline row is the only one whose pace figure
				// any surface renders, so input order deciding it would let a key
				// needing a 10% cut hide another needing 50% — same instant, opposite
				// advice. The LOWER multiplier is the deeper cut and therefore the
				// worse row. A missing deficit means no pace in range saves that key,
				// which is worse still, so it sorts below every stated multiplier.
				const candidateMultiplier =
					candidateOutcome.paceDeficit?.multiplier ?? Number.NEGATIVE_INFINITY;
				const worstMultiplier =
					worstOutcome.paceDeficit?.multiplier ?? Number.NEGATIVE_INFINITY;
				if (candidateMultiplier < worstMultiplier) {
					worst = candidate;
					worstOutcome = candidateOutcome;
				}
			}
		}
		// Among tied beyond-horizon rows the knife-edge one is worse: the
		// headline row is the only one whose paceMargin any surface renders, so
		// letting input order win here would let a robust key's ∞ hide another
		// key's +2% flip. A missing margin means the probe found the verdict
		// robust to its cap, which ranks best.
		if (
			candidateRank === worstRank &&
			candidateOutcome.kind === "beyond-horizon" &&
			worstOutcome.kind === "beyond-horizon"
		) {
			const candidateMultiplier =
				candidateOutcome.paceMargin?.multiplier ?? Number.POSITIVE_INFINITY;
			const worstMultiplier =
				worstOutcome.paceMargin?.multiplier ?? Number.POSITIVE_INFINITY;
			if (candidateMultiplier < worstMultiplier) {
				worst = candidate;
				worstOutcome = candidateOutcome;
			}
		}
	}
	return worst;
}

/**
 * The worst runway across ACTIVE keys, or null when none is active.
 *
 * Filtering is all this adds over {@link worstRunwayEntry}: "active" is a
 * property of an API key and of nothing else the scan ranks, so the ordering
 * itself lives in the generic helper.
 */
export function worstKeyRunway(
	runways: KeyRunway[],
	now: number,
): KeyRunway | null {
	return worstRunwayEntry(
		runways.filter((runway) => runway.isActive),
		now,
	);
}

/**
 * What a HEADLINE may say about a set of runway rows.
 *
 * `worstKeyRunway` answers "what is the worst outcome", and `unknown` outranks
 * every finite one because it could be worse than any of them. That is the
 * right answer for ranking, and the wrong thing to put in a single-figure
 * summary: one key whose accounts have no readable window takes the whole
 * headline to "unstateable", even when every other key has perfectly good
 * evidence.
 *
 * So a headline ranks only the rows it can STATE, and reports separately how
 * many it could not. The two numbers have to travel together, because the
 * honesty of the figure depends on the count beside it:
 *
 *  - WITHIN a key, dropping an unreadable account can only SHORTEN the runway
 *    (fewer accounts to survive on), so the served figure is a lower bound.
 *  - ACROSS keys, dropping an unstateable key can only LENGTHEN the headline
 *    (the hidden key might be the worst one), so the figure is an UPPER bound.
 *
 * A surface that renders `worst` without also rendering `unobservedKeyCount` is
 * therefore claiming more than it knows. `null` for `worst` when nothing can be
 * stated keeps the floor: with no evidence anywhere, the headline still refuses
 * to name a figure.
 */
export interface RunwayHeadline {
	/** Worst STATEABLE outcome among active keys, or null when none is. */
	worst: KeyRunway | null;
	/** Active keys the headline covers. */
	statedKeyCount: number;
	/** Active keys whose outcome at `now` is `unknown`. */
	unobservedKeyCount: number;
	/** Every active key, i.e. `statedKeyCount + unobservedKeyCount`. */
	activeKeyCount: number;
	/**
	 * Every account, across ALL active keys, that some outcome withheld for lack
	 * of evidence — deduped, in order of first appearance.
	 *
	 * Collected over every outcome kind INCLUDING `unknown`, which `stateable`
	 * filters out of the ranking. That is the whole point: a pool where every
	 * key is `unknown` yields `worst === null`, and without this list the
	 * headline would have nothing to say beyond "no evidence" — silently losing
	 * the fact that the evidence is on its way.
	 */
	learningAccountIds: string[];
}

/**
 * The headline reading of a set of runway rows.
 *
 * `no-accounts` is deliberately NOT excluded: "this key can reach nothing" is a
 * definite, stateable finding and the most severe one there is. Only `unknown`
 * — evidence missing — is set aside.
 *
 * Ranking is by {@link worstKeyRunway} over the stateable subset, so the
 * headline and the per-key breakdown can never disagree about which row is
 * worse.
 */
export function summarizeKeyRunways(
	runways: KeyRunway[],
	now: number,
): RunwayHeadline {
	const active = runways.filter((runway) => runway.isActive);
	const stateable = active.filter(
		(runway) => effectiveRunwayOutcome(runway.outcome, now).kind !== "unknown",
	);
	const learningAccountIds: string[] = [];
	const seen = new Set<string>();
	for (const runway of active) {
		const outcome = effectiveRunwayOutcome(runway.outcome, now);
		if (!("learningAccountIds" in outcome)) continue;
		for (const accountId of outcome.learningAccountIds ?? []) {
			if (seen.has(accountId)) continue;
			seen.add(accountId);
			learningAccountIds.push(accountId);
		}
	}
	return {
		worst: worstKeyRunway(stateable, now),
		statedKeyCount: stateable.length,
		unobservedKeyCount: active.length - stateable.length,
		activeKeyCount: active.length,
		learningAccountIds,
	};
}
