import { statSync } from "node:fs";
import type {
	DatabaseOperations,
	IntegrityRunResult,
	IntegritySkipCause,
} from "@clankermux/database";
import {
	integrityCheckCapMs,
	isCorruptionError,
	isInMemoryDbPath,
	killActiveIntegrityChildren,
	runIntegrityCheckInChild,
} from "@clankermux/database";
import { Logger } from "@clankermux/logger";

/**
 * Integrity checks: one full check (`integrity_check` + `foreign_key_check`)
 * every day at 06:30 Europe/Berlin, plus on-demand quick or full checks from
 * the dashboard. Startup arms the timer and runs nothing; a day the service is
 * down at 06:30 is skipped, not caught up.
 *
 * Every check holds the integrity mutex (`markIntegrityCheckRunning`) and the
 * database maintenance gate, so it never overlaps another check or the
 * retention cleanup. It runs in a child process that is killed at its time
 * limit or when the WAL grows too large (see `runIntegrityCheckInChild`).
 */

export const INTEGRITY_SCHEDULE_TIME_ZONE = "Europe/Berlin";
const SCHEDULE_HOUR = 6;
const SCHEDULE_MINUTE = 30;
/** Longest a check waits for a running cleanup before giving up. */
const GATE_WAIT_MS = 15 * 60 * 1000;
/** Quick checks scan less than full ones; their history is not kept. */
const QUICK_CHECK_CAP_MS = 30 * 60 * 1000;
/** How soon a daily run that found another check running tries again. */
const BLOCKED_RETRY_MS = 15 * 60 * 1000;

/**
 * Defensive ceiling on the DB size an AUTOMATIC integrity check will scan.
 * Above it the scheduled check records `skipped` and scans nothing; on-demand
 * checks ignore it, because an operator asking for a scan has chosen to pay
 * for it.
 */
const AUTOMATIC_CHECK_MAX_DB_BYTES = 64 * 1024 ** 3;

export interface IntegrityCheckDeps {
	runChild: typeof runIntegrityCheckInChild;
	/** Size of the DB file, or null when it can't be read. */
	dbFileBytes: (path: string) => number | null;
	gateWaitMs: number;
}

const defaultDeps: IntegrityCheckDeps = {
	runChild: runIntegrityCheckInChild,
	dbFileBytes: (path) => {
		try {
			return statSync(path).size;
		} catch {
			return null;
		}
	},
	gateWaitMs: GATE_WAIT_MS,
};

const berlinParts = new Intl.DateTimeFormat("en-US", {
	timeZone: INTEGRITY_SCHEDULE_TIME_ZONE,
	year: "numeric",
	month: "numeric",
	day: "numeric",
	hour: "numeric",
	minute: "numeric",
	second: "numeric",
	hourCycle: "h23",
});

function wallClock(ms: number): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
} {
	const parts: Record<string, number> = {};
	for (const part of berlinParts.formatToParts(ms)) {
		if (part.type !== "literal") parts[part.type] = Number(part.value);
	}
	return parts as ReturnType<typeof wallClock>;
}

/** Berlin's offset from UTC at instant `ms`, in ms (3_600_000 in winter). */
function berlinOffsetMs(ms: number): number {
	const p = wallClock(ms);
	const asUtc = Date.UTC(
		p.year,
		p.month - 1,
		p.day,
		p.hour,
		p.minute,
		p.second,
	);
	return asUtc - Math.floor(ms / 1000) * 1000;
}

function berlinWallTimeToUtc(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
): number {
	const guess = Date.UTC(year, month - 1, day, hour, minute);
	const first = guess - berlinOffsetMs(guess);
	return guess - berlinOffsetMs(first);
}

/**
 * The next 06:30 in Europe/Berlin strictly after `nowMs`, whatever the
 * process time zone.
 *
 *   2026-12-08T03:00Z (04:00 CET)  → 2026-12-08T05:30Z
 *   2026-12-08T05:30Z (06:30 CET)  → 2026-12-09T05:30Z
 *   2027-03-27T12:00Z (CET)        → 2027-03-28T04:30Z (CEST from that night)
 */
export function nextBerlinRunAt(
	nowMs: number,
	hour = SCHEDULE_HOUR,
	minute = SCHEDULE_MINUTE,
): number {
	const today = wallClock(nowMs);
	const at = berlinWallTimeToUtc(
		today.year,
		today.month,
		today.day,
		hour,
		minute,
	);
	if (at > nowMs) return at;
	const tomorrow = new Date(
		Date.UTC(today.year, today.month - 1, today.day + 1),
	);
	return berlinWallTimeToUtc(
		tomorrow.getUTCFullYear(),
		tomorrow.getUTCMonth() + 1,
		tomorrow.getUTCDate(),
		hour,
		minute,
	);
}

