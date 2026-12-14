/**
 * Per-account usage ceilings, enforced: {@link resolveUsageCeiling} is the one
 * answer to whether an account is held, for routing and for every surface
 * that has to agree with it. The policy is `evaluateUsageCeilings` (core);
 * this module supplies the account's evidence, each reading bound by the
 * cadence it was polled at.
 */
import {
	capacityToUsageCeilings,
	evaluateUsageCeilings,
	getModelFamily,
	hasUsageCeiling,
	type ModelFamily,
	poolUsageCeilingRecoveryAtMs,
	type UsageAxisEvidence,
	type UsageCeilingBlocker,
	type UsageCeilingEvaluation,
	usageCeilingForAxis,
	usageCeilingHeadroom,
} from "@clankermux/core";
import {
	readUsageCeilingEvidence,
	usageCache,
	usageCeilingFreshnessBoundMs,
} from "@clankermux/providers";
import {
	type Account,
	type CapacitySignal,
	type RoutingCapacity,
	type UsageCeilings,
	usageCeilingsOf,
} from "@clankermux/types";
import {
	ceilRetryAfterSeconds,
	clampRetryAfterSeconds,
	DEFAULT_RECHECK_RETRY_AFTER_SECONDS,
} from "./retry-after";

/** The `usage_poll_interval_ms` default, for a process that registered no source. */
const DEFAULT_ACTIVE_POLL_INTERVAL_MS = 90_000;

/** Label of the ceiling terminal and of a refused attempt's routing row. */
export const USAGE_CEILING_LABEL = "usage_ceiling";

/** `x-clankermux-pool-status` of the ceiling 429, which every wire carries. */
export const USAGE_CEILING_POOL_STATUS = "usage-ceiling";

/**
 * The configured active poll interval, which bounds a reading the usage cache
 * holds no cadence for. Every other reading's cadence travels with it.
 */
export interface UsageCeilingCadenceSource {
	activeIntervalMs(): number;
}

let cadenceSource: UsageCeilingCadenceSource | null = null;

export function setUsageCeilingCadenceSource(
	source: UsageCeilingCadenceSource | null,
): void {
	cadenceSource = source;
}

/** The slice of an account the resolver reads. */
export type UsageCeilingAccount = Pick<
	Account,
	"id" | "provider" | "usage_ceiling_5h_pct" | "usage_ceiling_weekly_pct"
>;

/**
 * How long a reading of this account counts toward its ceiling when the
 * cache recorded no cadence with it: the active cadence's bound, the
 * strictest. A reading with a recorded cadence is bound by that cadence
 * (`buildUsageCeilingEvidence`).
 */
export function usageCeilingFreshForMs(
	account: Pick<Account, "id" | "provider">,
): number {
	return usageCeilingFreshnessBoundMs(
		account.provider || "anthropic",
		null,
		cadenceSource?.activeIntervalMs() ?? DEFAULT_ACTIVE_POLL_INTERVAL_MS,
	);
}

/** A ceiling on a provider nothing reads usage for is never satisfied. */
function noEvidence(
	ceilings: UsageCeilings,
	freshForMs: number,
): UsageAxisEvidence[] {
	const axes = [
		...(ceilings.fiveHourPct !== null ? (["five_hour"] as const) : []),
		...(ceilings.weeklyPct !== null ? (["weekly"] as const) : []),
	];
	return axes.map((axis) => ({
		axis,
		state: "unknown",
		utilization: null,
		resetAtMs: null,
		observedAtMs: null,
		channel: "poll",
		freshForMs,
	}));
}

/**
 * The account's ceiling evaluation for a request of `requestFamily`, or null
 * when the account has no ceiling. Without a family only account-wide
 * blockers refuse; `blockers` lists the scoped ones either way.
 */
export function resolveUsageCeiling(
	account: UsageCeilingAccount,
	requestFamily: ModelFamily | null,
	now: number = Date.now(),
): UsageCeilingEvaluation | null {
	const ceilings = usageCeilingsOf(account);
	if (!hasUsageCeiling(ceilings)) return null;
	return evaluateUsageCeilings(
		ceilingEvidence(account, ceilings, now),
		ceilings,
		now,
		requestFamily,
	);
}

