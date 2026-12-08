/**
 * Stand-in child that writes 1 MiB to stderr before its result line, far past
 * a pipe buffer, so a parent that only read after exit would block it.
 */
process.stderr.write("e".repeat(1024 * 1024));
process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
