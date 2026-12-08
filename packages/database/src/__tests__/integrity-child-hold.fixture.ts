/**
 * Stand-in for integrity-check-child.ts that holds a WAL read snapshot and
 * never finishes on its own: it opens the DB, pins a snapshot, signals
 * `<db>.ready`, then runs a CPU-bound statement inside the same read
 * transaction until the runner kills it.
 */
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

const dbPath = process.argv[2] as string;
const db = new Database(dbPath, { readonly: true });
db.exec("BEGIN");
db.query("SELECT count(*) FROM sqlite_master").get();
writeFileSync(`${dbPath}.ready`, "");
db.query(
	"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000000) SELECT count(*) FROM c",
).get();
process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
