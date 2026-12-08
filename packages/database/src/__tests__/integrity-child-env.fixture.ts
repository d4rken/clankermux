/**
 * Stand-in child, launched through the embedded (stdin) path, that reports
 * whether a `.env` near it leaked into its environment. A leaked
 * `bunfig.toml` preload shows up as the marker file it writes.
 */
process.stdout.write(
	`${JSON.stringify({
		ok: false,
		verdict: "error",
		error: JSON.stringify({ poison: process.env.CMX_FIXTURE_POISON ?? null }),
	})}\n`,
);
