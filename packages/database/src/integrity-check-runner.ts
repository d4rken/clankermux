import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { EMBEDDED_INTEGRITY_CHECK_CHILD_CODE } from "./inline-integrity-check-child";
import { parseChildResult } from "./integrity-check-protocol";

export type IntegrityCheckKind = "quick" | "full";

/** The one JSON line integrity-check-child.ts writes to stdout. */
export type IntegrityCheckResult =
	| { ok: true }
	| { ok: false; verdict: "corrupt" | "error"; error: string };

/** Why an attempt ended without a verdict. */
export type IntegritySkipCause =
	| "timeout"
	| "wal-pressure"
	| "error"
	| "cleanup-wait"
	| "size";

export type IntegrityRunResult = {
	durationMs: number;
	/** False when the check was refused before a child started. */
	spawned: boolean;
	exitSignal: string | null;
} & (
	| { ok: true }
	| {
			ok: false;
			verdict: "corrupt" | "error" | "timeout" | "wal-pressure";
			error: string;
			/** WAL size that stopped the check (`wal-pressure` only). */
			walBytes?: number;
	  }
);

export const INTEGRITY_CAP_FLOOR_MS = 10 * 60 * 1000;
export const INTEGRITY_CAP_CEILING_MS = 60 * 60 * 1000;
/** A check holds a read snapshot, so the WAL grows until it ends. */
export const INTEGRITY_WAL_LIMIT_BYTES = 512 * 1024 * 1024;
const WAL_POLL_MS = 10_000;
const STDOUT_KEEP_BYTES = 64 * 1024;
const STDERR_KEEP_BYTES = 8 * 1024;
/** How long a SIGKILLed child may take to exit before the run is given up. */
const KILL_GRACE_MS = 60_000;

const activeChildren = new Set<Subprocess>();
let exitHookInstalled = false;

/**
 * SIGKILL every running integrity child. For shutdown: a child outlives its
 * parent otherwise, holding a read snapshot with no cap or WAL limit.
 */
export function killActiveIntegrityChildren(): void {
	for (const child of activeChildren) child.kill("SIGKILL");
}

/**
 * Time limit for one check: twice the median of the last completed full
 * checks, within [10 min, 60 min]. With no history, or right after a timeout,
 * the ceiling.
 *
 *   []                 → 60 min
 *   [21, 23, 22] min   → 44 min
 *   [2] min            → 10 min
 */
export function integrityCheckCapMs(history: {
	recentDurationsMs: readonly number[];
	lastSkipCause: IntegritySkipCause | null;
}): number {
	const durations = history.recentDurationsMs;
	if (durations.length === 0 || history.lastSkipCause === "timeout") {
		return INTEGRITY_CAP_CEILING_MS;
	}
	const sorted = [...durations].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const median =
		sorted.length % 2 === 1
			? (sorted[mid] as number)
			: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
	return Math.min(
		INTEGRITY_CAP_CEILING_MS,
		Math.max(INTEGRITY_CAP_FLOOR_MS, Math.round(2 * median)),
	);
}

type StopReason = "timeout" | "wal-pressure";

/** First stop reason wins; later triggers can't relabel the result. */
export function createStopLatch(): {
	readonly reason: StopReason | null;
	set(reason: StopReason): boolean;
} {
	let reason: StopReason | null = null;
	return {
		get reason() {
			return reason;
		},
		set(next) {
			if (reason !== null) return false;
			reason = next;
			return true;
		},
	};
}

export interface RunIntegrityCheckOptions {
	kind: IntegrityCheckKind;
	capMs: number;
	walLimitBytes?: number;
	walPollMs?: number;
	/** Called once per run when the WAL size can't be read (not ENOENT). */
	onWalStatError?: (error: unknown) => void;
	testOverrides?: {
		/** Run this file as the child instead of integrity-check-child.ts. */
		scriptPath?: string;
		/** Launch through stdin with this code, as the embedded bundle is. */
		embeddedCode?: string;
		/** Where the per-run empty working directory is created. */
		runDirParent?: string;
		/** Skip the runner's own SIGKILL, standing in for a child that won't die. */
		ignoreKill?: boolean;
		killGraceMs?: number;
	};
}

