import { extractFiveHour, extractSevenDay } from "@clankermux/core";
import {
	USAGE_CEILING_MAX_PCT,
	USAGE_CEILING_MIN_PCT,
	type UsageCeilings,
} from "@clankermux/types";
import { useEffect, useState } from "react";
import type { Account } from "../../api";
import { useApiError } from "../../hooks/useApiError";
import { formatResetTime } from "../../lib/account-status";
import {
	accountUsageCeilings,
	hasAnyUsageCeiling,
} from "../../lib/usage-ceilings";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

interface AccountUsageCeilingDialogProps {
	account: Account | null;
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
	onUpdateUsageCeiling: (
		accountId: string,
		ceilings: UsageCeilings,
	) => Promise<void>;
}

type Axis = "fiveHour" | "weekly";

const AXES: ReadonlyArray<{
	axis: Axis;
	field: keyof UsageCeilings;
	label: string;
	inputId: string;
}> = [
	{
		axis: "fiveHour",
		field: "fiveHourPct",
		label: "5h ceiling",
		inputId: "usage-ceiling-five-hour",
	},
	{
		axis: "weekly",
		field: "weeklyPct",
		label: "Weekly ceiling",
		inputId: "usage-ceiling-weekly",
	},
];

/**
 * A draft field as a ceiling: null when empty, `invalid` unless it is a whole
 * number in range.
 */
function parseDraft(draft: string): number | null | "invalid" {
	const trimmed = draft.trim();
	if (trimmed === "") return null;
	if (!/^\d+$/.test(trimmed)) return "invalid";
	const value = Number(trimmed);
	return value >= USAGE_CEILING_MIN_PCT && value <= USAGE_CEILING_MAX_PCT
		? value
		: "invalid";
}

function draftsOf(ceilings: UsageCeilings): Record<Axis, string> {
	return {
		fiveHour: ceilings.fiveHourPct?.toString() ?? "",
		weekly: ceilings.weeklyPct?.toString() ?? "",
	};
}

/** The account's current reading on one axis, as the usage bars show it. */
function readingOf(
	account: Account,
	axis: Axis,
): { pct: number | null; resetMs: number | null } | null {
	if (!account.usageData) return null;
	return axis === "fiveHour"
		? extractFiveHour(account.usageData)
		: extractSevenDay(account.usageData);
}