/**
 * The evidence routing judges the account's ceilings on, or empty when the
 * account has no ceiling.
 */
export function usageCeilingEvidence(
	account: UsageCeilingAccount,
	now: number = Date.now(),
): UsageAxisEvidence[] {
	const ceilings = usageCeilingsOf(account);
	return hasUsageCeiling(ceilings)
		? ceilingEvidence(account, ceilings, now)
		: [];
}

/** The account's ceiling evidence, unknown on every ceilinged axis without a path. */
function ceilingEvidence(
	account: UsageCeilingAccount,
	ceilings: UsageCeilings,
	now: number,
): UsageAxisEvidence[] {
	const freshForMs = usageCeilingFreshForMs(account);
	const evidence = readUsageCeilingEvidence(
		usageCache,
		account.id,
		account.provider || "anthropic",
		now,
		freshForMs,
	);
	return evidence.length > 0 ? evidence : noEvidence(ceilings, freshForMs);
}

/**
 * `signal` with the account's ceilinged windows measured to their ceilings,
 * and whether a ceiling holds the account from every request, judged on the
 * same evidence. Capacity consumers (ranking, the liveness and family
 * reserves) read this rather than the raw signal.
 */
export function usageCeilingRoutingCapacity(
	account: UsageCeilingAccount,
	signal: CapacitySignal | null,
	now: number = Date.now(),
): RoutingCapacity {
	const ceilings = usageCeilingsOf(account);
	if (!hasUsageCeiling(ceilings)) return { signal, ceilingHold: null };
	const evidence = ceilingEvidence(account, ceilings, now);
	const evaluation = evaluateUsageCeilings(evidence, ceilings, now, null);
	return {
		signal:
			signal &&
			capacityToUsageCeilings(
				signal,
				usageCeilingHeadroom(evidence, ceilings, now),
			),
		ceilingHold: evaluation.eligible
			? null
			: { recoveryAtMs: evaluation.recoveryAtMs },
	};
}

/**
 * Whether the ceiling refuses `account` a request of `requestFamily` now.
 * Without a family only account-wide windows hold it.
 */
export function isHeldAtUsageCeiling(
	account: UsageCeilingAccount,
	requestFamily: ModelFamily | null = null,
	now: number = Date.now(),
): boolean {
	const ceiling = resolveUsageCeiling(account, requestFamily, now);
	return ceiling !== null && !ceiling.eligible;
}

/** Whether `response` is the proxy's own ceiling 429: nothing was sent. */
export function isUsageCeilingResponse(response: Response): boolean {
	return (
		response.status === 429 &&
		response.headers.get("x-clankermux-pool-status") ===
			USAGE_CEILING_POOL_STATUS
	);
}

/** The family whose scoped ceiling a request for `model` is judged against. */
export function usageCeilingRequestFamily(
	model: string | null | undefined,
): ModelFamily | null {
	return model ? getModelFamily(model) : null;
}

/**
 * Thrown by `sendAuthorizedRequest` when the account reached its ceiling
 * after it was selected. Nothing was sent; the attempt fails over.
 */
export class UsageCeilingError extends Error {
	constructor(
		readonly blockers: UsageCeilingBlocker[],
		readonly recoveryAtMs: number | null,
		/** The ceilings as the send read them, which selection may not have. */
		readonly ceilings: UsageCeilings,
	) {
		super(
			`Account is held at its usage ceiling (${blockers
				.map(describeBlocker)
				.join(", ")})`,
		);
		this.name = "UsageCeilingError";
	}
}

/** An account the ceiling held back from this request, and why. */
export interface UsageCeilingExcludedAccount {
	account: Account;
	/** The blockers that refused this request. */
	blockers: UsageCeilingBlocker[];
	/** When every one of them clears; null when any is undated. */
	recoveryAtMs: number | null;
	/** The ceilings the blockers were judged against. */
	ceilings: UsageCeilings;
}

function axisLabel(blocker: UsageCeilingBlocker): string {
	switch (blocker.axis) {
		case "five_hour":
			return "5h";
		case "weekly":
			return "weekly";
		case "weekly_oauth_apps":
			return "OAuth-apps weekly";
		case "weekly_scoped":
			return `${blocker.family ?? "model"} weekly`;
	}
}

