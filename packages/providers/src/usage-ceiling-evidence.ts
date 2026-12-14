/**
 * The usage cache, read as the provider-neutral evidence
 * `evaluateUsageCeilings` judges ceilings on.
 *
 * Every reading is timed by when the provider observed it, never by when it
 * was cached, so an untimed (recovered) reading and an idle-trusted poll both
 * come out as unknown: the account's owner may have used it since.
 */
import {
	hasUsageCeiling,
	isNearUsageCeiling,
	type ModelFamily,
	type NormalizedUsageWindow,
	normalizeAnthropicUsage,
	reportsNoSessionWindow,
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
import {
	UI_STALE_HORIZON_MS,
	type UsageData,
	type UsageWindow,
} from "./usage-fetcher";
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
	/** See {@link usageCeilingFreshnessBoundMs}. */
	freshForMs: number;
}

type Item = Omit<UsageAxisEvidence, "freshForMs">;

function unknown(axis: UsageCeilingAxis, channel: UsageEvidenceChannel): Item {
	return {
		axis,
		state: "unknown",
		utilization: null,
		resetAtMs: null,
		observedAtMs: null,
		channel,
	};
}

function absent(axis: UsageCeilingAxis, observedAtMs: number | null): Item {
	return {
		axis,
		state: "absent_verified",
		utilization: null,
		resetAtMs: null,
		observedAtMs,
		channel: "poll",
	};
}

/** `{utilization: 0, resets_at: null}` is a window with nothing spent yet. */
function reading(
	axis: UsageCeilingAxis,
	utilization: number,
	resetAtMs: number | null,
	observedAtMs: number | null,
	channel: UsageEvidenceChannel,
): Item {
	if (utilization === 0 && resetAtMs === null)
		return {
			axis,
			state: "idle",
			utilization: 0,
			resetAtMs,
			observedAtMs,
			channel,
		};
	return {
		axis,
		state: "observed",
		utilization,
		resetAtMs,
		observedAtMs,
		channel,
	};
}

function parseResetMs(resetsAt: string | null | undefined): number | null {
	if (!resetsAt) return null;
	const ms = Date.parse(resetsAt);
	return Number.isFinite(ms) ? ms : null;
}

/** A `merged` axis is the header's when it is newer than the poll. */
function channelOf(axis: UsageAxisView, view: UsageView): UsageEvidenceChannel {
	if (axis.source === "header") return "header";
	if (axis.source === "merged" && axis.observedAtMs !== view.pollObservedAtMs)
		return "header";
	return "poll";
}

function headerCapableAxis(
	axis: "five_hour" | "weekly",
	window: NormalizedUsageWindow | null,
	axisView: UsageAxisView,
	view: UsageView,
): Item {
	const channel = channelOf(axisView, view);
	if (window === null) return unknown(axis, channel);
	return reading(
		axis,
		window.utilization,
		window.resetMs,
		axisView.observedAtMs,
		channel,
	);
}

function anthropicEvidence(view: UsageView, now: number): Item[] {
	const data = view.data as AnthropicUsageData;
	const normalized = normalizeAnthropicUsage(data, now);
	const pollAt = view.pollObservedAtMs;
	const items: Item[] = [
		reportsNoSessionWindow(data)
			? absent("five_hour", view.fiveHour.observedAtMs)
			: headerCapableAxis("five_hour", normalized.session, view.fiveHour, view),
		headerCapableAxis("weekly", normalized.weeklyAll, view.sevenDay, view),
	];

	const oauth = (data as UsageData).seven_day_oauth_apps as
		| UsageWindow
		| null
		| undefined;
	if (oauth && typeof oauth.utilization === "number") {
		items.push(
			Number.isFinite(oauth.utilization)
				? reading(
						"weekly_oauth_apps",
						oauth.utilization,
						parseResetMs(oauth.resets_at),
						pollAt,
						"poll",
					)
				: unknown("weekly_oauth_apps", "poll"),
		);
	}

	for (const family of normalized.weeklyScopedPresent) {
		const scoped = scopedFamilyEvidence(family, normalized, pollAt);
		items.push({ ...scoped, family });
	}
	return items;
}

