import type { CapacitySignal, UsageCeilings } from "@clankermux/types";
import type { ModelFamily } from "./model-mappings";

/**
 * Per-account usage ceilings, evaluated over provider-neutral evidence.
 *
 * A ceiling holds an account back from new work once a window's observed
 * utilization reaches it. The evaluation fails closed: a ceilinged window whose
 * reading is missing, stale or past its reset blocks as `usage_unknown`, since
 * the owner's own use of the account is invisible between observations.
 *
 * Providers build {@link UsageAxisEvidence} from whatever they cache; nothing
 * here knows a payload shape.
 */

export type UsageCeilingAxis =
	| "five_hour"
	| "weekly"
	| "weekly_oauth_apps"
	| "weekly_scoped";

/**
 * - `observed`: a reading with a utilization.
 * - `idle`: the provider states the window exists with nothing spent (0%).
 * - `absent_verified`: the account has no such window, either because the
 *   provider never has it (`structural`) or because a reading said so.
 * - `unknown`: no usable reading.
 */
export type UsageEvidenceState =
	| "observed"
	| "idle"
	| "absent_verified"
	| "unknown";

export type UsageEvidenceChannel = "header" | "poll";

export interface UsageAxisEvidence {
	axis: UsageCeilingAxis;
	/** Set on `weekly_scoped` only. */
	family?: ModelFamily;
	state: UsageEvidenceState;
	/** Percent 0..100; 0 when `idle`; null when there is no reading. */
	utilization: number | null;
	resetAtMs: number | null;
	/**
	 * When the provider reported the reading, never when it was cached. Null
	 * when nobody can say, which makes an `observed` or `idle` axis unknown.
	 */
	observedAtMs: number | null;
	channel: UsageEvidenceChannel;
	/** How long after `observedAtMs` the reading still counts. */
	freshForMs: number;
	/**
	 * On `absent_verified` only: the provider has no such window for any
	 * account (Codex 5h), so no observation backs it and it never ages. An
	 * absence a reading reported (Anthropic Ultra 5h, a Z.ai quota listed as
	 * null) ages like any reading.
	 */
	structural?: true;
}

export type UsageCeilingBlockReason = "at_ceiling" | "usage_unknown";

export interface UsageCeilingBlocker {
	axis: UsageCeilingAxis;
	family?: ModelFamily;
	reason: UsageCeilingBlockReason;
	/** The reading that reached the ceiling; null for `usage_unknown`. */
	utilization: number | null;
	/** When the window resets; null when undated, always for `usage_unknown`. */
	resetAtMs: number | null;
}

export interface UsageCeilingEvaluation {
	/** Every blocker on the account, scoped families included. */
	blockers: UsageCeilingBlocker[];
	/** The blockers that refuse the request: account-wide plus its family's. */
	requestBlockers: UsageCeilingBlocker[];
	eligible: boolean;
	/** {@link usageCeilingRecoveryAtMs} of `requestBlockers`. */
	recoveryAtMs: number | null;
}

/** How close to its ceiling a poll-only window must be to poll actively. */
export const USAGE_CEILING_NEAR_MARGIN_PCT = 5;

export function hasUsageCeiling(ceilings: UsageCeilings): boolean {
	return ceilings.fiveHourPct !== null || ceilings.weeklyPct !== null;
}

/** The ceiling that applies to `axis`; the weekly one covers every weekly axis. */
export function usageCeilingForAxis(
	axis: UsageCeilingAxis,
	ceilings: UsageCeilings,
): number | null {
	return axis === "five_hour" ? ceilings.fiveHourPct : ceilings.weeklyPct;
}

/** Whether a blocker on `axis` refuses every request, whatever its family. */
export function isAccountWideUsageCeilingAxis(axis: UsageCeilingAxis): boolean {
	return axis !== "weekly_scoped";
}

/**
 * The state the evidence supports at `now`: `observed`, `idle` and an
 * observed (not `structural`) absence turn `unknown` without an observation
 * time or past `freshForMs`; a reading also once the window's reset has
 * passed (it describes a window that is gone).
 */
export function effectiveUsageEvidenceState(
	evidence: UsageAxisEvidence,
	now: number,
): UsageEvidenceState {
	const { state } = evidence;
	if (state === "unknown") return state;
	if (state === "absent_verified" && evidence.structural) return state;
	if (evidence.observedAtMs === null) return "unknown";
	if (now - evidence.observedAtMs > evidence.freshForMs) return "unknown";
	if (state === "absent_verified") return state;
	if (state === "observed" && evidence.utilization === null) return "unknown";
	if (evidence.resetAtMs !== null && evidence.resetAtMs <= now)
		return "unknown";
	return state;
}

function readingOf(evidence: UsageAxisEvidence): number {
	return evidence.state === "idle" ? 0 : (evidence.utilization ?? 0);
}

/**
 * Every window at or over its ceiling, or ceilinged without usable evidence.
 * `requestFamily` selects which scoped blockers refuse the request; without
 * one, only account-wide blockers do.
 */
export function evaluateUsageCeilings(
	evidence: readonly UsageAxisEvidence[],
	ceilings: UsageCeilings,
	now: number,
	requestFamily?: ModelFamily | null,
): UsageCeilingEvaluation {
	const blockers: UsageCeilingBlocker[] = [];
	for (const item of evidence) {
		const ceiling = usageCeilingForAxis(item.axis, ceilings);
		if (ceiling === null) continue;
		const state = effectiveUsageEvidenceState(item, now);
		if (state === "absent_verified") continue;
		const scope = item.family !== undefined ? { family: item.family } : {};
		if (state === "unknown") {
			blockers.push({
				axis: item.axis,
				...scope,
				reason: "usage_unknown",
				utilization: null,
				resetAtMs: null,
			});
			continue;
		}
		const utilization = readingOf(item);
		if (utilization < ceiling) continue;
		blockers.push({
			axis: item.axis,
			...scope,
			reason: "at_ceiling",
			utilization,
			resetAtMs: item.resetAtMs,
		});
	}
	const requestBlockers = usageCeilingRequestBlockers(blockers, requestFamily);
	return {
		blockers,
		requestBlockers,
		eligible: requestBlockers.length === 0,
		recoveryAtMs: usageCeilingRecoveryAtMs(requestBlockers),
	};
}

