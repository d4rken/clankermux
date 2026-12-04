import { describe, expect, it } from "bun:test";
import {
	modelRefusalOf,
	modelRefusalStopDetails,
	modelRefusalText,
} from "./model-refusal";

const NONE = { category: null, explanation: null };

describe("modelRefusalOf", () => {
	it("takes the category and explanation and nothing else", () => {
		const refusal = modelRefusalOf({
			type: "refusal",
			category: "cyber",
			explanation: "Not with this.",
			fallback_credit_token: "credit-secret",
			recommended_model: "claude-opus-5-5",
		});
		expect(refusal).toEqual({
			category: "cyber",
			explanation: "Not with this.",
		});
		expect(JSON.stringify(refusal)).not.toContain("credit-secret");
	});

	for (const stopDetails of [undefined, null, "cyber", 7, ["cyber"]])
		it(`reads nothing from ${JSON.stringify(stopDetails)}`, () => {
			expect(modelRefusalOf(stopDetails)).toEqual(NONE);
		});

	it("ignores blank and non-string fields", () => {
		expect(modelRefusalOf({ category: "  ", explanation: "" })).toEqual(NONE);
		expect(modelRefusalOf({ category: 3, explanation: { text: "x" } })).toEqual(
			NONE,
		);
	});
});

describe("modelRefusalStopDetails", () => {
	it("passes on only the fields that were named", () => {
		expect(
			modelRefusalStopDetails({ category: "cyber", explanation: null }),
		).toEqual({ type: "refusal", category: "cyber" });
		expect(
			modelRefusalStopDetails({
				category: null,
				explanation: "Not with this.",
			}),
		).toEqual({ type: "refusal", explanation: "Not with this." });
		expect(
			modelRefusalStopDetails({ category: "bio", explanation: "No." }),
		).toEqual({ type: "refusal", category: "bio", explanation: "No." });
	});

	it("is undefined when nothing was named", () => {
		expect(modelRefusalStopDetails(NONE)).toBeUndefined();
	});
});

describe("modelRefusalText", () => {
	it("prefers the explanation, then names the category", () => {
		expect(
			modelRefusalText({ category: "cyber", explanation: "Not with this." }),
		).toBe("Not with this.");
		expect(modelRefusalText({ category: "cyber", explanation: null })).toBe(
			"The model refused to answer (category cyber)",
		);
		expect(modelRefusalText(NONE)).toBe("The model refused to answer");
	});
});