export function AccountUsageCeilingDialog({
	account,
	isOpen,
	onOpenChange,
	onUpdateUsageCeiling,
}: AccountUsageCeilingDialogProps) {
	const [drafts, setDrafts] = useState<Record<Axis, string>>(() =>
		draftsOf(
			account
				? accountUsageCeilings(account)
				: { fiveHourPct: null, weeklyPct: null },
		),
	);
	const [isUpdating, setIsUpdating] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const { formatError } = useApiError();

	useEffect(() => {
		if (account) {
			setDrafts(draftsOf(accountUsageCeilings(account)));
			setSaveError(null);
		}
	}, [account]);

	if (!account) return null;

	const persisted = accountUsageCeilings(account);
	const capabilities = account.usageCeilingCapabilities ?? {
		fiveHour: false,
		weekly: false,
	};
	const parsed: Record<Axis, number | null | "invalid"> = {
		fiveHour: parseDraft(drafts.fiveHour),
		weekly: parseDraft(drafts.weekly),
	};
	const hasInvalid = AXES.some(
		({ axis }) => capabilities[axis] && parsed[axis] === "invalid",
	);

	const save = async (ceilings: UsageCeilings) => {
		setIsUpdating(true);
		setSaveError(null);
		try {
			await onUpdateUsageCeiling(account.id, ceilings);
			onOpenChange(false);
		} catch (error) {
			setSaveError(formatError(error));
		} finally {
			setIsUpdating(false);
		}
	};

	// An axis the account cannot enforce is sent as null: the server refuses
	// anything else there, so saving clears an obsolete ceiling.
	const draftCeilings = (): UsageCeilings => {
		const value = (axis: Axis) => {
			const v = parsed[axis];
			return capabilities[axis] && v !== "invalid" ? v : null;
		};
		return { fiveHourPct: value("fiveHour"), weeklyPct: value("weekly") };
	};

	const handleSave = () => {
		if (hasInvalid) return;
		void save(draftCeilings());
	};

	// Clears one obsolete ceiling and keeps the other as saved.
	const clearObsolete = (field: keyof UsageCeilings) => {
		const keep = (other: keyof UsageCeilings, axis: Axis) =>
			capabilities[axis] ? persisted[other] : null;
		void save({
			fiveHourPct:
				field === "fiveHourPct" ? null : keep("fiveHourPct", "fiveHour"),
			weeklyPct: field === "weeklyPct" ? null : keep("weeklyPct", "weekly"),
		});
	};

	const provider = account.provider;
	const notes: string[] = [
		"Stops starting new work at the ceiling; requests already running can finish past it.",
	];
	if (capabilities.weekly && provider === "anthropic") {
		notes.push(
			"The weekly ceiling also covers the per-model weekly limits, such as Fable's.",
		);
	}
	if (capabilities.weekly && provider === "codex") {
		notes.push(
			"The weekly ceiling does not cover Codex per-model weekly limits.",
		);
	}
	if (provider === "anthropic" || provider === "codex") {
		notes.push(
			"Automatic reset redemption is off while a ceiling is set; manual claims still work.",
		);
	}

	return (
		<Dialog open={isOpen} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-[480px]">
				<DialogHeader>
					<DialogTitle>Set Usage Ceiling</DialogTitle>
					<DialogDescription>
						Stop starting new work on {account.name} once a usage window reaches
						its ceiling, leaving the rest to the account's owner. Leave a field
						empty for no ceiling.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-group py-item">
					{AXES.map(({ axis, field, label, inputId }) => {
						if (!capabilities[axis]) {
							const obsolete = persisted[field];
							if (obsolete === null) return null;
							return (
								<div
									key={axis}
									className="flex items-start justify-between gap-row rounded-md border border-warning/40 bg-warning/10 p-item text-sm"
									data-testid={`usage-ceiling-obsolete-${axis}`}
								>
									<p className="text-warning-strong">
										{label} {obsolete}% no longer applies: this account's usage
										cannot enforce it. Saving clears it.
									</p>
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={isUpdating}
										onClick={() => clearObsolete(field)}
									>
										Clear
									</Button>
								</div>
							);
						}
						const reading = readingOf(account, axis);
						const value = parsed[axis];
						const current = reading?.pct ?? null;
						const takesEffectNow =
							typeof value === "number" && current !== null && value <= current;
						return (
							<div
								key={axis}
								className="grid grid-cols-4 items-start gap-x-group gap-y-tight"
							>
								<Label htmlFor={inputId} className="pt-item text-right">
									{label}
								</Label>
								<div className="col-span-3 grid gap-tight">
									<div className="flex items-center gap-item">
										<Input
											id={inputId}
											type="number"
											inputMode="numeric"
											min={USAGE_CEILING_MIN_PCT}
											max={USAGE_CEILING_MAX_PCT}
											step={1}
											placeholder="None"
											value={drafts[axis]}
											aria-invalid={value === "invalid"}
											onChange={(e) =>
												setDrafts((prev) => ({
													...prev,
													[axis]: e.target.value,
												}))
											}
										/>
										<span className="text-sm text-muted-foreground">%</span>
									</div>
									<p className="text-xs text-muted-foreground">
										{current === null
											? "No current reading"
											: `Now at ${Math.round(current)}%`}
										{typeof value === "number" &&
											` · Leaves the owner ${100 - value}%`}
									</p>
									{value === "invalid" && (
										<p className="text-xs text-destructive-strong">
											Enter a whole number from {USAGE_CEILING_MIN_PCT} to{" "}
											{USAGE_CEILING_MAX_PCT}.
										</p>
									)}
									{takesEffectNow && (
										<p className="text-xs text-warning-strong">
											Takes effect now; held until{" "}
											{reading?.resetMs != null
												? formatResetTime(
														new Date(reading.resetMs).toISOString(),
													)
												: "the window resets"}
										</p>
									)}
								</div>
							</div>
						);
					})}
					<ul className="grid gap-tight text-xs text-muted-foreground">
						{notes.map((note) => (
							<li key={note}>{note}</li>
						))}
					</ul>
				</div>
				{saveError && (
					<p role="alert" className="text-sm text-destructive-strong">
						{saveError}
					</p>
				)}
				<DialogFooter className="gap-item">
					{hasAnyUsageCeiling(account) && (
						<Button
							type="button"
							variant="outline"
							className="sm:mr-auto"
							disabled={isUpdating}
							onClick={() => void save({ fiveHourPct: null, weeklyPct: null })}
						>
							Remove Ceilings
						</Button>
					)}
					<Button
						type="button"
						variant="outline"
						onClick={() => onOpenChange(false)}
					>
						Cancel
					</Button>
					<Button
						type="button"
						onClick={handleSave}
						disabled={isUpdating || hasInvalid}
					>
						{isUpdating ? "Saving..." : "Save Ceiling"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