/** The blockers that refuse a request for `requestFamily`. */
export function usageCeilingRequestBlockers(
	blockers: readonly UsageCeilingBlocker[],
	requestFamily?: ModelFamily | null,
): UsageCeilingBlocker[] {
	return blockers.filter(
		(blocker) =>
			isAccountWideUsageCeilingAxis(blocker.axis) ||
			(requestFamily != null && blocker.family === requestFamily),
	);
}

/**
 * When the account can serve again: the latest reset among the blockers, since
 * every one of them must clear. Null when there are no blockers or any of them
 * is undated, because then nothing says when the account recovers.
 */
export function usageCeilingRecoveryAtMs(
	blockers: readonly UsageCeilingBlocker[],
): number | null {
	let latest: number | null = null;
	for (const blocker of blockers) {
		if (blocker.resetAtMs === null) return null;
		latest =
			latest === null ? blocker.resetAtMs : Math.max(latest, blocker.resetAtMs);
	}
	return latest;
}

/** The earliest account recovery in a pool; null when none is dated. */
export function poolUsageCeilingRecoveryAtMs(
	recoveries: readonly (number | null)[],
): number | null {
	let earliest: number | null = null;
	for (const at of recoveries) {
		if (at === null) continue;
		earliest = earliest === null ? at : Math.min(earliest, at);
	}
	return earliest;
}

export interface UsageCeilingAxisHeadroom {
	axis: UsageCeilingAxis;
	family?: ModelFamily;
	/** The ceiling, or 100 for a window without one. */
	limitPct: number;
	/** Points left before `limitPct`, never negative; null when unknown. */
	headroomPct: number | null;
	resetAtMs: number | null;
}

/**
 * Headroom per window measured to its ceiling instead of to 100%, for
 * capacity consumers. Windows the account verifiably lacks are left out.
 */
export function usageCeilingHeadroom(
	evidence: readonly UsageAxisEvidence[],
	ceilings: UsageCeilings,
	now: number,
): UsageCeilingAxisHeadroom[] {
	const out: UsageCeilingAxisHeadroom[] = [];
	for (const item of evidence) {
		const state = effectiveUsageEvidenceState(item, now);
		if (state === "absent_verified") continue;
		const limitPct = usageCeilingForAxis(item.axis, ceilings) ?? 100;
		out.push({
			axis: item.axis,
			...(item.family !== undefined ? { family: item.family } : {}),
			limitPct,
			headroomPct:
				state === "unknown" ? null : Math.max(0, limitPct - readingOf(item)),
			resetAtMs: state === "unknown" ? null : item.resetAtMs,
		});
	}
	return out;
}

/**
 * `signal` with every ceilinged account-wide window measured to its ceiling,
 * for consumers that rank or reserve on headroom. A ceilinged window with no
 * usable reading has none left. Scoped windows are left to the family gates.
 * The signal is returned as is when no ceiling applies.
 *
 * E.g. a weekly ceiling of 60 at 50% leaves `weeklyHeadroom` 10 and raises
 * `bindingUtilization` to 90.
 */
export function capacityToUsageCeilings(
	signal: CapacitySignal,
	headroom: readonly UsageCeilingAxisHeadroom[],
): CapacitySignal {
	let sessionHeadroom = signal.sessionHeadroom;
	let weeklyHeadroom = signal.weeklyHeadroom;
	let ceilinged = false;
	for (const window of headroom) {
		if (window.limitPct >= 100) continue;
		const left = window.headroomPct ?? 0;
		if (window.axis === "five_hour") {
			sessionHeadroom = Math.min(sessionHeadroom, left);
		} else if (
			window.axis === "weekly" ||
			window.axis === "weekly_oauth_apps"
		) {
			weeklyHeadroom = Math.min(weeklyHeadroom, left);
		} else continue;
		ceilinged = true;
	}
	if (!ceilinged) return signal;
	const minHeadroom = Math.min(
		signal.minHeadroom,
		sessionHeadroom,
		weeklyHeadroom,
	);
	return {
		...signal,
		sessionHeadroom,
		weeklyHeadroom,
		minHeadroom,
		bindingUtilization: Math.max(signal.bindingUtilization, 100 - minHeadroom),
	};
}

/**
 * Whether a ceilinged window among `axes` reports a utilization within
 * `marginPct` of its ceiling, or past it. Reads the reported value whatever
 * its age: the question is how soon to look again, and a reading that has
 * gone stale is no reason to look less often.
 */
export function isNearUsageCeiling(
	evidence: readonly UsageAxisEvidence[],
	ceilings: UsageCeilings,
	axes: ReadonlySet<UsageCeilingAxis>,
	marginPct: number = USAGE_CEILING_NEAR_MARGIN_PCT,
): boolean {
	return evidence.some((item) => {
		if (!axes.has(item.axis)) return false;
		const ceiling = usageCeilingForAxis(item.axis, ceilings);
		if (ceiling === null) return false;
		if (item.state === "idle") return ceiling <= marginPct;
		if (item.state !== "observed" || item.utilization === null) return false;
		return item.utilization >= ceiling - marginPct;
	});
}
