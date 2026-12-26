import { describe, expect, it } from "bun:test";
import {
	CLAUDE_MODEL_IDS,
	getModelDisplayName,
	getModelShortName,
	isValidModelId,
	LATEST_FABLE_MODEL,
	LATEST_HAIKU_MODEL,
	LATEST_OPUS_MODEL,
	LATEST_SONNET_MODEL,
} from "./models";

describe("Claude Opus 5.6 and Sonnet 5.6 registration", () => {
	it("exposes the model ids", () => {
		expect(CLAUDE_MODEL_IDS.OPUS_5_6).toBe("claude-opus-5-6");
		expect(CLAUDE_MODEL_IDS.SONNET_5_6).toBe("claude-sonnet-5-6");
	});

	it("are the latest opus and sonnet models", () => {
		expect(LATEST_OPUS_MODEL).toBe("claude-opus-5-6");
		expect(LATEST_SONNET_MODEL).toBe("claude-sonnet-5-6");
	});

	it("have human-readable display names", () => {
		expect(getModelDisplayName("claude-opus-5-6")).toBe("Claude Opus 5.6");
		expect(getModelDisplayName("claude-sonnet-5-6")).toBe("Claude Sonnet 5.6");
	});

	it("have short names for UI color mapping", () => {
		expect(getModelShortName("claude-opus-5-6")).toBe("claude-opus-5.6");
		expect(getModelShortName("claude-sonnet-5-6")).toBe("claude-sonnet-5.6");
	});

	it("are recognized as valid model ids", () => {
		expect(isValidModelId("claude-opus-5-6")).toBe(true);
		expect(isValidModelId("claude-sonnet-5-6")).toBe(true);
	});
});

describe("Claude Haiku 5.5 registration", () => {
	it("exposes the claude-haiku-5-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.HAIKU_5_5).toBe("claude-haiku-5-5");
	});

	it("is the latest haiku model", () => {
		expect(LATEST_HAIKU_MODEL).toBe("claude-haiku-5-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-haiku-5-5")).toBe("Claude Haiku 5.5");
	});

	it("has a short name for UI color mapping", () => {
		expect(getModelShortName("claude-haiku-5-5")).toBe("claude-haiku-5.5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-haiku-5-5")).toBe(true);
	});
});

describe("Claude Sonnet 5.5 registration", () => {
	it("exposes the claude-sonnet-5-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.SONNET_5_5).toBe("claude-sonnet-5-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
	});

	it("has a short name for UI color mapping", () => {
		expect(getModelShortName("claude-sonnet-5-5")).toBe("claude-sonnet-5.5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-sonnet-5-5")).toBe(true);
	});
});

describe("Claude Sonnet 5 registration", () => {
	it("exposes the claude-sonnet-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.SONNET_5).toBe("claude-sonnet-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-sonnet-5")).toBe("Claude Sonnet 5");
	});

	it("has a short name for UI color mapping", () => {
		expect(getModelShortName("claude-sonnet-5")).toBe("claude-sonnet-5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-sonnet-5")).toBe(true);
	});
});

describe("Claude Opus 5.5 registration", () => {
	it("exposes the claude-opus-5-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.OPUS_5_5).toBe("claude-opus-5-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-opus-5-5")).toBe("Claude Opus 5.5");
	});

	it("has a short name for UI color mapping", () => {
		// Dot-decimal for an x.y version — matches the Opus 4.8 precedent.
		expect(getModelShortName("claude-opus-5-5")).toBe("claude-opus-5.5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-opus-5-5")).toBe(true);
	});
});

describe("Claude Opus 5 registration", () => {
	it("exposes the claude-opus-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.OPUS_5).toBe("claude-opus-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-opus-5")).toBe("Claude Opus 5");
	});

	it("has a short name for UI color mapping", () => {
		// No dot-decimal — matches the Sonnet 5 / Fable 5 precedent.
		expect(getModelShortName("claude-opus-5")).toBe("claude-opus-5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-opus-5")).toBe(true);
	});
});

