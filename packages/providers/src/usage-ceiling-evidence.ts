/**
 * The usage cache, read as the provider-neutral evidence
 * `evaluateUsageCeilings` judges ceilings on.
 *
 * Every reading is timed by when the provider observed it, never by when it
 * was cached, so an untimed (recovered) reading and an idle-trusted poll both
 * come out as unknown: the account's owner may have used it since. Each
 * observation carries its own bound, from the poll cadence the cache recorded
 * with it (`UsageCache.observationCadenceMs`).
 */
import {
	hasUsageCeiling,
	isNearUsageCeiling,
	normalizeAnthropicUsage,
	reportsNoSessionWindow,
	type ScopedWeeklyEntry,
	type UsageAxisEvidence,
	type UsageCeilingAxis,
	type UsageEvidenceChannel,
} from "@clankermux/core";
import type {
	AnthropicUsageData,
	GrokSubscriptionUsageData,
	UsageCeilingCapabilities,
	UsageCeilings,
	ZaiUsageData,
	ZaiUsageWindow,
} from "@clankermux/types";
import { targetsChatGptCodexBackend } from "./providers/codex/provider";
import { UI_STALE_HORIZON_MS, type UsageData } from "./usage-fetcher";
import type { UsageAxisView, UsageView } from "./usage-header-view";
import { ANTHROPIC_USAGE_READ_MIN_GAP_MS } from "./usage-read-budget";

/**
 * How long a reading counts toward a ceiling: two of the cadences the account
 * is polled at, so one late or failed poll does not hold it back. Without a
 * known cadence the active one applies, the strictest. An Anthropic poll
 * cannot come sooner than its per-account read gap, whatever the cadence.
 */
export function usageCeilingFreshnessBoundMs(
	provider: string,
	pollCadenceMs: number | null,
	activeIntervalMs: number,
): number {
	const cadenceMs = pollCadenceMs ?? activeIntervalMs;
	const floorMs =
		provider === "anthropic" ? ANTHROPIC_USAGE_READ_MIN_GAP_MS : 0;
	return 2 * Math.max(cadenceMs, floorMs);
}

/** The usage cache's view read, as these helpers need it. */
export interface UsageViewSource {
	peekUsageView(
		accountId: string,
		provider: string,
		now: number,
		horizonMs: number,
	): UsageView | null;
}

export interface UsageCeilingEvidenceInput {
	provider: string;
	/** The account's usage view, or null without a reading. */
	view: UsageView | null;
	now: number;
	/**
	 * The bound for an observation recorded without a cadence (restored, or
	 * taken before any poll was armed): {@link usageCeilingFreshnessBoundMs}
	 * with no cadence. One with a cadence is bound by that cadence.
	 */
	freshForMs: number;
}

/** When and how one observation was made, and the cadence it was taken under. */
interface Observation {
	observedAtMs: number | null;
	channel: UsageEvidenceChannel;
	cadenceMs: number | null;
}

type Item = Omit<UsageAxisEvidence, "freshForMs"> & {
	/** {@link Observation.cadenceMs}, which sets the item's bound. */
	cadenceMs: number | null;
};

function unknown(axis: UsageCeilingAxis, channel: UsageEvidenceChannel): Item {
	return {
		axis,
		state: "unknown",
		utilization: null,
		resetAtMs: null,
		observedAtMs: null,
		channel,
		cadenceMs: null,
	};
}

/** A window the provider has on no account; it needs no observation. */
function structurallyAbsent(axis: UsageCeilingAxis): Item {
	return {
		axis,
		state: "absent_verified",
		utilization: null,
		resetAtMs: null,
		observedAtMs: null,
		channel: "poll",
		cadenceMs: null,
		structural: true,
	};
}

/** A window a reading said the account lacks; it ages like that reading. */
function observedAbsent(axis: UsageCeilingAxis, at: Observation): Item {
	return {
		axis,
		state: "absent_verified",
		utilization: null,
		resetAtMs: null,
		...at,
	};
}

/** `{utilization: 0, resets_at: null}` is a window with nothing spent yet. */
function reading(
	axis: UsageCeilingAxis,
	utilization: number,
	resetAtMs: number | null,
	at: Observation,
): Item {
	return {
		axis,
		state: utilization === 0 && resetAtMs === null ? "idle" : "observed",
		utilization,
		resetAtMs,
		...at,
	};
}

function parseResetMs(resetsAt: string | null | undefined): number | null {
	if (!resetsAt) return null;
	const ms = Date.parse(resetsAt);
	return Number.isFinite(ms) ? ms : null;
}

const isFiniteNumber = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v);

function pollObservation(view: UsageView): Observation {
	return {
		observedAtMs: view.pollObservedAtMs,
		channel: "poll",
		cadenceMs: view.pollCadenceMs,
	};
}

