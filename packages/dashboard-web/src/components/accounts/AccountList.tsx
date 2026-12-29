import {
	listLiveScopedFamiliesByClass,
	registerUIRefresh,
	servableClassFor,
} from "@clankermux/core";
import type { DegradedAccount } from "@clankermux/types";
import { useEffect, useMemo, useState } from "react";
import type { Account } from "../../api";
import {
	type AccountListSortMode,
	sortAccountList,
} from "../../lib/account-list-sort";
import { computeWindowResetExtremes } from "../../lib/usage-windows";
import { providerShowsWeeklyUsage } from "../../utils/provider-utils";
import { AccountListItem } from "./AccountListItem";

interface AccountListProps {
	accounts: Account[] | undefined;
	/**
	 * Row order. Applied HERE rather than in the tab that owns the picker: the
	 * renewal key resolves an anchor against today, so it has to be recomputed on
	 * the same clock the countdowns use. The tab re-renders only when a query's
	 * data changes identity, which an idle pool can go a whole night without —
	 * long enough to serve yesterday's order beside today's dates.
	 */
	sortMode: AccountListSortMode;
	/**
	 * Accounts a provider is currently answering with a different model, keyed by
	 * account id. Supplied by the tab rather than fetched here: this component is
	 * rendered in tests without a QueryClient, and a self-fetching list would
	 * also re-run the scan for every mount of it.
	 */
	degradedByAccount?: ReadonlyMap<string, DegradedAccount>;
	onDisabledToggle?: (account: Account) => void;
	onPauseToggle: (account: Account) => void;
	onForceResetRateLimit: (account: Account) => void;
	onRefreshUsage: (account: Account) => Promise<void>;
	onRemove: (account: Account) => void;
	onRename: (account: Account) => void;
	onPriorityChange: (account: Account) => void;
	onUsageCeilingChange: (account: Account) => void;
	onSaveNotes: (account: Account, notes: string | null) => void | Promise<void>;
	onRenewalChange: (account: Account) => void;
	onRecordPayment: (account: Account) => void;
	onResetStickiness?: (account: Account) => void;
	onAutoFallbackToggle: (account: Account) => void;
	onAutoRefreshToggle: (account: Account) => void;
	onBillingTypeToggle: (account: Account) => void;
	onAutoPauseOnOverageToggle?: (account: Account) => void;
	onPeakHoursPauseToggle?: (account: Account) => void;
	onAutoApplyResetCreditsToggle?: (account: Account) => void;
	onFastModeToggle?: (account: Account) => void;
	onVoiceToggle?: (account: Account) => void;
	onAutoApplyResetOnWeeklyLimitToggle?: (account: Account) => void;
	onAutoApplyBankedResetsToggle?: (account: Account) => void;
	onAutoApplyBankedResetOnWeeklyLimitToggle?: (account: Account) => void;
	onCustomEndpointChange?: (account: Account) => void;
	onModelPermissionsChange?: (account: Account) => void;
	onReauth?: (account: Account) => void;
	onAnthropicReauth?: (account: Account) => void;
	onCodexReauth?: (account: Account) => void;
	onDevinReauth?: (account: Account) => void;
	onZaiReauth?: (account: Account) => void;
	onGrokSubscriptionReauth?: (account: Account) => void;
}

