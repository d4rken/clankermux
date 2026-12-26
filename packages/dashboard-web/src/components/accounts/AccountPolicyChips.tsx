import type { AccountResponse } from "@clankermux/types";
import {
	ArrowUpToLine,
	Banknote,
	CornerUpLeft,
	CreditCard,
	FastForward,
	Flame,
	Gauge,
	Hourglass,
	type LucideIcon,
	Phone,
	Sunrise,
} from "lucide-react";
import {
	type AccountPolicyKey,
	deriveAccountPolicies,
} from "../../lib/account-policies";
import { StatusChip } from "./StatusChip";

/**
 * One glyph per flag. Every icon here is absent from the rest of the account
 * row (no `RefreshCw`, `Pause`, `CalendarClock`, …) and from the navigation's
 * theme toggle (`Sun`), so a chip cannot be mistaken for a control that sits a
 * few pixels away. `Banknote` and `CreditCard` read alike at 14px but never
 * co-occur: `extraSpend` is anthropic/codex only, `planBilling` is
 * compatible-provider only. The short label beside each glyph is what actually
 * identifies the flag.
 */
const POLICY_ICONS: Record<AccountPolicyKey, LucideIcon> = {
	autoFallback: CornerUpLeft,
	autoRefresh: Flame,
	extraSpend: Banknote,
	autoApplyExpiry: Hourglass,
	autoApplyWeekly: Gauge,
	fastMode: FastForward,
	voice: Phone,
	peakHoursPause: Sunrise,
	planBilling: CreditCard,
	usageCeiling: ArrowUpToLine,
};

const ON_CLASSES = "bg-secondary text-secondary-foreground";
const ON_WARNING_CLASSES = "bg-warning/15 text-warning-strong";

/**
 * The account's enabled automation flags, one chip each. Disabled flags render
 * nothing, so the row lists only what is switched on. Indicators only:
 * toggling still happens in the account's overflow menu, which is the sole
 * place the handlers exist.
 *
 * Returns a fragment on purpose. The chips are direct flex children of
 * `AccountStatusChips`'s `flex flex-wrap` container, so they wrap in among the
 * status pills instead of as one indivisible block.
 *
 * Descriptions explain both states, so the tooltip leads with `On — ` to say
 * which one applies.
 */
export function AccountPolicyChips({ account }: { account: AccountResponse }) {
	const policies = deriveAccountPolicies(account).filter(
		(policy) => policy.enabled,
	);
	if (policies.length === 0) return null;

	return (
		<>
			{policies.map((policy) => {
				const Icon = POLICY_ICONS[policy.key];
				return (
					<StatusChip
						key={policy.key}
						className={
							policy.emphasis === "warning" ? ON_WARNING_CLASSES : ON_CLASSES
						}
						title={`On — ${policy.description}`}
					>
						<Icon className="h-3.5 w-3.5" aria-hidden="true" />
						{policy.valueLabel ?? policy.label}
					</StatusChip>
				);
			})}
		</>
	);
}
