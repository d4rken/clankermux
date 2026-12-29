import { useEffect, useState } from "react";
import type { TimeRange } from "../../../constants";
import { useVoiceSessions, useVoiceSummary } from "../../../hooks/queries";
import {
	dataAvailability,
	staleAgeLabel,
} from "../../../lib/data-availability";
import { subscribePoolClock } from "../../../lib/pool-clock";
import { AnalyticsControls } from "../AnalyticsControls";
import { VoiceSessionsCard, VoiceSummaryCard } from "../VoiceCards";
import type { VoiceTabProps } from "./types";

/** The summary endpoint counts whole days, so only day-sized ranges are offered. */
const VOICE_RANGE_DAYS: Partial<Record<TimeRange, number>> = {
	"24h": 1,
	"7d": 7,
	"30d": 30,
};
const VOICE_RANGES = Object.keys(VOICE_RANGE_DAYS) as TimeRange[];

/** Realtime voice sessions: per-account totals over the period, then the recent list. */
export function VoiceTab({ range, onRangeChange }: VoiceTabProps) {
	const days = VOICE_RANGE_DAYS[range] ?? 7;

	const summaryQuery = useVoiceSummary(days);
	const summaryAvailability = dataAvailability(
		summaryQuery,
		summaryQuery.isLoading,
	);

	const sessionsQuery = useVoiceSessions();
	const sessions = sessionsQuery.data?.pages.flatMap((page) => page.sessions);
	const sessionsAvailability = dataAvailability(
		sessionsQuery,
		sessionsQuery.isLoading,
	);

	const [now, setNow] = useState(() => Date.now());
	useEffect(() => subscribePoolClock(setNow), []);
	const staleNote = (availability: typeof summaryAvailability) =>
		availability.state === "stale"
			? `Last updated ${staleAgeLabel(availability.lastUpdatedAt, now)}`
			: undefined;

	return (
		<div className="space-y-section">
			<AnalyticsControls
				timeRange={range}
				setTimeRange={onRangeChange}
				ranges={VOICE_RANGES}
				refresh={{
					loading: summaryQuery.isFetching || sessionsQuery.isFetching,
					onRefresh: () => {
						void summaryQuery.refetch();
						void sessionsQuery.refetch();
					},
				}}
			/>

			<VoiceSummaryCard
				data={summaryQuery.data}
				loading={summaryQuery.isLoading}
				unavailableReason={
					summaryAvailability.state === "unavailable"
						? "Voice summary unavailable"
						: undefined
				}
				staleNote={staleNote(summaryAvailability)}
			/>

			<VoiceSessionsCard
				sessions={sessions}
				loading={sessionsQuery.isLoading}
				unavailableReason={
					sessionsAvailability.state === "unavailable"
						? "Voice sessions unavailable"
						: undefined
				}
				staleNote={staleNote(sessionsAvailability)}
				hasMore={sessionsQuery.hasNextPage}
				loadingMore={sessionsQuery.isFetchingNextPage}
				onLoadMore={() => void sessionsQuery.fetchNextPage()}
			/>
		</div>
	);
}