/** A `merged` axis is the header's when it is newer than the poll. */
function axisObservation(axis: UsageAxisView, view: UsageView): Observation {
	const header =
		axis.source === "header" ||
		(axis.source === "merged" && axis.observedAtMs !== view.pollObservedAtMs);
	return {
		observedAtMs: axis.observedAtMs,
		channel: header ? "header" : "poll",
		cadenceMs: axis.cadenceMs,
	};
}

function headerCapableAxis(
	axis: "five_hour" | "weekly",
	window: { utilization: number; resetMs: number | null } | null,
	axisView: UsageAxisView,
	view: UsageView,
): Item {
	const at = axisObservation(axisView, view);
	if (window === null) return unknown(axis, at.channel);
	return reading(axis, window.utilization, window.resetMs, at);
}

/** One reported scoped window, read on its own: siblings never merge. */
function scopedItem(entry: ScopedWeeklyEntry, at: Observation): Item {
	const item =
		entry.state === "reading" && entry.percent !== null
			? reading("weekly_scoped", entry.percent, entry.resetsAtMs, at)
			: entry.state === "idle"
				? reading("weekly_scoped", 0, null, at)
				: unknown("weekly_scoped", "poll");
	return { ...item, family: entry.family };
}

function anthropicEvidence(view: UsageView, now: number): Item[] {
	const data = view.data as AnthropicUsageData;
	const normalized = normalizeAnthropicUsage(data, now);
	const poll = pollObservation(view);
	const items: Item[] = [
		reportsNoSessionWindow(data)
			? observedAbsent("five_hour", axisObservation(view.fiveHour, view))
			: headerCapableAxis("five_hour", normalized.session, view.fiveHour, view),
		headerCapableAxis("weekly", normalized.weeklyAll, view.sevenDay, view),
	];

	// JSON null or no key: not reported. Any other value is a reported window,
	// unknown unless it carries a finite utilization.
	const oauth = (data as UsageData).seven_day_oauth_apps;
	if (oauth !== null && oauth !== undefined) {
		const utilization = (oauth as { utilization?: unknown }).utilization;
		items.push(
			isFiniteNumber(utilization)
				? reading(
						"weekly_oauth_apps",
						utilization,
						parseResetMs(oauth.resets_at),
						poll,
					)
				: unknown("weekly_oauth_apps", "poll"),
		);
	}

	for (const entry of normalized.weeklyScopedEntries)
		items.push(scopedItem(entry, poll));
	return items;
}

/**
 * Codex has no 5h window. Its weekly window with no reset is the placeholder
 * `parseCodexUsageHeaders` fills in when a response carried no weekly line,
 * so it is unknown rather than 0%.
 */
function codexEvidence(view: UsageView): Item[] {
	const week = (view.data as UsageData).seven_day;
	const resetAtMs = parseResetMs(week?.resets_at);
	const weekly =
		week && isFiniteNumber(week.utilization) && resetAtMs !== null
			? reading("weekly", week.utilization, resetAtMs, pollObservation(view))
			: unknown("weekly", "poll");
	return [structurallyAbsent("five_hour"), weekly];
}

/** Null is a quota the account does not have; a missing key is no answer. */
function zaiAxis(
	axis: "five_hour" | "weekly",
	window: ZaiUsageWindow | null | undefined,
	at: Observation,
): Item {
	if (window === undefined) return unknown(axis, "poll");
	if (window === null) return observedAbsent(axis, at);
	if (!isFiniteNumber(window.percentage)) return unknown(axis, "poll");
	const resetAtMs = isFiniteNumber(window.resetAt) ? window.resetAt : null;
	return reading(axis, window.percentage, resetAtMs, at);
}

function zaiEvidence(view: UsageView): Item[] {
	const data = view.data as ZaiUsageData;
	const poll = pollObservation(view);
	return [
		zaiAxis("five_hour", data.tokens_limit, poll),
		zaiAxis("weekly", data.tokens_limit_weekly, poll),
	];
}

/** One weekly pool and no session window. */
function grokEvidence(view: UsageView): Item[] {
	const data = view.data as GrokSubscriptionUsageData;
	const util = data.weeklyUtilization;
	const resetAtMs = isFiniteNumber(data.weeklyResetAt)
		? data.weeklyResetAt
		: null;
	return [
		structurallyAbsent("five_hour"),
		isFiniteNumber(util)
			? {
					axis: "weekly",
					state: "observed",
					utilization: util,
					resetAtMs,
					...pollObservation(view),
				}
			: unknown("weekly", "poll"),
	];
}

/** What a provider can say before any reading arrives. */
function skeleton(provider: string): Item[] {
	switch (provider) {
		case "anthropic":
		case "zai":
			return [unknown("five_hour", "poll"), unknown("weekly", "poll")];
		case "codex":
		case "grok-subscription":
			return [structurallyAbsent("five_hour"), unknown("weekly", "poll")];
		default:
			return [];
	}
}

