/** Stand-in child that reports which file its DB argument names. */
import { realpathSync } from "node:fs";

process.stdout.write(
	`${JSON.stringify({ ok: false, verdict: "error", error: realpathSync(process.argv[2] as string) })}\n`,
);