describe("Claude Opus 4.8 registration", () => {
	it("exposes the claude-opus-4-8 model id", () => {
		expect(CLAUDE_MODEL_IDS.OPUS_4_8).toBe("claude-opus-4-8");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-opus-4-8")).toBe("Claude Opus 4.8");
	});

	it("has a short name for UI color mapping", () => {
		expect(getModelShortName("claude-opus-4-8")).toBe("claude-opus-4.8");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-opus-4-8")).toBe(true);
	});
});

describe("Claude Fable 5 registration", () => {
	it("exposes the claude-fable-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.FABLE_5).toBe("claude-fable-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-fable-5")).toBe("Claude Fable 5");
	});

	it("has a short name for UI color mapping", () => {
		expect(getModelShortName("claude-fable-5")).toBe("claude-fable-5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-fable-5")).toBe(true);
	});
});

describe("Claude Mythos 5 registration", () => {
	it("exposes the claude-mythos-5 model id", () => {
		expect(CLAUDE_MODEL_IDS.MYTHOS_5).toBe("claude-mythos-5");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-mythos-5")).toBe("Claude Mythos 5");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-mythos-5")).toBe(true);
	});
});

describe("Claude Fable 5.1 registration", () => {
	it("exposes the claude-fable-5-1 model id", () => {
		expect(CLAUDE_MODEL_IDS.FABLE_5_1).toBe("claude-fable-5-1");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-fable-5-1")).toBe("Claude Fable 5.1");
	});

	it("has a short name for UI color mapping", () => {
		// Dot-decimal for an x.y version — matches the Opus 4.8 precedent.
		expect(getModelShortName("claude-fable-5-1")).toBe("claude-fable-5.1");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-fable-5-1")).toBe(true);
	});
});

describe("Claude Fable 5.2 and Mythos 5.2 registration", () => {
	it("exposes the 5.2 model ids", () => {
		expect(CLAUDE_MODEL_IDS.FABLE_5_2).toBe("claude-fable-5-2");
		expect(CLAUDE_MODEL_IDS.MYTHOS_5_2).toBe("claude-mythos-5-2");
	});

	it("makes Fable 5.2 the latest fable model", () => {
		expect(LATEST_FABLE_MODEL).toBe("claude-fable-5-2");
	});

	it("has human-readable display names", () => {
		expect(getModelDisplayName("claude-fable-5-2")).toBe("Claude Fable 5.2");
		expect(getModelDisplayName("claude-mythos-5-2")).toBe("Claude Mythos 5.2");
	});

	it("has dot-decimal short names for UI color mapping", () => {
		expect(getModelShortName("claude-fable-5-2")).toBe("claude-fable-5.2");
		expect(getModelShortName("claude-mythos-5-2")).toBe("claude-mythos-5.2");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-fable-5-2")).toBe(true);
		expect(isValidModelId("claude-mythos-5-2")).toBe(true);
	});
});

describe("Claude Mythos 5.1 registration", () => {
	it("exposes the claude-mythos-5-1 model id", () => {
		expect(CLAUDE_MODEL_IDS.MYTHOS_5_1).toBe("claude-mythos-5-1");
	});

	it("has a human-readable display name", () => {
		expect(getModelDisplayName("claude-mythos-5-1")).toBe("Claude Mythos 5.1");
	});

	it("has a short name for UI color mapping", () => {
		expect(getModelShortName("claude-mythos-5-1")).toBe("claude-mythos-5.1");
	});

	it("is recognized as a valid model id", () => {
		expect(isValidModelId("claude-mythos-5-1")).toBe(true);
	});
});

it.each([
	"__proto__",
	"constructor",
])("preserves unknown model label %s", (model) => {
	expect(getModelShortName(model)).toBe(model);
	expect(getModelDisplayName(model)).toBe(model);
});
