// RELATIVE imports, never the "@clankermux/core" barrel — see the note at the
// top of `pool-usage.ts`. A module importing its own package entry is a cycle.

import {
	accountWideWeeklyResetMs,
	type RunwayAccountSource,
	scopedFamilyIdle,
	scopedFamilyPresence,
	scopedFamilyReadings,
	scopedWeeklyWindowKind,
	toRunwayAccountInput,
	toScopedFamilyRunwayInput,
} from "./api-key-runway";
import {
	computeCapacityRunway,
	estimateWindowExhaustion,
	isUnstartedWindow,
	RUNWAY_HORIZON_MS,
	type RunwayAccountInput,
	type RunwayOutcome,
	type RunwayWindowInput,
	runwayPaceHeadroom,
} from "./capacity-runway";
import type { ModelFamily } from "./model-mappings";
import { compareServableClasses, servableClassFor } from "./pool-classes";
import { classifyScopedFamilyEvidence } from "./scoped-family-evidence";
import { windowTargetPct } from "./throttle-utils";

/**
 * "Can I add another agent of THIS kind of work?", answered per workload rather
 * than for the pool as a whole.
 *
 * The pool-level figure on `/public/v1/runway` answers one question well: can
 * the pool's current aggregate workload grow. It cannot answer the question a
 * person actually asks, which names a workload — another GPT agent, another
 * Fable-heavy agent — because two things it does not model stand in the way.
 * It pools every account together, so a Claude account's headroom silently
 * covers for a Codex one that nothing can cover for; and it reads only
 * account-wide quota windows, so a per-model-family limit that is already spent
 * is invisible to it. On the pool this was written against, Fable sat at 100%
 * on two of five Claude accounts while the pool-level figure reported a 32%
 * margin. Both were correct about different questions.
 *
 * TWO DIMENSIONS, and the difference between them is not cosmetic:
 *
 *  - A CLASS row (Claude, GPT) is an exact threshold. The accounts in a class
 *    can genuinely cover for each other, every window they have is varied
 *    together, and the result means the same thing the pool-level figure means.
 *  - A FAMILY row (Fable) is a BOUND, because the exact answer is not derivable
 *    from recorded data. See {@link familyHeadroomBound} for the argument.
 *
 * Rows carry {@link WorkloadHeadroomRow.basis} so nothing downstream can render
 * the second as though it were the first.
 */

/** Whether a row describes a servable class or a scoped model family. */
export type WorkloadDimensionKind = "class" | "family";

/**
 * Whether the row's headroom is the threshold itself or a bound on it.
 *
 * `exact` still carries the grid semantics the probes document: the figure is
 * the first 1% grid step at which the verdict flips, which can sit up to one
 * step past the continuous threshold. `conservative-bound` adds an unknown on
 * top of that, and errs toward advising restraint.
 */
export type HeadroomBasis = "exact" | "conservative-bound";

/** Why a row states no headroom. Never a stand-in for zero. */
export type HeadroomAbsence =
	/**
	 * The probe walked its whole range without the verdict flipping. Which end
	 * of the scale that is depends on the outcome: on a `beyond-horizon` the
	 * pool is robust past the probe cap, on a `runway` no slowdown in range
	 * clears the horizon.
	 */
	| "beyond-probe-range"
	/** `out-now`, `unknown` or `no-accounts`: no projection to vary. */
	| "not-projected"
	/**
	 * A family row whose pool carries a modelled reset-credit bank. The bound
	 * argument needs faster burn to imply a superset of dead time, and credits
	 * break exactly that: a faster pace moves a dead span's start earlier, which
	 * can pull it inside a credit's expiry and REVIVE the window. Dead sets stop
	 * nesting, so neither end of the share range dominates the other and no
	 * single scan bounds the answer.
	 */
	| "bound-broken-by-credits"
	/**
	 * `unknown` because every eligible account is still LEARNING its burn —
	 * inside the first hour of a window, at 0%, or on a window the provider has
	 * not started. Distinct from `beyond-probe-range`, where a probe actually
	 * ran and found nothing: here there was nothing to probe, and the answer
	 * arrives on its own as the accounts accumulate evidence.
	 */
	| "learning-accounts";

