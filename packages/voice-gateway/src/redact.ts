/** Log text from provider bodies and exceptions, with credentials and addresses masked. */

const MAX_CHARS = 200;

/**
 * `"Bearer eyJhbGciOi.eyJzdWIi.sig for a@b.example"` becomes
 * `"Bearer [redacted] for [email]"`; any value becomes at most 200 characters.
 */
export function redactForLog(value: unknown): string {
	const text =
		value instanceof Error ? `${value.name}: ${value.message}` : String(value);
	return text
		.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
		.replace(/eyJ[\w-]*\.[\w-]+\.[\w-]*/g, "[jwt]")
		.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
		.replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[redacted]")
		.slice(0, MAX_CHARS);
}
