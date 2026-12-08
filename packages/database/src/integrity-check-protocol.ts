import type { IntegrityCheckResult } from "./integrity-check-runner";

/**
 * The one-line protocol between integrity-check-child.ts and the runner.
 * Shared by both, so it must not import the runner's values (the child's
 * bundle would then embed the runner and its embedded copy of the child).
 */

/** Serialized size limit for a reported error; the runner keeps 64 KiB of stdout. */
export const MAX_REPORTED_ERROR_BYTES = 16 * 1024;
const TRUNCATED = " (truncated)";

/**
 * Shorten an error so its JSON encoding fits {@link MAX_REPORTED_ERROR_BYTES}.
 * Measured on the encoding because escaping can grow a string sixfold.
 */
export function boundReportedError(text: string): string {
	const fits = (s: string) =>
		Buffer.byteLength(JSON.stringify(s)) <= MAX_REPORTED_ERROR_BYTES;
	// Every character encodes to at least one byte, so nothing past the byte
	// limit can survive; cut there before encoding anything.
	const head = text.slice(0, MAX_REPORTED_ERROR_BYTES);
	if (head.length === text.length && fits(text)) return text;
	let cut = head;
	do {
		cut = cut.slice(0, Math.floor(cut.length * 0.75));
	} while (!fits(cut + TRUNCATED));
	return cut + TRUNCATED;
}

/**
 * Decode the child's last stdout line. A structured failure whose verdict is
 * missing or unrecognised counts as corrupt: masking real corruption as a
 * skip is the dangerous direction.
 *
 *   {"ok":true}                                   → ok
 *   {"ok":false,"verdict":"error","error":"…"}    → error
 *   {"ok":false,"verdict":"mystery","error":"…"}  → corrupt
 *   not JSON / no `error` string                  → null
 */
export function parseChildResult(stdout: string): IntegrityCheckResult | null {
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
	if (v.ok !== false || typeof v.error !== "string") return null;
	return {
		ok: false,
		verdict: v.verdict === "error" ? "error" : "corrupt",
		error: v.error,
	};
}
