import { Database } from "bun:sqlite";
import { boundReportedError } from "./integrity-check-protocol";
import type {
	IntegrityCheckKind,
	IntegrityCheckResult,
} from "./integrity-check-runner";
import { isCorruptionError } from "./sqlite-error";

/**
 * Child-process entry for integrity checks: `<script> <absDbPath> <quick|full>`.
 * Writes exactly one {@link IntegrityCheckResult} JSON line to stdout. Started
 * and, at its cap, SIGKILLed by `runIntegrityCheckInChild`.
 */

/** Rows of `foreign_key_check` read: enough to describe 5 and see a 6th. */
const FK_SAMPLE_ROWS = 6;
const FK_DESCRIBED_ROWS = 5;

function report(result: IntegrityCheckResult): void {
	const bounded = result.ok
		? result
		: { ...result, error: boundReportedError(result.error) };
	process.stdout.write(`${JSON.stringify(bounded)}\n`);
}

function check(dbPath: string, kind: IntegrityCheckKind): IntegrityCheckResult {
	const db = new Database(dbPath, { readonly: true });
	db.exec("PRAGMA busy_timeout = 10000");

	if (kind === "quick") {
		const row = db.query("PRAGMA quick_check").get() as { quick_check: string };
		return row.quick_check === "ok"
			? { ok: true }
			: { ok: false, verdict: "corrupt", error: row.quick_check };
	}

	const integrityRows = db.query("PRAGMA integrity_check").all() as Array<{
		integrity_check: string;
	}>;
	const integrityMsg = integrityRows.map((r) => r.integrity_check).join("\n");
	if (integrityMsg !== "ok") {
		return {
			ok: false,
			verdict: "corrupt",
			error: `integrity_check: ${integrityMsg}`,
		};
	}

	const fkRows = db
		.query(`SELECT * FROM pragma_foreign_key_check LIMIT ${FK_SAMPLE_ROWS}`)
		.all() as Array<Record<string, unknown>>;
	if (fkRows.length === 0) return { ok: true };
	const more = fkRows.length > FK_DESCRIBED_ROWS ? " (more)" : "";
	return {
		ok: false,
		verdict: "corrupt",
		error: `foreign_key_check: ${JSON.stringify(fkRows.slice(0, FK_DESCRIBED_ROWS))}${more}`,
	};
}

const [dbPath, kind] = process.argv.slice(2);
try {
	if (!dbPath || (kind !== "quick" && kind !== "full")) {
		throw new Error(
			`usage: <dbPath> <quick|full>, got ${process.argv.slice(2)}`,
		);
	}
	report(check(dbPath, kind));
} catch (err) {
	report({
		ok: false,
		verdict: isCorruptionError(err) ? "corrupt" : "error",
		error: err instanceof Error ? err.message : String(err),
	});
}