/**
 * How well-evidenced the row's STATED OUTCOME is — a different claim from
 * {@link HeadroomBasis}, which says whether the headroom is exact or a bound.
 *
 * `measured` means every window the outcome rests on carries a full-confidence
 * estimate: the account-wide policy of a lifetime estimator selected on
 * held-out backtests, anchored to the reading's observation time, with burn
 * anchors to absorb mid-window gift resets. `structural` means at least one of
 * them does not — typically a scoped family window, which has no prediction and
 * no anchor and so drifts LATER between scans while a reading is stale, but a
 * class row earns it too when its weekly window has no honest observation time.
 * Optimistic drift is the expensive direction, so a row carrying it says so.
 *
 * Scoped to the windows that actually CONTRIBUTE dead time. A window projected
 * never to fill cannot have moved the outcome, and counting it would mark
 * almost every row weak on evidence the answer does not depend on.
 */
export type ProjectionBasis = "measured" | "structural";

/** Separate from long-horizon absence: next-reset advice has an evidence gate. */
export type NextResetHeadroomAbsence = HeadroomAbsence | "structural-evidence";

export interface NextResetGuidance {
	resetsAtMs: number;
	outcome: RunwayOutcome;
	headroom: { pct: number; direction: "margin" | "deficit" } | null;
	headroomAbsence: NextResetHeadroomAbsence | null;
	projectionBasis: ProjectionBasis | null;
}

export interface WorkloadHeadroomRow {
	/** Primary planning interval: until the earliest known weekly recovery. */
	nextReset?: NextResetGuidance | null;
	dimensionKind: WorkloadDimensionKind;
	/** Servable class id, or model family id. Stable join key. */
	dimensionId: string;
	/** What the workload is called on screen — the models, not the vendor. */
	label: string;
	/**
	 * The scan at the MEASURED pace.
	 *
	 * Free of the burn-share unknown on every row, family rows included: at pace
	 * 1 no window is scaled, so the share cannot reach it. That is why the
	 * headroom is a bound on a family row and this is not.
	 *
	 * It is still a LOWER BOUND whenever {@link unreadableAccountIds} or
	 * {@link unopenedAccountIds} is non-empty, for a different reason: an account
	 * the scan could not project from is excluded, and excluding one can only
	 * bring the all-out instant earlier. Read the fields together.
	 */
	outcome: RunwayOutcome;
	headroom: { pct: number; direction: "margin" | "deficit" } | null;
	basis: HeadroomBasis;
	headroomAbsence: HeadroomAbsence | null;
	/**
	 * Null on `unknown` and `no-accounts`: those assert nothing, so there is no
	 * projection whose evidence could be characterised. Never substitute
	 * `measured` there — it is the most reassuring answer to the least
	 * informative scan.
	 */
	projectionBasis: ProjectionBasis | null;
	/**
	 * Accounts considered for this workload, in input order.
	 *
	 * NOT the same as the accounts the scan projected from: an account with no
	 * readable window is counted here and excluded from the pool, and shows up in
	 * {@link unreadableAccountIds}. Publishing only the first number would let a
	 * row claim five accounts of depth behind a projection built on three.
	 *
	 * The projected count is `eligible − unreadable − unopened` HERE, where the
	 * two exclusion lists are disjoint. The public DTO nests unopened inside its
	 * `unreadableAccounts` count instead, so the documented external arithmetic
	 * (`eligibleAccounts − unreadableAccounts`) keeps meaning the same thing for
	 * a widget that has never heard of the new state.
	 */
	eligibleAccountIds: string[];
	/**
	 * Of those, the ones the scan could not project from — no readable window at
	 * all, or (on a family row) no usable scoped reading for this family.
	 *
	 * ABSENCE OF EVIDENCE. The account may or may not have a window here; this
	 * resolution cannot say. {@link unopenedAccountIds} is the other case, where
	 * a payload WAS read and named no window, and the two lists are disjoint.
	 *
	 * Their exclusion can only SHORTEN the runway, so an outcome carrying them is
	 * a lower bound rather than a fabricated number. It is also the reason a
	 * family row's baseline outcome is conservative rather than exact: the burn
	 * share cannot reach a pace-1 scan, but a missing account can.
	 */
	unreadableAccountIds: string[];
	/**
	 * Family rows only (`[]` on class rows): eligible accounts excluded because
	 * they have not used this family in the current weekly window — a live
	 * reading, a future account-wide weekly reset, and no window for the family,
	 * or an idle one (0%, no reset), while a same-class account reports it.
	 *
	 * DISJOINT from {@link unreadableAccountIds}; both are subsets of
	 * {@link eligibleAccountIds}. Excluded from the projection exactly like an
	 * unreadable account, so the row stays an observed lower bound: the account
	 * states no percentage for this family, and inventing 0% would claim a full
	 * week of capacity that no reading supports.
	 *
	 * Distinct because it is EVIDENCE OF ABSENCE (a payload was read and named
	 * no window for the family, or an idle one — 0%, no reset) rather than
	 * absence of evidence. A reader can act
	 * on it — the account is very likely able to serve the family — and cannot
	 * act on "we could not read it".
	 */
	unopenedAccountIds: string[];
	/**
	 * Of those, the ones excluded only because their burn is not measured yet.
	 *
	 * A subset of {@link unreadableAccountIds} (or, on an `unknown` outcome, of
	 * {@link eligibleAccountIds}), and the difference matters to a reader: an
	 * unreadable account may stay unreadable, while these become projectable on
	 * their own as the window accumulates evidence.
	 */
	learningAccountIds: string[];
	/**
	 * Of the eligible ones, those already at or past the target (100%, or the
	 * usage ceiling) on any pooled window, or held at a usage ceiling now.
	 */
	spentAccountIds: string[];
}

