import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EMBEDDED_INTEGRITY_CHECK_CHILD_CODE } from "./inline-integrity-check-child";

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

/**
 * True for a database only the opening connection can see (`:memory:`, an
 * empty path, a memory URI). A child process would open its own empty copy
 * and report it sound.
 */
export function isPrivateSqlitePath(dbPath: string): boolean {
	if (dbPath === "" || dbPath === ":memory:") return true;
	if (!dbPath.startsWith("file:")) return false;
	return dbPath.includes(":memory:") || /[?&]mode=memory(&|$)/.test(dbPath);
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
	};
}

/**
 * Run one integrity check in a child process and SIGKILL it at `capMs`, or
 * once the WAL passes `walLimitBytes`. Resolves only after the child has
 * exited, so its read snapshot is gone by then.
 */
export async function runIntegrityCheckInChild(
	dbPath: string,
	options: RunIntegrityCheckOptions,
): Promise<IntegrityRunResult> {
	const absDbPath = resolve(dbPath);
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
			env: { ...process.env, BUN_BE_BUN: "1" },
			stdin: launch.stdin,
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdoutText = drain(proc.stdout, STDOUT_KEEP_BYTES, "head");
		const stderrText = drain(proc.stderr, STDERR_KEEP_BYTES, "tail");

		const latch = createStopLatch();
		let walAtStop: number | undefined;
		const capTimer = setTimeout(() => {
			if (latch.set("timeout")) proc.kill("SIGKILL");
		}, options.capMs);
		let polling = true;
		let pollTimer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			const size = await walSize(walPath, reportStatError);
			if (!polling) return;
			if (size !== null && size > walLimit && latch.set("wal-pressure")) {
				walAtStop = size;
				proc.kill("SIGKILL");
				return;
			}
			pollTimer = setTimeout(poll, options.walPollMs ?? WAL_POLL_MS);
		};
		pollTimer = setTimeout(poll, options.walPollMs ?? WAL_POLL_MS);

		let exitCode: number;
		try {
			exitCode = await proc.exited;
		} finally {
			polling = false;
			clearTimeout(capTimer);
			clearTimeout(pollTimer);
		}
		const [out, err] = await Promise.all([stdoutText, stderrText]);
		const base = {
			durationMs: Date.now() - started,
			spawned: true,
			exitSignal: proc.signalCode ?? null,
		};

		const parsed = parseResult(out);
		// A proven corruption is never downgraded by a later kill.
		if (parsed && !parsed.ok && parsed.verdict === "corrupt") {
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
		const tail = err.trim();
		return {
			...base,
			ok: false,
			verdict: "error",
			error: `integrity check child gave no result (${how})${tail ? `: ${tail}` : ""}`,
		};
	} finally {
		await rm(runDir, { recursive: true, force: true });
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

function parseResult(stdout: string): IntegrityCheckResult | null {
	const line = stdout.trim().split("\n").pop();
	if (!line) return null;
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.ok === true) return { ok: true };
	if (
		v.ok === false &&
		(v.verdict === "corrupt" || v.verdict === "error") &&
		typeof v.error === "string"
	) {
		return { ok: false, verdict: v.verdict, error: v.error };
	}
	return null;
}

const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);
const minutes = (ms: number) => Math.round(ms / 60_000);
