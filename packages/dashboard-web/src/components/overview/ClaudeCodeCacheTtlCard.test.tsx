import { describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { ClaudeCodeCacheTtlCard } from "./ClaudeCodeCacheTtlCard";

function render(enabled: boolean | undefined): string {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, refetchOnMount: false } },
	});
	if (enabled !== undefined) {
		queryClient.setQueryData(["claude-code-cache-ttl"], { enabled });
	}
	return renderToStaticMarkup(
		<QueryClientProvider client={queryClient}>
			<ClaudeCodeCacheTtlCard />
		</QueryClientProvider>,
	);
}

/** The `disabled` attribute, not the `disabled:` Tailwind variants in the class list. */
const DISABLED = /\sdisabled=""/;

function switchMarkup(html: string): string {
	const match = html.match(/<button[^>]*role="switch"[^>]*>/);
	if (!match) throw new Error("no switch rendered");
	return match[0];
}

describe("ClaudeCodeCacheTtlCard", () => {
	it("names the setting and what it changes", () => {
		const html = render(false);
		expect(html).toContain("Claude Code Cache TTL");
		expect(html).toContain("1-hour cache");
		expect(html).toContain(
			"Raises default prompt-cache breakpoints to 1 hour on Claude Code main-conversation requests sent to Claude subscription accounts.",
		);
	});

	it("names the header it depends on, the cost and its independence from keep-alive", () => {
		const html = render(false);
		expect(html).toContain("CLAUDE_CODE_GATEWAY_HINT_HEADERS=1");
		expect(html).toContain("already names a TTL");
		expect(html).toContain("2x");
		expect(html).toContain("1.25x");
		expect(html).toContain("starts no keepalives");
	});

	it("shows the switch off when the setting is off", () => {
		const control = switchMarkup(render(false));
		expect(control).toContain('aria-checked="false"');
		expect(control).not.toMatch(DISABLED);
	});

	it("shows the switch on when the setting is on", () => {
		const control = switchMarkup(render(true));
		expect(control).toContain('aria-checked="true"');
		expect(control).not.toMatch(DISABLED);
	});

	it("disables the switch until the setting has loaded", () => {
		const control = switchMarkup(render(undefined));
		expect(control).toMatch(DISABLED);
	});
});