export interface IntegritySchedulerOptions {
	now?: () => number;
	setTimer?: (run: () => void, delayMs: number) => unknown;
	clearTimer?: (timer: unknown) => void;
	deps?: IntegrityCheckDeps;
	logger?: Logger;
}

export function startIntegrityScheduler(
	dbOps: DatabaseOperations,
	options: IntegritySchedulerOptions = {},
): () => void {
	const logger = options.logger ?? new Logger("IntegrityScheduler");
	const now = options.now ?? Date.now;
	const setTimer =
		options.setTimer ??
		((run: () => void, delayMs: number) => setTimeout(run, delayMs));
	const clearTimer =
		options.clearTimer ??
		((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
	const deps = options.deps ?? defaultDeps;

	// Independent of the timer: the dashboard needs the stored verdict and the
	// overdue clock even on a day the check never fires.
	void dbOps.restoreFullIntegrityStatus().catch((error) => {
		logger.warn("Could not restore the stored full integrity check", error);
	});

	let stopped = false;
	let timer: unknown;
	let retryTimer: unknown;
	// Until the day's check gets the mutex, retry every 15 min, but never into
	// the next day's slot.
	const runDaily = (nextSlotAt: number) => {
		// A retry that fires late (host asleep, stalled loop) leaves the next
		// slot to the next day's own timer.
		if (stopped || now() >= nextSlotAt) return;
		void runScheduledIntegrityCheck(dbOps, logger, deps)
			.then((ran) => {
				if (ran || stopped || now() + BLOCKED_RETRY_MS >= nextSlotAt) return;
				logger.warn(
					`Daily full integrity check deferred: another check is running; retrying in ${minutes(BLOCKED_RETRY_MS)} min`,
				);
				retryTimer = setTimer(() => runDaily(nextSlotAt), BLOCKED_RETRY_MS);
			})
			.catch((error) => {
				logger.error("Full integrity check threw", error);
			});
	};
	const arm = (afterMs: number) => {
		if (stopped) return;
		const at = nextBerlinRunAt(afterMs);
		logger.info(`Next full integrity check at ${new Date(at).toISOString()}`);
		timer = setTimer(
			() => {
				// Base the next slot on this one, so a timer that fires a little
				// early can't pick the same 06:30 again.
				const nextFrom = Math.max(now(), at) + 60_000;
				arm(nextFrom);
				runDaily(nextBerlinRunAt(nextFrom));
			},
			Math.max(0, at - now()),
		);
	};
	arm(now());

	return () => {
		stopped = true;
		if (timer !== undefined) clearTimer(timer);
		if (retryTimer !== undefined) clearTimer(retryTimer);
		killActiveIntegrityChildren();
		logger.info("Integrity scheduler stopped");
	};
}

type CheckOutcome = {
	result: "ok" | "corrupt" | "skipped";
	error: string | null;
};

const minutes = (ms: number) => Math.round(ms / 60_000);
const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);

/**
 * Turn a child-run result into what `recordIntegrityResult` stores. Only an
 * explicit operational verdict becomes `skipped`; anything else non-ok,
 * including an unrecognised verdict, is recorded as corrupt.
 */
function describeRun(
	run: IntegrityRunResult,
	capMs: number,
	/** Full-check durations, or null for a quick check. */
	recentDurationsMs: readonly number[] | null,
): CheckOutcome & { skipCause?: IntegritySkipCause } {
	if (run.ok) return { result: "ok", error: null };
	switch (run.verdict) {
		case "timeout": {
			const limit = `Stopped at the ${minutes(capMs)} min time limit`;
			if (recentDurationsMs === null) {
				return { result: "skipped", skipCause: "timeout", error: `${limit}.` };
			}
			const recent =
				recentDurationsMs.length > 0
					? `recent checks took ${minutes(Math.min(...recentDurationsMs))}–${minutes(Math.max(...recentDurationsMs))} min`
					: "no completed check on record yet";
			return {
				result: "skipped",
				skipCause: "timeout",
				error: `${limit}; ${recent}.`,
			};
		}
		case "wal-pressure":
			return {
				result: "skipped",
				skipCause: "wal-pressure",
				error: run.spawned
					? `Stopped after ${minutes(run.durationMs)} min: the write-ahead log reached ${mib(run.walBytes ?? 0)} MiB while the check held its snapshot.`
					: `Did not start: the write-ahead log was already ${mib(run.walBytes ?? 0)} MiB.`,
			};
		case "error":
			return {
				result: "skipped",
				skipCause: "error",
				error: `Could not run: ${run.error}`,
			};
		default:
			return { result: "corrupt", error: run.error };
	}
}

/**
 * Run a check once the caller holds the integrity mutex, record the outcome
 * (which releases the mutex) and return it.
 */
async function runCheckLocked(
	dbOps: DatabaseOperations,
	kind: "quick" | "full",
	trigger: "scheduled" | "on-demand",
	deps: IntegrityCheckDeps,
): Promise<CheckOutcome> {
	const record = async (
		outcome: CheckOutcome,
		meta?: { durationMs?: number; skipCause?: IntegritySkipCause },
	): Promise<CheckOutcome> => {
		await dbOps.recordIntegrityResult(
			kind,
			outcome.result,
			outcome.error,
			meta,
		);
		return outcome;
	};

	try {
		const dbPath = dbOps.getResolvedDbPath();
		if (!dbPath || isInMemoryDbPath(dbPath)) {
			return await record(await runInProcess(dbOps, kind));
		}

		if (trigger === "scheduled") {
			const dbBytes = deps.dbFileBytes(dbPath);
			if (dbBytes !== null && dbBytes > AUTOMATIC_CHECK_MAX_DB_BYTES) {
				const gib = (dbBytes / 1024 ** 3).toFixed(1);
				const ceiling = (AUTOMATIC_CHECK_MAX_DB_BYTES / 1024 ** 3).toFixed(0);
				return await record(
					{
						result: "skipped",
						error: `DB ${gib}GiB exceeds the automatic-check ceiling ${ceiling}GiB — trigger a check from the dashboard to scan anyway`,
					},
					{ skipCause: "size" },
				);
			}
		}

		const release = await dbOps.maintenanceGate.acquire("integrity", {
			timeoutMs: deps.gateWaitMs,
		});
		if (!release) {
			return await record(
				{
					result: "skipped",
					error: `Did not start: database cleanup was still running after ${minutes(deps.gateWaitMs)} min.`,
				},
				{ skipCause: "cleanup-wait" },
			);
		}
		try {
			const history = dbOps.getFullCheckHistory();
			const capMs =
				kind === "quick" ? QUICK_CHECK_CAP_MS : integrityCheckCapMs(history);
			const run = await deps.runChild(dbPath, { kind, capMs });
			const outcome = describeRun(
				run,
				capMs,
				kind === "quick" ? null : history.recentDurationsMs,
			);
			return await record(
				{ result: outcome.result, error: outcome.error },
				outcome.result === "skipped"
					? { skipCause: outcome.skipCause }
					: { durationMs: run.durationMs },
			);
		} finally {
			release();
		}
	} catch (error) {
		// An operational failure, not proven corruption.
		return await record(
			{
				result: "skipped",
				error: `Could not run: ${error instanceof Error ? error.message : String(error)}`,
			},
			{ skipCause: "error" },
		);
	}
}

/** For a database only this connection can see (`:memory:`). */
async function runInProcess(
	dbOps: DatabaseOperations,
	kind: "quick" | "full",
): Promise<CheckOutcome> {
	let out: string;
	try {
		out =
			kind === "quick"
				? await dbOps.runQuickIntegrityCheck()
				: await dbOps.runFullIntegrityCheck();
	} catch (err) {
		if (isCorruptionError(err)) {
			return {
				result: "corrupt",
				error: err instanceof Error ? err.message : String(err),
			};
		}
		throw err;
	}
	return out === "ok"
		? { result: "ok", error: null }
		: { result: "corrupt", error: out };
}

/**
 * The daily timer's check: a full check that honours the size ceiling.
 * Resolves false, having done nothing, when another check holds the mutex.
 */
export async function runScheduledIntegrityCheck(
	dbOps: DatabaseOperations,
	logger: Logger = new Logger("IntegrityScheduler"),
	deps: IntegrityCheckDeps = defaultDeps,
): Promise<boolean> {
	if (!dbOps.markIntegrityCheckRunning("full")) return false;
	logger.info("Running full integrity check...");
	const { result, error } = await runCheckLocked(
		dbOps,
		"full",
		"scheduled",
		deps,
	);
	if (result === "ok") {
		logger.info("Full integrity check passed");
	} else if (result === "skipped") {
		logger.warn(`Full integrity check skipped: ${error}`);
	} else {
		logger.error(`Full integrity check FAILED: ${error}`);
		logger.error(
			"Database corruption detected. Check database integrity from the dashboard (System → Storage / Integrity) or review these server logs for details.",
		);
	}
	return true;
}

/**
 * Claim the mutex and start a check without waiting for it, for the HTTP
 * handler. `done` settles once the outcome is recorded.
 */
export function startIntegrityCheckBackground(
	dbOps: DatabaseOperations,
	kind: "quick" | "full",
	deps: IntegrityCheckDeps = defaultDeps,
):
	| { ok: true; done: Promise<CheckOutcome> }
	| { ok: false; reason: "already-running" } {
	if (!dbOps.markIntegrityCheckRunning(kind)) {
		return { ok: false, reason: "already-running" };
	}
	return { ok: true, done: runCheckLocked(dbOps, kind, "on-demand", deps) };
}
