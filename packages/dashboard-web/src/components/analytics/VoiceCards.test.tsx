import { describe, expect, it } from "bun:test";
import type {
	VoiceSessionRecord,
	VoiceSummaryResponse,
} from "@clankermux/types";
import { renderToStaticMarkup } from "react-dom/server";
import {
	connectedMinutes,
	VoiceSessionsCard,
	VoiceSummaryCard,
} from "./VoiceCards";

const text = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

const T0 = 1_766_000_000_000;

function session(over: Partial<VoiceSessionRecord> = {}): VoiceSessionRecord {
	return {
		id: "vs_1",
		apiKeyId: "key-1",
		apiKeyName: "cnc-relay",
		accountId: "codex-1",
		accountName: "codex-main",
		backend: "gpt-live",
		callId: "call_1",
		startedAt: T0,
		connectedAt: T0 + 2_000,
		endedAt: T0 + 300_000,
		closeReason: "controller_closed",
		connectedSeconds: 298,
		delegationCount: 3,
		metadataClientRef: null,
		...over,
	};
}

function summary(
	over: Partial<VoiceSummaryResponse> = {},
): VoiceSummaryResponse {
	return {
		days: 7,
		since: T0 - 7 * 86_400_000,
		accounts: [
			{
				accountId: "codex-1",
				accountName: "codex-main",
				sessionCount: 4,
				connectedSessionCount: 3,
				connectedSeconds: 754,
			},
			{
				accountId: "codex-2",
				accountName: "codex-spare",
				sessionCount: 1,
				connectedSessionCount: 0,
				connectedSeconds: 0,
			},
		],
		totals: {
			sessionCount: 5,
			connectedSessionCount: 3,
			connectedSeconds: 754,
		},
		...over,
	};
}

const sessionsCard = (
	props: Partial<Parameters<typeof VoiceSessionsCard>[0]> = {},
) =>
	renderToStaticMarkup(
		<VoiceSessionsCard
			sessions={[]}
			hasMore={false}
			loadingMore={false}
			onLoadMore={() => {}}
			{...props}
		/>,
	);

describe("connectedMinutes", () => {
	it("renders seconds as minutes with one decimal", () => {
		expect(connectedMinutes(754)).toBe("12.6");
		expect(connectedMinutes(0)).toBe("0.0");
	});
});

describe("VoiceSummaryCard", () => {
	it("says so when the period has no sessions", () => {
		const out = text(
			renderToStaticMarkup(
				<VoiceSummaryCard
					data={summary({
						accounts: [],
						totals: {
							sessionCount: 0,
							connectedSessionCount: 0,
							connectedSeconds: 0,
						},
					})}
				/>,
			),
		);
		expect(out).toContain("Voice by account");
		expect(out).toContain("No voice sessions in this period");
		expect(out).not.toContain("Connected minutes");
	});

	it("lists connected minutes per account with the period's totals", () => {
		const html = renderToStaticMarkup(<VoiceSummaryCard data={summary()} />);
		const out = text(html);
		expect(html).toContain('aria-label="Voice by account"');
		expect(out).toContain("5 sessions · 3 connected · 12.6 connected minutes");
		expect(out).toContain("Account Sessions Calls connected Connected minutes");
		expect(out).toContain("codex-main 4 3 12.6");
		expect(out).toContain("codex-spare 1 0 0.0");
	});

	it("reports a failed read instead of an empty period", () => {
		const out = text(
			renderToStaticMarkup(
				<VoiceSummaryCard
					data={undefined}
					unavailableReason="Voice summary unavailable"
				/>,
			),
		);
		expect(out).toContain("Voice summary unavailable");
		expect(out).not.toContain("No voice sessions");
	});
});

describe("VoiceSessionsCard", () => {
	it("says so when no session was recorded", () => {
		const out = text(sessionsCard());
		expect(out).toContain("Recent voice sessions");
		expect(out).toContain("No voice sessions yet");
		expect(out).not.toContain("Load more");
	});

	it("lists each session's account, key, close reason, minutes and delegations", () => {
		const html = sessionsCard({
			sessions: [
				session(),
				session({
					id: "vs_2",
					apiKeyName: null,
					connectedAt: null,
					endedAt: T0 + 10_000,
					closeReason: "setup_timeout",
					connectedSeconds: 0,
					delegationCount: 0,
				}),
			],
		});
		const out = text(html);
		expect(html).toContain('aria-label="Recent voice sessions"');
		expect(out).toContain(
			"Started Duration Account Client key Close reason Connected minutes Delegations",
		);
		expect(out).toContain("5.0m codex-main cnc-relay Client closed 5.0 3");
		expect(out).toContain("10.0s codex-main — Setup timeout 0.0 0");
		expect(html).toContain('title="vs_2"');
	});

	it("marks a live session and keeps an unknown close reason as sent", () => {
		const out = text(
			sessionsCard({
				sessions: [
					session({
						id: "vs_live",
						endedAt: null,
						closeReason: null,
						connectedSeconds: null,
						delegationCount: 1,
					}),
					session({ id: "vs_odd", closeReason: "brand_new_reason" }),
				],
			}),
		);
		expect(out).toContain("— codex-main cnc-relay Live — 1");
		expect(out).toContain("brand_new_reason");
	});

	it("offers Load more only while another page exists", () => {
		const withMore = sessionsCard({ sessions: [session()], hasMore: true });
		expect(withMore).toContain(">Load more</button>");

		const fetching = text(
			sessionsCard({ sessions: [session()], hasMore: true, loadingMore: true }),
		);
		expect(fetching).toContain("Loading...");
		expect(fetching).not.toContain("Load more");

		expect(sessionsCard({ sessions: [session()] })).not.toContain("Load more");
	});
});
