/**
 * Tests for runIntegrityCheckInChild and its pure helpers.
 *
 * Most cases run the real child (integrity-check-child.ts, source mode) against
 * temp DBs. The kill, WAL and protocol cases use stand-in children from the
 * `integrity-child-*.fixture.ts` files, because a real check on a small DB
 * finishes in milliseconds and cannot be held open.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { tempDbTracker } from "@clankermux/test-support";
import {
	boundReportedError,
	MAX_REPORTED_ERROR_BYTES,
	parseChildResult,
} from "../integrity-check-protocol";
import {
	createStopLatch,
	INTEGRITY_CAP_CEILING_MS,
	INTEGRITY_CAP_FLOOR_MS,
	integrityCheckCapMs,
	killActiveIntegrityChildren,
	runIntegrityCheckInChild,
} from "../integrity-check-runner";
import { isInMemoryDbPath } from "../paths";

const tmpDb = tempDbTracker("test-integrity-child");
const extraDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
	for (const db of openDbs.splice(0)) {
		try {
			db.close();
		} catch {
			// already closed
		}
	}
	tmpDb.cleanup();
	for (const dir of extraDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const fixture = (name: string) =>
	join(import.meta.dir, `integrity-child-${name}.fixture.ts`);

const MIN = 60_000;

/** A WAL-mode DB with a writer that never checkpoints on its own. */
function walDbWithWriter(): { path: string; writer: Database } {
	const path = tmpDb.next();
	const writer = new Database(path);
	openDbs.push(writer);
	writer.exec("PRAGMA journal_mode = WAL");
	writer.exec("PRAGMA busy_timeout = 0");
	writer.exec("PRAGMA wal_autocheckpoint = 0");
	writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v BLOB)");
	writer.exec("INSERT INTO t (v) VALUES (zeroblob(100))");
	writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	return { path, writer };
}

function checkpoint(db: Database): { busy: number; log: number } {
	return db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
		busy: number;
		log: number;
	};
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
		await Bun.sleep(20);
	}
}

describe("runIntegrityCheckInChild: the cap really stops the scan", () => {
	it("releases the WAL read snapshot by the time it reports a timeout", async () => {
		const { path, writer } = walDbWithWriter();
		const run = runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 1500,
			testOverrides: { scriptPath: fixture("hold") },
		});
		await waitForFile(`${path}.ready`);

		// A newer committed frame that the child's snapshot predates: the
		// checkpoint cannot reset the WAL while that snapshot is held.
		writer.exec("INSERT INTO t (v) VALUES (zeroblob(100))");
		expect(checkpoint(writer).busy).toBe(1);

		const result = await run;
		const after = checkpoint(writer);
		expect(after.busy).toBe(0);
		expect(after.log).toBe(0);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("timeout");
		expect(result.exitSignal).toBe("SIGKILL");
	}, 20_000);
});

describe("runIntegrityCheckInChild: WAL pressure", () => {
	it("refuses to start when the WAL is already over the limit", async () => {
		const { path, writer } = walDbWithWriter();
		writer.exec("INSERT INTO t (v) VALUES (zeroblob(65536))");

		const result = await runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 10_000,
			walLimitBytes: 32 * 1024,
			testOverrides: { scriptPath: fixture("hold") },
		});

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("wal-pressure");
		expect(result.spawned).toBe(false);
		expect(result.walBytes).toBeGreaterThan(32 * 1024);
		expect(existsSync(`${path}.ready`)).toBe(false);
	});

	it("kills a running check once the WAL crosses the limit", async () => {
		const { path, writer } = walDbWithWriter();
		const limit = 256 * 1024;
		const run = runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 15_000,
			walLimitBytes: limit,
			walPollMs: 50,
			testOverrides: { scriptPath: fixture("hold") },
		});
		await waitForFile(`${path}.ready`);
		for (let i = 0; i < 100; i++) {
			writer.exec("INSERT INTO t (v) VALUES (zeroblob(8192))");
		}

		const result = await run;
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("wal-pressure");
		expect(result.spawned).toBe(true);
		expect(result.exitSignal).toBe("SIGKILL");
		expect(result.walBytes).toBeGreaterThan(limit);
		expect(checkpoint(writer).busy).toBe(0);
	}, 20_000);
});

