import {
	useClaudeCodeCacheTtl,
	useSetClaudeCodeCacheTtl,
} from "../../hooks/queries";
import { SettingRow } from "../settings/SettingRow";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "../ui/card";
import { Switch } from "../ui/switch";

export function ClaudeCodeCacheTtlCard() {
	const { data } = useClaudeCodeCacheTtl();
	const setClaudeCodeCacheTtl = useSetClaudeCodeCacheTtl();

	// Disabled until a value has been read: a switch drawn "off" before the
	// first read lands would invite turning on a setting that is already on.
	const busy = data === undefined || setClaudeCodeCacheTtl.isPending;

	return (
		<Card className="card-hover">
			<CardHeader>
				<CardTitle>Claude Code Cache TTL</CardTitle>
				<CardDescription>
					Prompt-cache lifetime for Claude Code's main conversation.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-row">
				<SettingRow
					label="1-hour cache"
					control={
						<Switch
							disabled={busy}
							checked={data?.enabled ?? false}
							onCheckedChange={(checked) =>
								setClaudeCodeCacheTtl.mutate(checked)
							}
						/>
					}
					summary="Raises default prompt-cache breakpoints to 1 hour on Claude Code main-conversation requests sent to Claude subscription accounts."
					detail="Applies only to requests that carry Claude Code's gateway hint headers (CLAUDE_CODE_GATEWAY_HINT_HEADERS=1) and are classed main. Other requests, and any breakpoint that already names a TTL, are sent as they arrive, so turning this off does not override a client's own TTL or cache keep-alive. A 1-hour cache write costs 2x input at list price, against 1.25x for a 5-minute one. Independent of cache keep-alive: it starts no keepalives."
				/>

				{setClaudeCodeCacheTtl.isError && (
					<p role="alert" className="text-xs text-destructive-strong">
						Could not save that change. Please try again.
					</p>
				)}
			</CardContent>
		</Card>
	);
}
