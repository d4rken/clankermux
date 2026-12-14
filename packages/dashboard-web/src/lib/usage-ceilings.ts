import type {
	AccountResponse,
	UsageCeilingHold,
	UsageCeilings,
} from "@clankermux/types";

const NO_CEILINGS: UsageCeilings = { fiveHourPct: null, weeklyPct: null };

/** The account's ceilings; an account the server sent none for has none. */
export function accountUsageCeilings(account: AccountResponse): UsageCeilings {
	return account.usageCeilings ?? NO_CEILINGS;
}

export function hasAnyUsageCeiling(account: AccountResponse): boolean {
	const { fiveHourPct, weeklyPct } = accountUsageCeilings(account);
	return fiveHourPct !== null || weeklyPct !== null;
}

/**
 * Whether the overflow menu offers the ceiling dialog: an axis the account's
 * usage evidence can enforce, or a ceiling already set, which stays clearable
 * after its axis stopped being supported.
 */
export function canEditUsageCeiling(account: AccountResponse): boolean {
	const caps = account.usageCeilingCapabilities;
	return (
		caps?.fiveHour === true ||
		caps?.weekly === true ||
		hasAnyUsageCeiling(account)
	);
}

/**
 * The set ceilings in short form, unset axes omitted: "Ceiling 5h 50% · wk 60%",
 * "Ceiling wk 60%". Null without a ceiling.
 */
export function usageCeilingValueLabel(ceilings: UsageCeilings): string | null {
	const parts: string[] = [];
	if (ceilings.fiveHourPct !== null) parts.push(`5h ${ceilings.fiveHourPct}%`);
	if (ceilings.weeklyPct !== null) parts.push(`wk ${ceilings.weeklyPct}%`);
	return parts.length === 0 ? null : `Ceiling ${parts.join(" · ")}`;
}

/** Holds that refuse every request on the account, whatever its model. */
export function accountWideUsageCeilingHolds(
	account: AccountResponse,
): UsageCeilingHold[] {
	return (account.usageCeilingHolds ?? []).filter(
		(hold) => hold.axis !== "weekly_scoped",
	);
}