describe("runIntegrityCheckInChild: protocol", () => {
	it("reports ok for a sound database", async () => {
		const path = tmpDb.next();
		const db = new Database(path);
		db.exec("CREATE TABLE p (id INTEGER PRIMARY KEY)");
		db.exec("CREATE INDEX p_id ON p (id)");
		db.close();

		for (const kind of ["quick", "full"] as const) {
			const result = await runIntegrityCheckInChild(path, {
				kind,
				capMs: 30_000,
			});
			expect(result).toMatchObject({ ok: true, spawned: true });
		}
	});

	it("reports corrupt from integrity_check without running the FK check", async () => {
		const path = tmpDb.next();
		const db = new Database(path);
		db.exec("PRAGMA foreign_keys = OFF");
		db.exec("CREATE TABLE p (id INTEGER PRIMARY KEY)");
		db.exec("CREATE TABLE c (pid INTEGER REFERENCES p(id), v TEXT)");
		db.exec("CREATE INDEX c_v ON c (v)");
		const insert = db.prepare("INSERT INTO c (pid, v) VALUES (?, ?)");
		for (let i = 0; i < 2000; i++) insert.run(i + 1, `value-${i}`);
		const { rootpage } = db
			.query("SELECT rootpage FROM sqlite_master WHERE name = 'c_v'")
			.get() as { rootpage: number };
		const pageSize = (
			db.query("PRAGMA page_size").get() as { page_size: number }
		).page_size;
		db.close();

		// Overwrite the index's root page with garbage.
		const fd = openSync(path, "r+");
		writeSync(
			fd,
			Buffer.alloc(pageSize, 0x5a),
			0,
			pageSize,
			(rootpage - 1) * pageSize,
		);
		closeSync(fd);

		const result = await runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 30_000,
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("corrupt");
		expect(result.error).not.toContain("foreign_key_check");

		const quick = await runIntegrityCheckInChild(path, {
			kind: "quick",
			capMs: 30_000,
		});
		expect(quick).toMatchObject({ ok: false, verdict: "corrupt" });
	});

	it("reports a file that is not a database as corrupt, not as an error", async () => {
		const path = tmpDb.next();
		writeFileSync(path, Buffer.alloc(64 * 1024, 0x5a));

		for (const kind of ["quick", "full"] as const) {
			const result = await runIntegrityCheckInChild(path, {
				kind,
				capMs: 30_000,
			});
			expect(result).toMatchObject({ ok: false, verdict: "corrupt" });
		}
	});

	it("describes FK violations from a bounded read", async () => {
		const path = tmpDb.next();
		const db = new Database(path);
		db.exec("PRAGMA foreign_keys = OFF");
		db.exec("CREATE TABLE p (id INTEGER PRIMARY KEY)");
		db.exec("CREATE TABLE c (pid INTEGER REFERENCES p(id))");
		for (let i = 1; i <= 8; i++) db.exec(`INSERT INTO c VALUES (${i})`);
		db.close();

		const result = await runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 30_000,
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("corrupt");
		expect(result.error).toContain("foreign_key_check");
		expect(result.error).toContain("(more)");
		const described = result.error.match(/"table":"c"/g) ?? [];
		expect(described.length).toBe(5);
	});

	it("reports error, not corrupt, for a missing database file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "integrity-missing-"));
		extraDirs.push(dir);
		const result = await runIntegrityCheckInChild(join(dir, "absent.db"), {
			kind: "quick",
			capMs: 30_000,
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("error");
	});

	it("reports error when the child breaks the output protocol", async () => {
		const path = tmpDb.next();
		new Database(path).close();
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const result = await runIntegrityCheckInChild(path, {
			kind: "quick",
			capMs: 30_000,
			testOverrides: { scriptPath: fixture("junk") },
		});
		const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
		warn.mockRestore();
		expect(logged).toContain("fixture: wrote junk");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("error");
		// stderr goes to the log, never into the recorded (and served) reason.
		expect(result.error).toBe(
			"integrity check child gave no result (exit code 0)",
		);
	});

	it("drains a child that writes far past a pipe buffer to stderr", async () => {
		const path = tmpDb.next();
		new Database(path).close();
		const result = await runIntegrityCheckInChild(path, {
			kind: "quick",
			capMs: 15_000,
			testOverrides: { scriptPath: fixture("noisy") },
		});
		expect(result).toMatchObject({ ok: true });
	}, 20_000);

	it("keeps a corruption verdict the child printed before it was killed", async () => {
		const path = tmpDb.next();
		new Database(path).close();
		const result = await runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 1000,
			testOverrides: { scriptPath: fixture("corrupt-then-hang") },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.verdict).toBe("corrupt");
		expect(result.error).toContain("fixture corruption");
	}, 15_000);
});