/**
 * Ceiling evidence for one account. A provider with no usage evidence path
 * yields none; every other one yields at least its 5h and weekly axes.
 */
export function buildUsageCeilingEvidence(
	input: UsageCeilingEvidenceInput,
): UsageAxisEvidence[] {
	const { provider, view, now, freshForMs } = input;
	let items: Item[];
	if (view === null) items = skeleton(provider);
	else if (provider === "anthropic") items = anthropicEvidence(view, now);
	else if (provider === "codex") items = codexEvidence(view);
	else if (provider === "zai") items = zaiEvidence(view);
	else if (provider === "grok-subscription") items = grokEvidence(view);
	else items = [];
	return items.map(({ cadenceMs, ...item }) => ({
		...item,
		freshForMs:
			cadenceMs === null
				? freshForMs
				: usageCeilingFreshnessBoundMs(provider, cadenceMs, cadenceMs),
	}));
}

/**
 * {@link buildUsageCeilingEvidence} over the cache. The view is read back to
 * the UI horizon, never less than `freshForMs`, so header readings newer than
 * an expired poll still count; how long the cache keeps an entry is not
 * changed by it. Each observation then ages by its own bound, so poll-only
 * windows of that expired poll come out unknown.
 */
export function readUsageCeilingEvidence(
	cache: UsageViewSource,
	accountId: string,
	provider: string,
	now: number,
	freshForMs: number,
): UsageAxisEvidence[] {
	return buildUsageCeilingEvidence({
		provider,
		view: cache.peekUsageView(
			accountId,
			provider,
			now,
			Math.max(freshForMs, UI_STALE_HORIZON_MS),
		),
		now,
		freshForMs,
	});
}

/** The slice of an account row that decides its usage evidence path. */
export interface UsageCeilingAccount {
	provider: string | null;
	access_token?: string | null;
	refresh_token?: string | null;
	api_key?: string | null;
	custom_endpoint?: string | null;
}

/**
 * Whether anything polls this account's usage: an Anthropic or Grok OAuth
 * account, a Z.ai account with a key, or a Codex account on the ChatGPT
 * backend (the free usage read exists nowhere else).
 */
export function hasUsageCeilingEvidencePath(
	account: UsageCeilingAccount,
): boolean {
	const oauth = Boolean(account.access_token || account.refresh_token);
	switch (account.provider ?? "anthropic") {
		case "anthropic":
		case "grok-subscription":
			return oauth;
		case "codex":
			return oauth && targetsChatGptCodexBackend(account);
		case "zai":
			return Boolean(account.api_key);
		default:
			return false;
	}
}

/**
 * Which ceilings the account can enforce: none without an evidence path,
 * otherwise every axis its evidence does not verifiably lack.
 */
export function usageCeilingCapabilities(
	account: UsageCeilingAccount,
	evidence: readonly UsageAxisEvidence[],
): UsageCeilingCapabilities {
	if (!hasUsageCeilingEvidencePath(account))
		return { fiveHour: false, weekly: false, usageTracked: false };
	const lacks = (axis: UsageCeilingAxis) =>
		evidence.some((e) => e.axis === axis && e.state === "absent_verified");
	return {
		fiveHour: !lacks("five_hour"),
		weekly: !lacks("weekly"),
		usageTracked: true,
	};
}

/**
 * The windows only a usage poll observes, per provider. Anthropic's 5h and
 * weekly also arrive on every response's headers, and Codex's weekly on its
 * own responses, so neither needs a faster poll to stay current while busy.
 */
const POLL_ONLY_AXES: Record<string, ReadonlySet<UsageCeilingAxis>> = {
	anthropic: new Set(["weekly_oauth_apps", "weekly_scoped"]),
	zai: new Set(["five_hour", "weekly"]),
	"grok-subscription": new Set(["weekly"]),
};

/** Whether a ceilinged poll-only window is close enough to poll actively. */
export function prefersActiveUsagePoll(
	provider: string,
	evidence: readonly UsageAxisEvidence[],
	ceilings: UsageCeilings,
): boolean {
	const axes = POLL_ONLY_AXES[provider];
	return axes !== undefined && isNearUsageCeiling(evidence, ceilings, axes);
}

/**
 * `PollingPolicy.prefersActiveCadence` for one account: whether its cached
 * reading, however old, puts a ceilinged poll-only window near its ceiling.
 */
export function usageCeilingPollPrefersActive(
	cache: UsageViewSource,
	accountId: string,
	provider: string,
	ceilings: UsageCeilings,
	now: number,
): boolean {
	if (!hasUsageCeiling(ceilings)) return false;
	const evidence = buildUsageCeilingEvidence({
		provider,
		view: cache.peekUsageView(accountId, provider, now, UI_STALE_HORIZON_MS),
		now,
		freshForMs: UI_STALE_HORIZON_MS,
	});
	return prefersActiveUsagePoll(provider, evidence, ceilings);
}