/**
 * Accounts that cannot serve this workload right now, over ANY of the windows
 * the row's scan pooled.
 *
 * The union, not one named window: either account-wide window blocks routing,
 * and a family's scoped window blocks it for that family. Testing only the
 * weekly one let an account sitting at 100% of its 5-hour quota be counted as
 * having room — the row's own outcome would read `out-now` beside a spent count
 * of zero.
 */
function spentAccountIds(
	inputs: readonly RunwayAccountInput[],
	outcome: RunwayOutcome,
): string[] {
	// An account whose modelled reset credit the scan CONSUMED is not a hard stop
	// on the window that credit revives. Credits apply to dead spans in ascending
	// start order, and a weekly window reading 100% has a span starting now, so
	// it is the first candidate — a consumed credit is one that revived it.
	//
	// Scoped to the WEEKLY window, because that is the only kind
	// `applyResetCreditsToWeeklyIntervals` touches. Excusing the whole account
	// let a credit consumed for a future weekly exhaustion hide a 5-hour window
	// that is spent right now: the row read `out-now` beside zero spent accounts.
	const credits =
		"assumedResetCredits" in outcome ? (outcome.assumedResetCredits ?? []) : [];
	const consumedFor = new Set(credits.map((credit) => credit.accountId));
	// ONLY the weekly-limit trigger revives at the span's start. The expiry
	// trigger truncates a dead span AT the expiry instant instead, so a window
	// spent now stays spent until then — and a credit consumed that way still
	// shows up in `assumedResetCredits`. Excusing on the consumption alone made
	// an expiry-only bank report `out-now` with zero accounts spent.
	const revivedNow = (input: RunwayAccountInput): boolean =>
		consumedFor.has(input.accountId) &&
		input.codexResetCredits?.onWeeklyLimitEnabled === true;
	return inputs
		.filter(
			(input) =>
				(input.ceilingHolds?.length ?? 0) > 0 ||
				input.windows.some(
					(window) =>
						window.utilizationPct >= windowTargetPct(window.targetPct) &&
						!(window.windowKind === "seven_day" && revivedNow(input)),
				),
		)
		.map((input) => input.accountId);
}

/**
 * How well-evidenced the row's outcome is, scoped to the windows the outcome's
 * own CLAIM rests on.
 *
 * The scoping is the whole difficulty, and two earlier rules got it wrong. Any
 * window with an estimate marked nearly every row weak on evidence the answer
 * did not depend on. Any window emitting a dead interval was wrong in BOTH
 * directions: it called a `beyond-horizon` measured when the only thing holding
 * it up was a structural estimate saying a scoped window would not fill (emitting
 * no interval is exactly what that claim looks like), and it called an `out-now`
 * structural because of a weak window that had nothing to do with the cause.
 *
 * What a row claims decides what evidence it rests on:
 *
 *  - `runway` / `out-now` assert a specific instant, and the outcome NAMES the
 *    windows that produce it. Only those matter.
 *  - `beyond-horizon` asserts that nothing runs out. Every window that could
 *    have run out is load-bearing for a negative claim, so all of them count.
 *  - `unknown` / `no-accounts` assert nothing, so there is no projection to
 *    characterise and the answer is null rather than a reassuring "measured".
 */
