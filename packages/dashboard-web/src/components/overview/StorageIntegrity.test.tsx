import { describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { StorageInfoResponse } from "../../api";
import { queryKeys } from "../../lib/query-keys";
import { StorageIntegritySection } from "./StorageIntegrity";

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function storageInfo(
	overrides: Partial<StorageInfoResponse> = {},
): StorageInfoResponse {
	return {
		db_bytes: 1024,
		wal_bytes: 0,
		integrity_status: "ok",
		integrity_running_kind: null,
		last_integrity_check_at: null,
		last_integrity_error: null,
		last_quick_check_at: null,
		last_quick_result: null,
		last_quick_attempt_at: null,
		last_quick_skip_reason: null,
		last_full_check_at: ago(DAY / 2),
		last_full_result: "ok",
		last_full_attempt_at: ago(DAY / 2),
		last_full_skip_reason: null,
		full_check_overdue: false,
		first_observed_at: ago(10 * DAY),
		orphan_pages: null,
		last_retention_sweep_at: null,
		null_account_rows_24h: 0,
		...overrides,
	};
}

function textOf(info: StorageInfoResponse): string {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, refetchOnMount: false } },
	});
	client.setQueryData(queryKeys.storage(), info);
	return renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<StorageIntegritySection />
		</QueryClientProvider>,
	)
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

describe("StorageIntegritySection", () => {
	it("calls the database verified after a recent full check", () => {
		const text = textOf(storageInfo());
		expect(text).toContain("Database integrity verified");
		expect(text).toContain("Healthy");
	});

	it("shows an overdue full check with its reason and the last verified time", () => {
		const text = textOf(
			storageInfo({
				integrity_status: "skipped",
				full_check_overdue: true,
				last_full_check_at: ago(3.5 * DAY),
				last_full_skip_reason:
					"Stopped at the 44 min time limit; recent checks took 21–23 min.",
			}),
		);
		expect(text).toContain("Database integrity not verified for 3 days");
		expect(text).toContain(
			"Stopped at the 44 min time limit; recent checks took 21–23 min.",
		);
		expect(text).toContain("Last verified full check");
		expect(text).toContain("Overdue");
	});

	it("says never verified when no full check ever completed", () => {
		const text = textOf(
			storageInfo({
				integrity_status: "skipped",
				full_check_overdue: true,
				last_full_check_at: null,
				last_full_result: null,
				last_full_skip_reason:
					"Did not start: the write-ahead log was already 530 MiB.",
			}),
		);
		expect(text).toContain("Database integrity never verified");
		expect(text).toContain("No full check has completed yet");
	});

	it("keeps corruption ahead of an overdue check", () => {
		const text = textOf(
			storageInfo({
				integrity_status: "corrupt",
				full_check_overdue: true,
				last_integrity_error: "integrity_check: row 7 missing",
			}),
		);
		expect(text).toContain("Database corruption detected");
		expect(text).not.toContain("Overdue");
	});

	it("does not call a quick-only pass verified", () => {
		const text = textOf(
			storageInfo({
				last_full_check_at: null,
				last_full_result: null,
				last_full_attempt_at: null,
				last_quick_check_at: ago(60_000),
				last_quick_attempt_at: ago(60_000),
				last_quick_result: "ok",
			}),
		);
		expect(text).toContain("Quick check passed");
		expect(text).toContain("full check still pending");
		expect(text).not.toContain("Database integrity verified");
	});

	it("labels the quick check as on demand when none has run", () => {
		expect(textOf(storageInfo())).toContain("on demand only");
	});

	it("names the daily schedule while unchecked", () => {
		const text = textOf(
			storageInfo({
				integrity_status: "unchecked",
				last_full_check_at: null,
				last_full_result: null,
				last_full_attempt_at: null,
			}),
		);
		expect(text).toContain("Daily full check runs at 06:30.");
	});
});
