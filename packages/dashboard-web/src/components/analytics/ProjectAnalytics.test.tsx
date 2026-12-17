import { describe, expect, it } from "bun:test";
import type { AnalyticsResponse } from "@clankermux/types";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectAnalytics } from "./ProjectAnalytics";

type Row = NonNullable<AnalyticsResponse["projectBreakdown"]>[number];

const row: Row = {
	project: "slither",
	requests: 390,
	successRate: 100,
	planCostUsd: 31.37,
	apiCostUsd: 0,
	totalCostUsd: 31.37,
	totalTokens: 55_747_702,
	measuredRequests: 390,
	inferredRequests: 0,
	ambiguousRequests: 0,
	tokenBreakdown: {
		inputTokens: 227_559,
		cacheCreationInputTokens: 1_404_116,
		cacheReadInputTokens: 53_604_959,
		outputTokens: 511_068,
	},
};

function cellTexts(html: string, tag: "th" | "td"): string[] {
	const cell = new RegExp(`<${tag}(?:\\s[^>]*)?>(.*?)</${tag}>`, "g");
	return [...html.matchAll(cell)].map((m) =>
		(m[1] ?? "").replace(/<[^>]+>/g, ""),
	);
}

function render(rows: Row[]): (header: string) => string | undefined {
	const html = renderToStaticMarkup(
		<ProjectAnalytics projectBreakdown={rows} />,
	);
	const headers = cellTexts(html, "th");
	const values = cellTexts(html, "td");
	return (header) => values[headers.indexOf(header)];
}

describe("ProjectAnalytics token columns", () => {
	it("shows input, cache write, cache read and output beside the total", () => {
		const at = render([row]);

		expect(at("Input")).toBe((227_559).toLocaleString());
		expect(at("Cache Write")).toBe((1_404_116).toLocaleString());
		expect(at("Cache Read")).toBe((53_604_959).toLocaleString());
		expect(at("Output")).toBe((511_068).toLocaleString());
		expect(at("Total")).toBe((55_747_702).toLocaleString());
	});

	it("shows a placeholder, not 0, when the server sent no split", () => {
		const { tokenBreakdown: _omitted, ...legacy } = row;
		const at = render([legacy]);

		for (const header of ["Input", "Cache Write", "Cache Read", "Output"]) {
			expect(at(header)).toBe("—");
		}
		expect(at("Total")).toBe((55_747_702).toLocaleString());
	});
});