/**
 * Run one integrity check in a child process and SIGKILL it at `capMs`, or
 * once the WAL passes `walLimitBytes`. Resolves after the child has exited,
 * so its read snapshot is gone, except when a killed child has not exited
 * within the kill grace: that run reports an error and the child stays
 * tracked until it does.
 */
export async function runIntegrityCheckInChild(
	dbPath: string,
	options: RunIntegrityCheckOptions,
): Promise<IntegrityRunResult> {
	// SQLite names the WAL after the file it opened, so follow a symlink.
	const absDbPath = await realpath(resolve(dbPath)).catch(() =>
		resolve(dbPath),
	);
	const walPath = `${absDbPath}-wal`;
	const walLimit = options.walLimitBytes ?? INTEGRITY_WAL_LIMIT_BYTES;
	const started = Date.now();
	let statErrorReported = false;
	const reportStatError = (error: unknown) => {
		if (statErrorReported) return;
		statErrorReported = true;
		(
			options.onWalStatError ??
			((e) => console.warn("Integrity check: cannot read WAL size:", e))
		)(error);
	};

	const walBefore = await walSize(walPath, reportStatError);
	if (walBefore !== null && walBefore > walLimit) {
		return {
			ok: false,
			verdict: "wal-pressure",
			error: `the write-ahead log was already ${mib(walBefore)} MiB`,
			walBytes: walBefore,
			durationMs: 0,
			spawned: false,
			exitSignal: null,
		};
	}

	const runDir = await mkdtemp(
		join(
			options.testOverrides?.runDirParent ?? tmpdir(),
			"clankermux-integrity-",
		),
	);
	try {
		const launch = launchCommand(absDbPath, options);
		const proc = Bun.spawn(launch.cmd, {
			cwd: runDir,
			// Makes a `bun build --compile` binary act as the bun CLI for `run -`.
			env: { ...process.env, BUN_BE_BUN: "1" },
			stdin: launch.stdin,
			stdout: "pipe",
			stderr: "pipe",
		});
		activeChildren.add(proc);
		const trackedExit = proc.exited.finally(() => activeChildren.delete(proc));
		if (!exitHookInstalled) {
			exitHookInstalled = true;
			process.on("exit", killActiveIntegrityChildren);
		}
		const stdoutText = drain(proc.stdout, STDOUT_KEEP_BYTES, "head").catch(
			() => "",
		);
		const stderrText = drain(proc.stderr, STDERR_KEEP_BYTES, "tail").catch(
			() => "",
		);

		const latch = createStopLatch();
		let walAtStop: number | undefined;
		let resolveGaveUp: () => void = () => {};
		const gaveUp = new Promise<"gave-up">((done) => {
			resolveGaveUp = () => done("gave-up");
		});
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		const stop = (reason: "timeout" | "wal-pressure") => {
			if (!latch.set(reason)) return false;
			if (!options.testOverrides?.ignoreKill) proc.kill("SIGKILL");
			graceTimer = setTimeout(
				resolveGaveUp,
				options.testOverrides?.killGraceMs ?? KILL_GRACE_MS,
			);
			return true;
		};
		const capTimer = setTimeout(() => stop("timeout"), options.capMs);
		let polling = true;
		let pollTimer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			const size = await walSize(walPath, reportStatError);
			if (!polling) return;
			if (size !== null && size > walLimit && stop("wal-pressure")) {
				walAtStop = size;
				return;
			}
			pollTimer = setTimeout(poll, options.walPollMs ?? WAL_POLL_MS);
		};
		pollTimer = setTimeout(poll, options.walPollMs ?? WAL_POLL_MS);

		let exited: number | "gave-up";
		try {
			exited = await Promise.race([trackedExit, gaveUp]);
		} finally {
			polling = false;
			clearTimeout(capTimer);
			clearTimeout(pollTimer);
			clearTimeout(graceTimer);
		}
		if (exited === "gave-up") {
			// Still holding its snapshot (stuck in the kernel, typically on a
			// failing disk); release the mutex and gate rather than wait forever.
			return {
				ok: false,
				verdict: "error",
				error: `the child did not exit within ${Math.round((options.testOverrides?.killGraceMs ?? KILL_GRACE_MS) / 1000)} s of SIGKILL`,
				durationMs: Date.now() - started,
				spawned: true,
				exitSignal: null,
			};
		}
		const exitCode = exited;
		const [out, err] = await Promise.all([stdoutText, stderrText]);
		const base = {
			durationMs: Date.now() - started,
			spawned: true,
			exitSignal: proc.signalCode ?? null,
		};

		const parsed = parseChildResult(out);
		// A proven corruption is never downgraded by a later kill, and a child
		// that exited on its own finished before any kill landed.
		if (
			parsed &&
			((!parsed.ok && parsed.verdict === "corrupt") || base.exitSignal === null)
		) {
			return { ...base, ...parsed };
		}
		if (latch.reason === "timeout") {
			return {
				...base,
				ok: false,
				verdict: "timeout",
				error: `stopped at the ${minutes(options.capMs)} min time limit`,
			};
		}
		if (latch.reason === "wal-pressure") {
			return {
				...base,
				ok: false,
				verdict: "wal-pressure",
				error: `the write-ahead log reached ${mib(walAtStop ?? walLimit)} MiB`,
				walBytes: walAtStop,
			};
		}
		if (parsed) return { ...base, ...parsed };
		const how =
			base.exitSignal !== null
				? `killed by ${base.exitSignal}`
				: `exit code ${exitCode}`;
		// stderr can carry paths and stack traces; the recorded reason is
		// served by the unauthenticated /health, so it stays in the log.
		const tail = err.trim();
		if (tail) console.warn(`Integrity check child stderr (${how}):`, tail);
		return {
			...base,
			ok: false,
			verdict: "error",
			error: `integrity check child gave no result (${how})`,
		};
	} finally {
		// The verdict is known by now; a leftover empty directory must not
		// replace it.
		await rm(runDir, { recursive: true, force: true }).catch((error) => {
			console.warn("Integrity check: cannot remove", runDir, error);
		});
	}
}