function describeBlocker(blocker: UsageCeilingBlocker): string {
	return blocker.reason === "usage_unknown"
		? `${axisLabel(blocker)} usage unknown`
		: `${axisLabel(blocker)} at ${blocker.utilization}%`;
}

const iso = (ms: number | null) =>
	ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null;

const sameBlocker = (a: UsageCeilingBlocker, b: UsageCeilingBlocker) =>
	a.axis === b.axis &&
	a.family === b.family &&
	a.reason === b.reason &&
	a.utilization === b.utilization &&
	a.resetAtMs === b.resetAtMs;

/**
 * One entry per account for the 429's body. An account held for two of an
 * alias's families is two alternatives, and recovers once either does: held
 * for Fable until the 18th and for Sonnet until the 16th, it shows the 16th,
 * with its account-wide blockers listed once. Scoped blockers are separate
 * windows even within one family (Fable and Mythos both count as Fable), so
 * each stays listed.
 */
function presentByAccount(
	excluded: readonly UsageCeilingExcludedAccount[],
): UsageCeilingExcludedAccount[] {
	const byAccount = new Map<string, UsageCeilingExcludedAccount>();
	for (const entry of excluded) {
		const seen = byAccount.get(entry.account.id);
		if (!seen) {
			byAccount.set(entry.account.id, { ...entry });
			continue;
		}
		const blockers = [...seen.blockers];
		for (const blocker of entry.blockers) {
			const listed =
				blocker.axis === "weekly_scoped"
					? seen.blockers.some((b) => sameBlocker(b, blocker))
					: blockers.some((b) => b.axis === blocker.axis);
			if (!listed) blockers.push(blocker);
		}
		byAccount.set(entry.account.id, {
			...entry,
			blockers,
			recoveryAtMs: poolUsageCeilingRecoveryAtMs([
				seen.recoveryAtMs,
				entry.recoveryAtMs,
			]),
		});
	}
	return [...byAccount.values()];
}

/**
 * The 429 a request gets when every candidate it could use is held at its
 * usage ceiling. `Retry-After` is the earliest dated account recovery,
 * clamped to a re-check interval, or the default re-check when no blocker is
 * dated (usage unknown); `earliest_known_reset_at` carries that recovery
 * itself.
 */
export function createUsageCeilingResponse(
	excluded: readonly UsageCeilingExcludedAccount[],
	requestModel: string | null,
	now: number,
): Response {
	const earliest = poolUsageCeilingRecoveryAtMs(
		excluded.map((e) =>
			e.recoveryAtMs !== null && e.recoveryAtMs > now ? e.recoveryAtMs : null,
		),
	);
	const retryAfterSeconds =
		earliest !== null
			? clampRetryAfterSeconds(ceilRetryAfterSeconds(earliest, now))
			: DEFAULT_RECHECK_RETRY_AFTER_SECONDS;
	const accounts = presentByAccount(excluded);
	const names = accounts
		.map(
			(e) =>
				`${e.account.name} (${e.blockers.map(describeBlocker).join(", ")})`,
		)
		.join("; ");
	const message =
		`Every account that could serve this request is held at the usage ceiling ` +
		`its owner set: ${names}.` +
		(earliest !== null
			? ` Earliest recovery at ${iso(earliest)}.`
			: " No recovery time is known until usage is observed again.");
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "rate_limit_error",
				message,
				request_model: requestModel,
				earliest_known_reset_at: iso(earliest),
				excluded_accounts: accounts.map((e) => {
					return {
						name: e.account.name,
						recovers_at: iso(e.recoveryAtMs),
						blockers: e.blockers.map((b) => ({
							reason: b.reason,
							axis: b.axis,
							family: b.family ?? null,
							ceiling_pct: usageCeilingForAxis(b.axis, e.ceilings),
							utilization_pct: b.utilization,
							resets_at: iso(b.resetAtMs),
						})),
					};
				}),
			},
		}),
		{
			status: 429,
			headers: {
				"Content-Type": "application/json",
				"Retry-After": String(retryAfterSeconds),
				"x-clankermux-pool-status": USAGE_CEILING_POOL_STATUS,
			},
		},
	);
}