export function projectionBasisFor(
	inputs: readonly RunwayAccountInput[],
	outcome: RunwayOutcome,
	now: number,
): ProjectionBasis | null {
	if (outcome.kind === "unknown" || outcome.kind === "no-accounts") return null;

	const isLowConfidence = (window: RunwayWindowInput): boolean => {
		const estimate = estimateWindowExhaustion(
			{
				utilizationPct: window.utilizationPct,
				resetsAtMs: window.resetsAtMs,
				windowStartMs: window.windowStartMs,
				windowKind: window.windowKind,
				prediction: window.prediction,
				lifetimeConfidence: window.lifetimeConfidence,
				observedAtMs: window.observedAtMs,
				anchor: window.anchor,
				targetPct: window.targetPct,
			},
			now,
		);
		return estimate.source === "none" || estimate.lowConfidence;
	};

	if (outcome.kind === "beyond-horizon") {
		// A window with NO estimate counts here too, which is why `isLowConfidence`
		// treats `none` as weak. `buildPool` drops an account only when EVERY
		// window is unreadable, so a pooled account can carry one readable window
		// and one blank — and then "nothing runs out" rests on ignoring the blank
		// one. On a stated instant it is different: an unreadable window is not
		// among the causes and did not produce the answer.
		return inputs.some((input) => input.windows.some(isLowConfidence))
			? "structural"
			: "measured";
	}

	const causeWindows = new Set(
		outcome.causes.map(
			(cause) => `${cause.accountId}\u0000${cause.windowKind}`,
		),
	);
	for (const input of inputs) {
		for (const window of input.windows) {
			if (!causeWindows.has(`${input.accountId}\u0000${window.windowKind}`)) {
				continue;
			}
			if (isLowConfidence(window)) return "structural";
		}
	}
	return "measured";
}

/**
 * The accounts a scan could not project from.
 *
 * `unknown` is the case that needs the `pooled` argument: it is returned when
 * NOTHING was projectable, and it carries no id list of its own, so reading only
 * the outcome reported a fully blind class as having zero unreadable accounts —
 * the most reassuring possible answer to the least informative scan.
 */
function unreadableOf(outcome: RunwayOutcome, pooled: string[]): string[] {
	if (outcome.kind === "unknown") return pooled;
	return "unprojectableAccountIds" in outcome
		? outcome.unprojectableAccountIds
		: [];
}

/** The accounts an outcome withheld for lack of evidence, or none. */
function learningOf(outcome: RunwayOutcome): string[] {
	return "learningAccountIds" in outcome
		? (outcome.learningAccountIds ?? [])
		: [];
}

function absenceFor(outcome: RunwayOutcome): HeadroomAbsence {
	// "Nothing to probe" before "the probe found nothing": on a `beyond-horizon`
	// or `runway` a probe genuinely ran, but an `unknown` built entirely of
	// learning accounts never had a pool to walk.
	if (outcome.kind === "unknown" && learningOf(outcome).length > 0) {
		return "learning-accounts";
	}
	return outcome.kind === "beyond-horizon" || outcome.kind === "runway"
		? "beyond-probe-range"
		: "not-projected";
}

/**
 * The headroom bound for one model family, and the argument for why each side
 * uses a different scan.
 *
 * The question is marginal: if only THIS family's load changes by a factor m,
 * how does the pool fare. That needs f, the family's share of the account-wide
 * burn — the scoped window scales by m, but the account-wide windows scale by
 * only `1 + f(m - 1)`. f is not derivable from what this proxy records: the
 * token-to-percent relation measured indistinguishable from a future-token
 * placebo, and the entry requirement it failed on (resolution finer than the
 * provider's 1% grid) is still unmet. Hence a bound below, not a measurement.
 *
 * f is nonetheless bounded in [0, 1], and the PESSIMISTIC end differs by side:
 *
 *  - MARGIN (m > 1, "can I run more"): `1 + f(m - 1) <= m`, so assuming f = 1
 *    and scaling every window together burns the account-wide windows at least
 *    as fast as reality. Faster burn moves every dead span's start earlier and
 *    leaves its reset end fixed, so the dead set is a superset, and the first
 *    all-accounts-dead instant cannot move later. The margin found is therefore
 *    no larger than the true one.
 *  - DEFICIT (m < 1, "how much must I cut"): the inequality flips. Scaling
 *    everything would relieve the account-wide windows more than a
 *    family-only cut does, and would report a SMALLER required cut than the
 *    truth — optimistic, the expensive direction. The pessimistic end here is
 *    f = 0: pace the scoped window alone and hold account-wide burn where it
 *    is. Cutting the family then relieves nothing else, and the cut reported is
 *    no smaller than the true one.
 *
 * With several unknown shares (weekly and 5-hour) the ordering is
 * coordinatewise, so the joint pessimistic corner is still all-ones on the
 * margin side and all-zeros on the deficit side.
 *
 * The superset step is what reset credits break, which is why a pool carrying a
 * modelled bank gets no bound at all rather than a quietly wrong one.
 */
