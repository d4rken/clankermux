import type {
	VoiceSessionRecord,
	VoiceSummaryResponse,
} from "@clankermux/types";
import { formatDuration } from "@clankermux/ui-common";
import { AlertCircle, RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "../ui/card";
import { InsetPanel } from "../ui/inset-panel";
import { PanelEmptyState } from "../ui/panel-empty-state";
import { Skeleton } from "../ui/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableFrame,
	TableHead,
	TableHeader,
	TableRow,
} from "../ui/table";

/** Unknown codes render as sent, so a new close reason is never hidden. */
const CLOSE_REASON_LABEL: Record<string, string> = {
	controller_closed: "Client closed",
	device_disconnected: "Device disconnected",
	idle_timeout: "Idle timeout",
	max_duration: "Max duration",
	backend_expired: "Call expired upstream",
	account_preempted: "Account preempted",
	quota_exhausted: "Quota exhausted",
	backend_error: "Backend error",
	controller_lost: "Client lost",
	setup_timeout: "Setup timeout",
	gateway_shutdown: "Server shutdown",
};

/** 754 seconds ⇒ "12.6". */
export function connectedMinutes(seconds: number): string {
	return (seconds / 60).toLocaleString(undefined, {
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	});
}

function time(ms: number): string {
	return new Date(ms).toLocaleString([], { hour12: false, hourCycle: "h23" });
}

interface ReadState {
	/** Set while the first read is in flight and nothing is cached. */
	loading?: boolean;
	/** Set when that read FAILED with nothing cached. Wins over `loading`. */
	unavailableReason?: string;
	staleNote?: string;
}

function ReadStateBody({
	loading,
	unavailableReason,
}: Pick<ReadState, "loading" | "unavailableReason">) {
	if (unavailableReason)
		return (
			<p className="flex items-center gap-item text-xs text-warning-strong">
				<AlertCircle className="h-3.5 w-3.5 shrink-0" />
				{unavailableReason}
			</p>
		);
	return loading ? (
		<InsetPanel className="space-y-tight">
			<Skeleton className="h-5 w-48" />
			<Skeleton className="h-4 w-64" />
		</InsetPanel>
	) : null;
}

/** Connected minutes per account over the tab's period. */
export function VoiceSummaryCard({
	data,
	loading = false,
	unavailableReason,
	staleNote,
}: ReadState & { data: VoiceSummaryResponse | undefined }) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Voice by account</CardTitle>
				<CardDescription>
					Sessions started in the selected period.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-group">
				{unavailableReason || !data ? (
					<ReadStateBody
						loading={loading}
						unavailableReason={unavailableReason}
					/>
				) : (
					<>
						{staleNote && (
							<p className="text-xs text-muted-foreground">{staleNote}</p>
						)}
						{data.accounts.length === 0 ? (
							<PanelEmptyState>
								No voice sessions in this period
							</PanelEmptyState>
						) : (
							<>
								<p className="text-sm font-medium tabular-nums">
									{data.totals.sessionCount} sessions ·{" "}
									{data.totals.connectedSessionCount} connected ·{" "}
									{connectedMinutes(data.totals.connectedSeconds)} connected
									minutes
								</p>
								<TableFrame>
									<Table density="compact" aria-label="Voice by account">
										<TableHeader>
											<TableRow>
												<TableHead>Account</TableHead>
												<TableHead className="text-right">Sessions</TableHead>
												<TableHead className="text-right">
													Calls connected
												</TableHead>
												<TableHead className="text-right">
													Connected minutes
												</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{data.accounts.map((account) => (
												<TableRow key={account.accountId}>
													<TableCell title={account.accountId}>
														{account.accountName}
													</TableCell>
													<TableCell className="figure text-right">
														{account.sessionCount}
													</TableCell>
													<TableCell className="figure text-right">
														{account.connectedSessionCount}
													</TableCell>
													<TableCell className="figure text-right">
														{connectedMinutes(account.connectedSeconds)}
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								</TableFrame>
							</>
						)}
					</>
				)}
			</CardContent>
		</Card>
	);
}

interface VoiceSessionsCardProps extends ReadState {
	sessions: readonly VoiceSessionRecord[] | undefined;
	hasMore: boolean;
	loadingMore: boolean;
	onLoadMore: () => void;
}

/** Recent sessions, newest first, paged by the server's cursor. */
export function VoiceSessionsCard({
	sessions,
	loading = false,
	unavailableReason,
	staleNote,
	hasMore,
	loadingMore,
	onLoadMore,
}: VoiceSessionsCardProps) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Recent voice sessions</CardTitle>
				<CardDescription>
					Newest first. The period above does not apply.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-group">
				{unavailableReason || !sessions ? (
					<ReadStateBody
						loading={loading}
						unavailableReason={unavailableReason}
					/>
				) : (
					<>
						{staleNote && (
							<p className="text-xs text-muted-foreground">{staleNote}</p>
						)}
						{sessions.length === 0 ? (
							<PanelEmptyState>No voice sessions yet</PanelEmptyState>
						) : (
							<TableFrame>
								<Table density="compact" aria-label="Recent voice sessions">
									<TableHeader>
										<TableRow>
											<TableHead>Started</TableHead>
											<TableHead className="text-right">Duration</TableHead>
											<TableHead>Account</TableHead>
											<TableHead>Client key</TableHead>
											<TableHead>Close reason</TableHead>
											<TableHead className="text-right">
												Connected minutes
											</TableHead>
											<TableHead className="text-right">Delegations</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{sessions.map((session) => (
											<TableRow key={session.id}>
												<TableCell
													className="figure whitespace-nowrap"
													title={session.id}
												>
													{time(session.startedAt)}
												</TableCell>
												<TableCell className="figure text-right">
													{session.endedAt === null
														? "—"
														: formatDuration(
																session.endedAt - session.startedAt,
															)}
												</TableCell>
												<TableCell title={session.accountId}>
													{session.accountName}
												</TableCell>
												<TableCell title={session.apiKeyId}>
													{session.apiKeyName ?? "—"}
												</TableCell>
												<TableCell title={session.closeReason ?? undefined}>
													{session.endedAt === null
														? "Live"
														: session.closeReason
															? (CLOSE_REASON_LABEL[session.closeReason] ??
																session.closeReason)
															: "—"}
												</TableCell>
												<TableCell className="figure text-right">
													{session.connectedSeconds === null
														? "—"
														: connectedMinutes(session.connectedSeconds)}
												</TableCell>
												<TableCell className="figure text-right">
													{session.delegationCount}
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</TableFrame>
						)}
						{(hasMore || loadingMore) && (
							<div className="flex justify-center">
								<Button
									variant="outline"
									size="sm"
									onClick={onLoadMore}
									disabled={loadingMore}
								>
									{loadingMore ? (
										<>
											<RefreshCw className="h-4 w-4 animate-spin" />
											Loading...
										</>
									) : (
										"Load more"
									)}
								</Button>
							</div>
						)}
					</>
				)}
			</CardContent>
		</Card>
	);
}
