/**
 * Stand-in child that reports corruption and then keeps running, so the
 * runner has to kill it after a verdict is already on stdout.
 */
import { Database } from "bun:sqlite";

process.stdout.write(
	`${JSON.stringify({ ok: false, verdict: "corrupt", error: "integrity_check: fixture corruption" })}\n`,
);
new Database(":memory:")
	.query(
		"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c",
	)
	.get();