function familyHeadroomBound(
	inputs: RunwayAccountInput[],
	family: ModelFamily,
	now: number,
	horizonMs: number,
): {
	outcome: RunwayOutcome;
	headroom: { pct: number; direction: "margin" | "deficit" } | null;
	absence: HeadroomAbsence | null;
} {
	// Pace 1 everywhere, so this is exact whatever the true share is. Probes off:
	// which probe is even the right one is not known until the kind is.
	const baseline = computeCapacityRunway(inputs, now, horizonMs, {
		probePaceMargin: false,
	});

	if (
		inputs.some((input) => (input.codexResetCredits?.credits.length ?? 0) > 0)
	) {
		return {
			outcome: baseline,
			headroom: null,
			absence: "bound-broken-by-credits",
		};
	}

	// The margin side varies everything (f = 1); the deficit side varies only
	// this family's own window (f = 0).
	const pacedWindowKinds =
		baseline.kind === "runway"
			? new Set([scopedWeeklyWindowKind(family)])
			: null;
	const probed =
		baseline.kind === "beyond-horizon" || baseline.kind === "runway"
			? computeCapacityRunway(inputs, now, horizonMs, { pacedWindowKinds })
			: baseline;

	const headroom = runwayPaceHeadroom(probed);
	return {
		// The BASELINE outcome, never the probed one: a probe's `exhaustsAtMs` is
		// an instant under a hypothetical the true shares may not produce.
		outcome: baseline,
		headroom,
		absence: headroom === null ? absenceFor(baseline) : null,
	};
}

function nextResetGuidance(
	inputs: RunwayAccountInput[],
	now: number,
	family?: ModelFamily,
): NextResetGuidance | null {
	const resets = inputs
		.flatMap((account) => account.windows)
		.filter(
			(window) =>
				window.windowKind === "seven_day" ||
				window.windowKind.startsWith("weekly_scoped:"),
		)
		// An UNSTARTED window is skipped before the minimum. Its `resetsAtMs` is
		// the placeholder the provider re-stamps as `now + duration` on every
		// poll, so it wins "soonest" forever and would name a planning deadline
		// that keeps sliding away — and the guidance horizon is measured to it.
		.filter(
			(window) =>
				!isUnstartedWindow({
					utilizationPct: window.utilizationPct,
					windowStartMs: window.windowStartMs,
					observedAtMs: window.observedAtMs,
					windowKind: window.windowKind,
				}),
		)
		.map((window) => window.resetsAtMs)
		.filter(
			(at): at is number => at !== null && Number.isFinite(at) && at > now,
		);
	if (!resets.length) return null;
	const resetsAtMs = Math.min(...resets);
	const horizonMs = resetsAtMs - now;
	const result = family
		? familyHeadroomBound(inputs, family, now, horizonMs)
		: null;
	const outcome =
		result?.outcome ?? computeCapacityRunway(inputs, now, horizonMs);
	const projectionBasis = projectionBasisFor(inputs, outcome, now);
	// Preserve the numeric model; retain WHY the existing evidence gate withheld
	// its figure. Credits take precedence over weak evidence because more history
	// cannot repair an unsupported family bound.
	const headroom =
		projectionBasis === "measured"
			? result
				? result.headroom
				: runwayPaceHeadroom(outcome)
			: null;
	let headroomAbsence: NextResetHeadroomAbsence | null = null;
	if (headroom === null) {
		if (
			outcome.kind === "unknown" ||
			outcome.kind === "out-now" ||
			outcome.kind === "no-accounts"
		) {
			headroomAbsence = absenceFor(outcome);
		} else if (result?.absence === "bound-broken-by-credits") {
			headroomAbsence = result.absence;
		} else if (projectionBasis !== "measured") {
			headroomAbsence = "structural-evidence";
		} else {
			headroomAbsence = absenceFor(outcome);
		}
	}
	return {
		resetsAtMs,
		outcome,
		headroom,
		headroomAbsence,
		projectionBasis,
	};
}

