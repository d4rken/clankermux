import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { VoiceSessionChip } from "./VoiceSessionChip";

describe("VoiceSessionChip", () => {
	it("links to Analytics › Voice and names the session", () => {
		const html = renderToStaticMarkup(
			<MemoryRouter>
				<VoiceSessionChip sessionId="vs_abc" />
			</MemoryRouter>,
		);
		expect(html).toContain('href="/analytics?tab=voice"');
		expect(html).toContain(">Voice</a>");
		expect(html).toContain("voice session vs_abc");
	});
});