function launchCommand(
	absDbPath: string,
	options: RunIntegrityCheckOptions,
): { cmd: string[]; stdin: Blob | "ignore" } {
	const overrides = options.testOverrides;
	const code =
		overrides?.embeddedCode ??
		(overrides?.scriptPath
			? ""
			: Buffer.from(EMBEDDED_INTEGRITY_CHECK_CHILD_CODE, "base64").toString(
					"utf8",
				));
	if (code) {
		return {
			cmd: [process.execPath, "run", "-", absDbPath, options.kind],
			stdin: new Blob([code]),
		};
	}
	const script =
		overrides?.scriptPath ??
		fileURLToPath(new URL("./integrity-check-child.ts", import.meta.url));
	return {
		cmd: [process.execPath, script, absDbPath, options.kind],
		stdin: "ignore",
	};
}

/** WAL size in bytes; 0 when there is no WAL; null when unreadable. */
async function walSize(
	walPath: string,
	onError: (error: unknown) => void,
): Promise<number | null> {
	try {
		return (await stat(walPath)).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		onError(error);
		return null;
	}
}

/** Read a stream to its end, keeping only `keep` bytes from its head or tail. */
async function drain(
	stream: ReadableStream<Uint8Array>,
	keep: number,
	end: "head" | "tail",
): Promise<string> {
	const chunks: Uint8Array[] = [];
	let kept = 0;
	for await (const chunk of stream) {
		if (end === "head") {
			if (kept >= keep) continue;
			const part = chunk.subarray(0, keep - kept);
			chunks.push(part);
			kept += part.length;
		} else {
			chunks.push(chunk);
			kept += chunk.length;
			while (kept - (chunks[0]?.length ?? 0) >= keep && chunks.length > 1) {
				kept -= (chunks.shift() as Uint8Array).length;
			}
		}
	}
	const text = Buffer.concat(chunks).toString("utf8");
	return end === "tail" && text.length > keep ? text.slice(-keep) : text;
}

const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);
const minutes = (ms: number) => Math.round(ms / 60_000);