describe("runIntegrityCheckInChild: paths and environment", () => {
	it("checks the same file for a relative path, whatever the child's cwd", async () => {
		const path = tmpDb.next();
		new Database(path).close();
		const rel = relative(process.cwd(), path);
		expect(rel.startsWith("/")).toBe(false);

		const result = await runIntegrityCheckInChild(rel, {
			kind: "quick",
			capMs: 15_000,
			testOverrides: { scriptPath: fixture("echo-path") },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toBe(realpathSync(path));
	});

	it("does not load a bunfig.toml or .env from around its working directory", async () => {
		const path = tmpDb.next();
		new Database(path).close();
		const parent = mkdtempSync(join(tmpdir(), "integrity-env-parent-"));
		extraDirs.push(parent);
		const marker = join(parent, "preload-ran");
		writeFileSync(join(parent, ".env"), "CMX_FIXTURE_POISON=1\n");
		writeFileSync(
			join(parent, "preload.ts"),
			`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`,
		);
		writeFileSync(join(parent, "bunfig.toml"), 'preload = ["./preload.ts"]\n');

		const result = await runIntegrityCheckInChild(path, {
			kind: "quick",
			capMs: 15_000,
			testOverrides: {
				embeddedCode: readFileSync(fixture("env"), "utf8"),
				runDirParent: parent,
			},
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(JSON.parse(result.error)).toEqual({ poison: null });
		expect(existsSync(marker)).toBe(false);
	});
});

describe("child result protocol", () => {
	it("bounds a huge error so the whole result line fits the kept stdout", () => {
		// Control characters escape to six bytes each in JSON.
		for (const huge of ["\u0001".repeat(200_000), "é".repeat(200_000)]) {
			const error = boundReportedError(huge);
			expect(error.endsWith(" (truncated)")).toBe(true);
			expect(Buffer.byteLength(JSON.stringify(error))).toBeLessThanOrEqual(
				MAX_REPORTED_ERROR_BYTES,
			);
			const line = JSON.stringify({ ok: false, verdict: "corrupt", error });
			expect(Buffer.byteLength(line)).toBeLessThan(64 * 1024);
			expect(parseChildResult(line)).toMatchObject({ verdict: "corrupt" });
		}
		expect(boundReportedError("row 7 missing")).toBe("row 7 missing");
	});

	it("treats a structured failure with an unknown or missing verdict as corrupt", () => {
		expect(
			parseChildResult('{"ok":false,"verdict":"mystery","error":"x"}'),
		).toEqual({ ok: false, verdict: "corrupt", error: "x" });
		expect(parseChildResult('{"ok":false,"error":"legacy"}')).toEqual({
			ok: false,
			verdict: "corrupt",
			error: "legacy",
		});
		expect(
			parseChildResult('{"ok":false,"verdict":"error","error":"io"}'),
		).toEqual({ ok: false, verdict: "error", error: "io" });
		expect(parseChildResult('{"ok":false}')).toBeNull();
		expect(parseChildResult("not json")).toBeNull();
		expect(parseChildResult('noise\n{"ok":true}\n')).toEqual({ ok: true });
	});
});

describe("isInMemoryDbPath", () => {
	it("matches only what bun:sqlite opens as a private in-memory database", () => {
		expect(isInMemoryDbPath(":memory:")).toBe(true);
		expect(isInMemoryDbPath("")).toBe(true);
		// Opened without SQLITE_OPEN_URI: these are literal disk filenames.
		expect(isInMemoryDbPath("file::memory:")).toBe(false);
		expect(isInMemoryDbPath("file:x.db?mode=memory")).toBe(false);
		expect(isInMemoryDbPath("/var/db/clankermux.db")).toBe(false);
	});
});

describe("runIntegrityCheckInChild: lifecycle", () => {
	it("watches the WAL of a symlink's target", async () => {
		const { path, writer } = walDbWithWriter();
		writer.exec("INSERT INTO t (v) VALUES (zeroblob(65536))");
		const link = `${path}.link`;
		symlinkSync(path, link);

		const result = await runIntegrityCheckInChild(link, {
			kind: "full",
			capMs: 10_000,
			walLimitBytes: 32 * 1024,
			testOverrides: { scriptPath: fixture("hold") },
		});

		expect(result).toMatchObject({
			ok: false,
			verdict: "wal-pressure",
			spawned: false,
		});
	});

	it("kills a running child on shutdown, releasing its snapshot", async () => {
		const { path, writer } = walDbWithWriter();
		const run = runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 30_000,
			testOverrides: { scriptPath: fixture("hold") },
		});
		await waitForFile(`${path}.ready`);
		writer.exec("INSERT INTO t (v) VALUES (zeroblob(100))");

		killActiveIntegrityChildren();
		const result = await run;

		expect(checkpoint(writer).busy).toBe(0);
		expect(result).toMatchObject({ ok: false, exitSignal: "SIGKILL" });
	}, 20_000);

	it("gives up on a child that does not exit after SIGKILL", async () => {
		const { path } = walDbWithWriter();
		const run = runIntegrityCheckInChild(path, {
			kind: "full",
			capMs: 500,
			testOverrides: {
				scriptPath: fixture("hold"),
				ignoreKill: true,
				killGraceMs: 300,
			},
		});
		await waitForFile(`${path}.ready`);

		const result = await run;
		killActiveIntegrityChildren();

		expect(result).toMatchObject({ ok: false, verdict: "error" });
		if (result.ok) return;
		expect(result.error).toContain("did not exit");
	}, 20_000);
});

describe("integrityCheckCapMs", () => {
	it("uses the ceiling with no completed check on record", () => {
		expect(
			integrityCheckCapMs({ recentDurationsMs: [], lastSkipCause: null }),
		).toBe(INTEGRITY_CAP_CEILING_MS);
	});

	it("allows twice the median of recent completed checks", () => {
		expect(
			integrityCheckCapMs({
				recentDurationsMs: [21 * MIN, 23 * MIN, 22 * MIN],
				lastSkipCause: null,
			}),
		).toBe(44 * MIN);
	});

	it("never goes below the floor or above the ceiling", () => {
		expect(
			integrityCheckCapMs({
				recentDurationsMs: [2 * MIN],
				lastSkipCause: null,
			}),
		).toBe(INTEGRITY_CAP_FLOOR_MS);
		expect(
			integrityCheckCapMs({
				recentDurationsMs: [40 * MIN, 45 * MIN, 50 * MIN],
				lastSkipCause: null,
			}),
		).toBe(INTEGRITY_CAP_CEILING_MS);
	});

	it("uses the ceiling right after a timeout", () => {
		expect(
			integrityCheckCapMs({
				recentDurationsMs: [21 * MIN, 23 * MIN, 22 * MIN],
				lastSkipCause: "timeout",
			}),
		).toBe(INTEGRITY_CAP_CEILING_MS);
	});
});

describe("createStopLatch", () => {
	it("keeps the first stop reason", () => {
		const latch = createStopLatch();
		expect(latch.reason).toBeNull();
		expect(latch.set("wal-pressure")).toBe(true);
		expect(latch.set("timeout")).toBe(false);
		expect(latch.reason).toBe("wal-pressure");
	});
});