/**
 * A family's scoped weekly window: the highest usable reading, else the idle
 * form, else unknown. The normalizer drops a reading it cannot use (elapsed
 * reset, non-finite percent), so a present family without one is a window
 * that exists and cannot be read, never "no limit".
 */
function scopedFamilyEvidence(
	family: ModelFamily,
	normalized: ReturnType<typeof normalizeAnthropicUsage>,
	pollAt: number | null,
): Item {
	let highest: { percent: number; resetsAtMs: number } | null = null;
	for (const limit of normalized.weeklyScoped) {
		if (limit.family !== family) continue;
		if (highest === null || limit.percent > highest.percent) highest = limit;
	}
	if (highest !== null)
		return {
			axis: "weekly_scoped",
			state: "observed",
			utilization: highest.percent,
			resetAtMs: highest.resetsAtMs,
			observedAtMs: pollAt,
			channel: "poll",
		};
	if (normalized.weeklyScopedIdle.includes(family))
		return {
			axis: "weekly_scoped",
			state: "idle",
			utilization: 0,
			resetAtMs: null,
			observedAtMs: pollAt,
			channel: "poll",
		};
	return unknown("weekly_scoped", "poll");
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
		week &&
		typeof week.utilization === "number" &&
		Number.isFinite(week.utilization) &&
		resetAtMs !== null
			? reading(
					"weekly",
					week.utilization,
					resetAtMs,
					view.pollObservedAtMs,
					"poll",
				)
			: unknown("weekly", "poll");
	return [absent("five_hour", null), weekly];
}

/** Null is a quota the account does not have; a missing key is no answer. */
function zaiAxis(
	axis: "five_hour" | "weekly",
	window: ZaiUsageWindow | null | undefined,
	observedAtMs: number | null,
): Item {
	if (window === undefined) return unknown(axis, "poll");
	if (window === null) return absent(axis, observedAtMs);
	if (!Number.isFinite(window.percentage)) return unknown(axis, "poll");
	const resetAtMs =
		window.resetAt !== null && Number.isFinite(window.resetAt)
			? window.resetAt
			: null;
	return reading(axis, window.percentage, resetAtMs, observedAtMs, "poll");
}

function zaiEvidence(view: UsageView): Item[] {
	const data = view.data as ZaiUsageData;
	return [
		zaiAxis("five_hour", data.tokens_limit, view.pollObservedAtMs),
		zaiAxis("weekly", data.tokens_limit_weekly, view.pollObservedAtMs),
	];
}

/** One weekly pool and no session window. */
function grokEvidence(view: UsageView): Item[] {
	const data = view.data as GrokSubscriptionUsageData;
	const util = data.weeklyUtilization;
	const resetAtMs = Number.isFinite(data.weeklyResetAt)
		? data.weeklyResetAt
		: null;
	return [
		absent("five_hour", null),
		util !== null && Number.isFinite(util)
			? {
					axis: "weekly",
					state: "observed",
					utilization: util,
					resetAtMs,
					observedAtMs: view.pollObservedAtMs,
					channel: "poll",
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
			return [absent("five_hour", null), unknown("weekly", "poll")];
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
	return items.map((item) => ({ ...item, freshForMs }));
}

/**
 * {@link buildUsageCeilingEvidence} over the cache. The view is read with the
 * freshness bound as its horizon: a poll written longer ago than the bound
 * reads as no reading, header windows included.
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
		view: cache.peekUsageView(accountId, provider, now, freshForMs),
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
		return { fiveHour: false, weekly: false };
	const lacks = (axis: UsageCeilingAxis) =>
		evidence.some((e) => e.axis === axis && e.state === "absent_verified");
	return { fiveHour: !lacks("five_hour"), weekly: !lacks("weekly") };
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