export function AccountList({
	accounts,
	sortMode,
	degradedByAccount,
	onPauseToggle,
	onDisabledToggle,
	onForceResetRateLimit,
	onRefreshUsage,
	onRemove,
	onRename,
	onPriorityChange,
	onUsageCeilingChange,
	onSaveNotes,
	onRenewalChange,
	onRecordPayment,
	onResetStickiness,
	onAutoFallbackToggle,
	onAutoRefreshToggle,
	onBillingTypeToggle,
	onAutoPauseOnOverageToggle,
	onPeakHoursPauseToggle,
	onAutoApplyResetCreditsToggle,
	onFastModeToggle,
	onVoiceToggle,
	onAutoApplyResetOnWeeklyLimitToggle,
	onAutoApplyBankedResetsToggle,
	onAutoApplyBankedResetOnWeeklyLimitToggle,
	onCustomEndpointChange,
	onModelPermissionsChange,
	onReauth,
	onAnthropicReauth,
	onCodexReauth,
	onDevinReauth,
	onZaiReauth,
	onGrokSubscriptionReauth,
}: AccountListProps) {
	// The comparison below needs its own clock. React Query hands back the same
	// `accounts` reference when a poll returns unchanged data, so keying the memo
	// on the data alone would freeze the winner: once its reset passes, every
	// card would show it as ready while the runner-up stayed unmarked, for as
	// long as the pool sat idle. Same 30s cadence as the countdowns themselves.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		return registerUIRefresh({
			id: "account-list-reset-extremes",
			callback: () => setNow(Date.now()),
			seconds: 30,
			description: "Accounts list reset-endpoint comparison",
		});
	}, []);

	// Which account windows in each category come back first and last. Computed
	// once for the whole list — a single card cannot know either endpoint.
	const resetExtremes = useMemo(
		() =>
			computeWindowResetExtremes(
				(accounts ?? [])
					.filter((account) => !account.disabled)
					.map((account) => ({
						resetIso: account.rateLimitReset,
						usageUtilization: account.usageUtilization,
						usageWindow: account.usageWindow,
						usageData: account.usageData,
						staleUsage: account.staleUsage,
						usageRateLimitedUntil: account.usageRateLimitedUntil,
						provider: account.provider,
						showWeekly: providerShowsWeeklyUsage(account.provider),
					})),
				now,
			),
		[accounts, now],
	);

	// Which model families each servable class currently reports, from UNPAUSED
	// accounts only — the same set the server's family scan builds its class gate
	// from, so both surfaces call the same accounts untouched. A card can then
	// tell "this account has not used Fable" from "this provider has no Fable
	// window", which a single account's payload cannot say on its own.
	const familiesByClass = useMemo(
		() =>
			listLiveScopedFamiliesByClass(
				(accounts ?? []).filter((account) => account.paused !== true),
				now,
			),
		[accounts, now],
	);

	if (!accounts || accounts.length === 0) {
		return <p className="text-muted-foreground">No accounts configured</p>;
	}

	// Order only — the two memos above read every account either way, so neither
	// depends on this and neither has to be recomputed when the picker moves.
	const rows = sortAccountList(accounts, sortMode, now).sort(
		(a, b) => Number(!!a.disabled) - Number(!!b.disabled),
	);

	// One step wider than the widest gap INSIDE a card (`space-y-row`), so the
	// boundary between two accounts always reads as larger than any boundary
	// within one. At the old `space-y-item` the hierarchy was inverted.
	return (
		<div className="space-y-group">
			{rows.map((account) => (
				<AccountListItem
					key={account.name}
					account={account}
					degraded={degradedByAccount?.get(account.id)}
					earliestResets={resetExtremes.earliest}
					latestResets={resetExtremes.latest}
					poolScopedFamilies={
						familiesByClass.get(servableClassFor(account.provider).classId) ??
						[]
					}
					onPauseToggle={onPauseToggle}
					onDisabledToggle={onDisabledToggle}
					onForceResetRateLimit={onForceResetRateLimit}
					onRefreshUsage={onRefreshUsage}
					onRemove={onRemove}
					onRename={onRename}
					onPriorityChange={onPriorityChange}
					onUsageCeilingChange={onUsageCeilingChange}
					onSaveNotes={onSaveNotes}
					onRenewalChange={onRenewalChange}
					onRecordPayment={onRecordPayment}
					onResetStickiness={onResetStickiness}
					onAutoFallbackToggle={onAutoFallbackToggle}
					onAutoRefreshToggle={onAutoRefreshToggle}
					onBillingTypeToggle={onBillingTypeToggle}
					onAutoPauseOnOverageToggle={onAutoPauseOnOverageToggle}
					onPeakHoursPauseToggle={onPeakHoursPauseToggle}
					onAutoApplyResetCreditsToggle={onAutoApplyResetCreditsToggle}
					onFastModeToggle={onFastModeToggle}
					onVoiceToggle={onVoiceToggle}
					onAutoApplyResetOnWeeklyLimitToggle={
						onAutoApplyResetOnWeeklyLimitToggle
					}
					onAutoApplyBankedResetsToggle={onAutoApplyBankedResetsToggle}
					onAutoApplyBankedResetOnWeeklyLimitToggle={
						onAutoApplyBankedResetOnWeeklyLimitToggle
					}
					onCustomEndpointChange={onCustomEndpointChange}
					onModelPermissionsChange={onModelPermissionsChange}
					onReauth={onReauth}
					onAnthropicReauth={onAnthropicReauth}
					onCodexReauth={onCodexReauth}
					onDevinReauth={onDevinReauth}
					onZaiReauth={onZaiReauth}
					onGrokSubscriptionReauth={onGrokSubscriptionReauth}
				/>
			))}
		</div>
	);
}
