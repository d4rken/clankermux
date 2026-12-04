/**
 * What a reply that ended on Anthropic's `stop_reason: "refusal"` says about
 * why, read from its `stop_details`. Only these two fields are taken:
 * `stop_details` also carries a `fallback_credit_token` that belongs to the
 * client that received it upstream and must never travel further.
 */
export interface ModelRefusal {
	/** Why the safety classifiers stopped the reply, e.g. `"cyber"`. */
	category: string | null;
	explanation: string | null;
}

const nonblank = (value: unknown): string | null =>
	typeof value === "string" && value.trim() ? value : null;

/**
 *   { type: "refusal", category: "cyber", fallback_credit_token: "…" } -> { category: "cyber", explanation: null }
 *   null                                                              -> { category: null, explanation: null }
 */
export function modelRefusalOf(stopDetails: unknown): ModelRefusal {
	const details =
		stopDetails && typeof stopDetails === "object"
			? (stopDetails as Record<string, unknown>)
			: {};
	return {
		category: nonblank(details.category),
		explanation: nonblank(details.explanation),
	};
}

/**
 * The `stop_details` a refusal is passed on with: only the fields of
 * {@link ModelRefusal} it named, or undefined when it named neither.
 */
export function modelRefusalStopDetails(
	refusal: ModelRefusal,
): Record<string, string> | undefined {
	if (refusal.category === null && refusal.explanation === null)
		return undefined;
	return {
		type: "refusal",
		...(refusal.category !== null ? { category: refusal.category } : {}),
		...(refusal.explanation !== null
			? { explanation: refusal.explanation }
			: {}),
	};
}

/**
 * The words a client is shown for a refusal: the upstream's explanation when
 * it gave one.
 *
 *   { category: "cyber", explanation: null } -> "The model refused to answer (category cyber)"
 *   { category: null, explanation: null }    -> "The model refused to answer"
 */
export function modelRefusalText(refusal: ModelRefusal): string {
	return (
		refusal.explanation ??
		`The model refused to answer${refusal.category ? ` (category ${refusal.category})` : ""}`
	);
}