/**
 * Per-workload headroom rows: one per servable class, one per live scoped model
 * family.
 *
 * Each planning horizon adds roughly one pool-level scan across class rows: a probe
 * is bounded at 50 pool rebuilds and a rebuild is linear in accounts, so
 * summing over a partition of the accounts costs about what a single scan over
 * all of them costs. Family rows add one more pass over the accounts that
 * report a scoped window.
 */
export function computeWorkloadHeadroom(
	accounts: readonly RunwayAccountSource[],
	now: number,
	horizonMs: number = RUNWAY_HORIZON_MS,
	options: { probe?: boolean; includePresentFamilies?: boolean } = {},
): WorkloadHeadroomRow[] {
	const rows: WorkloadHeadroomRow[] = [];
	const activeAccounts = accounts.filter((account) => !account.paused);

	const byClass = new Map<
		string,
		{ label: string; accounts: RunwayAccountSource[] }
	>();
	for (const account of activeAccounts) {
		const servable = servableClassFor(account.provider);
		const bucket = byClass.get(servable.classId);
		if (bucket) bucket.accounts.push(account);
		else
			byClass.set(servable.classId, {
				label: servable.label,
				accounts: [account],
			});
	}

	const classIds = [...byClass.keys()].sort(compareServableClasses);
	for (const classId of classIds) {
		const bucket = byClass.get(classId);
		if (!bucket) continue;
		const inputs = bucket.accounts.map(toRunwayAccountInput);
		const outcome = computeCapacityRunway(inputs, now, horizonMs, {
			probePaceMargin: options.probe !== false,
		});
		const headroom = runwayPaceHeadroom(outcome);
		rows.push({
			dimensionKind: "class",
			nextReset:
				options.probe === false ? null : nextResetGuidance(inputs, now),
			dimensionId: classId,
			label: bucket.label,
			outcome,
			headroom,
			basis: "exact",
			headroomAbsence: headroom === null ? absenceFor(outcome) : null,
			projectionBasis: projectionBasisFor(inputs, outcome, now),
			eligibleAccountIds: inputs.map((input) => input.accountId),
			unreadableAccountIds: unreadableOf(
				outcome,
				inputs.map((input) => input.accountId),
			),
			// A class row pools the account-wide windows, which every metered
			// account reports. "Has not used this family yet" is a claim only a
			// family row can make.
			unopenedAccountIds: [],
			learningAccountIds: learningOf(outcome),
			spentAccountIds: spentAccountIds(inputs, outcome),
		});
	}

	// Family DISCOVERY reads exactly the source family WINDOW BUILDING reads.
	// They were split once — discovery looked only at `usageData`, which the
	// server's scan deliberately leaves null — and the whole family dimension
	// came out empty in production while every test passed.
	const familyLabels = new Map<ModelFamily, string>();
	for (const account of activeAccounts) {
		for (const limit of scopedFamilyReadings(account, now) ?? []) {
			if (!familyLabels.has(limit.family)) {
				familyLabels.set(limit.family, limit.displayName);
			}
		}
	}

	if (options.includePresentFamilies) {
		for (const account of activeAccounts)
			for (const family of scopedFamilyPresence(account, now) ?? []) {
				if (!familyLabels.has(family)) familyLabels.set(family, family);
			}
	}

	// The servable classes that report each family, so an account with NO scoped
	// evidence can be told apart from one that reports none. Both look like an
	// absent Fable entry; only the first might still be able to serve Fable.
	const reportingClasses = new Map<ModelFamily, Set<string>>();
	for (const account of activeAccounts) {
		for (const limit of scopedFamilyReadings(account, now) ?? []) {
			const classId = servableClassFor(account.provider).classId;
			const existing = reportingClasses.get(limit.family);
			if (existing) existing.add(classId);
			else reportingClasses.set(limit.family, new Set([classId]));
		}
	}

	if (options.includePresentFamilies) {
		for (const account of activeAccounts)
			for (const family of scopedFamilyPresence(account, now) ?? []) {
				const classes = reportingClasses.get(family) ?? new Set<string>();
				classes.add(servableClassFor(account.provider).classId);
				reportingClasses.set(family, classes);
			}
	}

	for (const [family, displayName] of familyLabels) {
		const inputs: RunwayAccountInput[] = [];
		// Every account that could serve this family, projectable or not. The
		// unreadable list has to be a subset of this: the wire tells a client to
		// subtract one from the other, and building eligible from the successful
		// inputs alone made that go negative.
		const considered: string[] = [];
		const rejected: string[] = [];
		const unopened: string[] = [];
		const classes = reportingClasses.get(family) ?? new Set<string>();
		for (const account of activeAccounts) {
			// FOUR states, and collapsing any two of them loses an account or
			// invents one:
			//  - reports this family: eligible, and projectable if the window holds up.
			//  - states no scoped evidence at all (`null`) while a sibling in its own
			//    servable class does report the family, or names the family with an
			//    entry too broken to read: it may well be able to serve it — a
			//    snapshot-restored Anthropic account carries account-wide windows
			//    only — so it is eligible AND unreadable. Skipping it dropped its
			//    capacity from the runway while reporting nothing was missing.
			//  - read cleanly and names NO window for the family, or an idle one
			//    (0%, no reset), while a class sibling reports it, with its own week
			//    still running: it has not used the family this window. Both forms
			//    say the same thing. Eligible, excluded from the
			//    projection, and counted separately — the previous rule skipped it
			//    outright, so two live accounts were invisible on the Fable row
			//    while it claimed to describe the whole class.
			//  - anything else (a class that does not report the family at all, or a
			//    week that has already rolled over): not eligible. Production gives
			//    every non-Anthropic account `[]`, so a Codex account has no Fable
			//    window to be missing.
			const readings = scopedFamilyReadings(account, now);
			const evidence = classifyScopedFamilyEvidence({
				readings,
				presentFamilies: scopedFamilyPresence(account, now),
				idleFamilies: scopedFamilyIdle(account, now),
				family,
				accountWideWeeklyResetMs: accountWideWeeklyResetMs(account),
				classId: servableClassFor(account.provider).classId,
				reportingClasses: classes,
				now,
			});
			if (evidence === "not-eligible") continue;
			considered.push(account.id);
			if (evidence === "unopened") {
				unopened.push(account.id);
				continue;
			}
			const input =
				evidence === "reports"
					? toScopedFamilyRunwayInput(account, family, now)
					: null;
			if (input) inputs.push(input);
			else rejected.push(account.id);
		}

		// The family is live — some account reported it — but nothing about it can
		// be projected. That is `unknown`, and it is reported. Skipping the row
		// instead would make a family whose readings were all rejected silently
		// vanish, which reads as "no such limit".
		const bound =
			inputs.length === 0
				? {
						outcome: { kind: "unknown" } as RunwayOutcome,
						headroom: null,
						absence: "not-projected" as HeadroomAbsence,
					}
				: options.probe === false
					? {
							outcome: computeCapacityRunway(inputs, now, horizonMs, {
								probePaceMargin: false,
							}),
							headroom: null,
							absence: "not-projected" as HeadroomAbsence,
						}
					: familyHeadroomBound(inputs, family, now, horizonMs);

		rows.push({
			dimensionKind: "family",
			nextReset:
				options.probe === false ? null : nextResetGuidance(inputs, now, family),
			dimensionId: family,
			label: displayName,
			outcome: bound.outcome,
			headroom: bound.headroom,
			basis: "conservative-bound",
			headroomAbsence: bound.absence,
			projectionBasis: projectionBasisFor(inputs, bound.outcome, now),
			eligibleAccountIds: considered,
			unreadableAccountIds: [
				...rejected,
				...unreadableOf(
					bound.outcome,
					inputs.map((input) => input.accountId),
				),
			],
			unopenedAccountIds: unopened,
			learningAccountIds: learningOf(bound.outcome),
			spentAccountIds: spentAccountIds(inputs, bound.outcome),
		});
	}

	return rows;
}
