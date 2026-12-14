import { afterEach, describe, expect, it, mock } from "bun:test";
import type { UsageCeilings } from "@clankermux/types";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Account } from "../../api";
import { AccountUsageCeilingDialog } from "./AccountUsageCeilingDialog";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let closeRequests: boolean[] = [];

const HOUR = 3_600_000;
const fiveHourReset = Date.now() + 2 * HOUR;

function makeAccount(overrides: Partial<Account> = {}): Account {
	return {
		id: "a1",
		name: "lent",
		provider: "anthropic",
		usageCeilings: { fiveHourPct: null, weeklyPct: 60 },
		usageCeilingCapabilities: { fiveHour: true, weekly: true },
		usageData: {
			five_hour: {
				utilization: 30,
				resets_at: new Date(fiveHourReset).toISOString(),
			},
			seven_day: {
				utilization: 42,
				resets_at: new Date(Date.now() + 4 * 24 * HOUR).toISOString(),
			},
		},
		...overrides,
	} as Account;
}

type Save = (id: string, ceilings: UsageCeilings) => Promise<void>;

async function render(account: Account, onSave: Save) {
	if (!root) {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	}
	await act(async () =>
		root?.render(
			<AccountUsageCeilingDialog
				account={account}
				isOpen={true}
				onOpenChange={(open) => closeRequests.push(open)}
				onUpdateUsageCeiling={onSave}
			/>,
		),
	);
}

function dialog(): Element {
	const found = document.querySelector('[role="dialog"]');
	if (!found) throw new Error("dialog not open");
	return found;
}

function button(text: string) {
	const found = [...dialog().querySelectorAll("button")].find(
		(node) => node.textContent?.trim() === text,
	);
	if (!found) throw new Error(`Missing button: ${text}`);
	return found;
}

async function click(text: string) {
	await act(async () => button(text).click());
}

function input(id: string) {
	return document.getElementById(id) as HTMLInputElement | null;
}

async function type(id: string, value: string) {
	await act(async () => {
		const field = input(id);
		if (!field) throw new Error(`Missing input: ${id}`);
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function dialogText() {
	return dialog().textContent ?? "";
}

function alertText() {
	return dialog().querySelector('[role="alert"]')?.textContent ?? null;
}

const FIVE = "usage-ceiling-five-hour";
const WEEKLY = "usage-ceiling-weekly";

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	host?.remove();
	host = null;
	closeRequests = [];
	mock.restore();
});

describe("AccountUsageCeilingDialog", () => {
	it("opens on the saved ceilings with each window's reading", async () => {
		await render(makeAccount(), async () => {});

		expect(input(FIVE)?.value).toBe("");
		expect(input(WEEKLY)?.value).toBe("60");
		expect(dialogText()).toContain("Now at 30%");
		expect(dialogText()).toContain("Now at 42% · Leaves the owner 40%");
		expect(dialogText()).toContain(
			"Stops starting new work at the ceiling; requests already running can finish past it.",
		);
		expect(dialogText()).toContain("also covers the per-model weekly limits");
		expect(dialogText()).toContain(
			"Automatic reset redemption is off while a ceiling is set; manual claims still work.",
		);
	});

	it("saves both fields, an empty one as no ceiling", async () => {
		const onSave = mock<Save>(async () => {});
		await render(makeAccount(), onSave);

		await type(FIVE, "50");
		await type(WEEKLY, "");
		await click("Save Ceiling");

		expect(onSave).toHaveBeenCalledWith("a1", {
			fiveHourPct: 50,
			weeklyPct: null,
		});
		expect(closeRequests).toEqual([false]);
	});

	it("refuses a value outside 1-99 and keeps Save off", async () => {
		const onSave = mock<Save>(async () => {});
		await render(makeAccount(), onSave);

		for (const bad of ["0", "100", "12.5"]) {
			await type(FIVE, bad);
			expect(dialogText()).toContain("Enter a whole number from 1 to 99.");
			expect(button("Save Ceiling").hasAttribute("disabled")).toBe(true);
		}
		await type(FIVE, "99");
		expect(dialogText()).not.toContain("Enter a whole number");
		expect(button("Save Ceiling").hasAttribute("disabled")).toBe(false);
	});

	it("warns that a ceiling at or below the reading holds the account now", async () => {
		await render(makeAccount(), async () => {});

		await type(FIVE, "40");
		expect(dialogText()).not.toContain("Takes effect now");
		await type(FIVE, "25");
		expect(dialogText()).toContain("Takes effect now; held until");
	});

	it("reports a failed save in the dialog and keeps what was typed", async () => {
		const onSave = mock<Save>(async () => {
			throw new Error("weeklyPct must be an integer from 1 to 99, or null");
		});
		await render(makeAccount(), onSave);

		await type(WEEKLY, "70");
		await click("Save Ceiling");

		expect(alertText()).toContain("weeklyPct must be an integer");
		expect(input(WEEKLY)?.value).toBe("70");
		expect(closeRequests).toEqual([]);
		expect(button("Save Ceiling").hasAttribute("disabled")).toBe(false);
	});

	it("removes every ceiling in one action", async () => {
		const onSave = mock<Save>(async () => {});
		await render(
			makeAccount({ usageCeilings: { fiveHourPct: 50, weeklyPct: 60 } }),
			onSave,
		);

		await click("Remove Ceilings");

		expect(onSave).toHaveBeenCalledWith("a1", {
			fiveHourPct: null,
			weeklyPct: null,
		});
	});

	it("offers no removal when nothing is set", async () => {
		await render(
			makeAccount({ usageCeilings: { fiveHourPct: null, weeklyPct: null } }),
			async () => {},
		);
		expect(() => button("Remove Ceilings")).toThrow();
	});

	it("shows an obsolete ceiling with a clear action instead of a field", async () => {
		const onSave = mock<Save>(async () => {});
		await render(
			makeAccount({
				provider: "codex",
				usageCeilings: { fiveHourPct: 40, weeklyPct: 60 },
				usageCeilingCapabilities: { fiveHour: false, weekly: true },
			}),
			onSave,
		);

		expect(input(FIVE)).toBeNull();
		expect(dialogText()).toContain("5h ceiling 40% no longer applies");
		expect(dialogText()).toContain(
			"does not cover Codex per-model weekly limits",
		);

		await click("Clear");

		expect(onSave).toHaveBeenCalledWith("a1", {
			fiveHourPct: null,
			weeklyPct: 60,
		});
	});

	it("clears an obsolete ceiling on save, since the server refuses it", async () => {
		const onSave = mock<Save>(async () => {});
		await render(
			makeAccount({
				provider: "codex",
				usageCeilings: { fiveHourPct: 40, weeklyPct: 60 },
				usageCeilingCapabilities: { fiveHour: false, weekly: true },
			}),
			onSave,
		);

		await type(WEEKLY, "55");
		await click("Save Ceiling");

		expect(onSave).toHaveBeenCalledWith("a1", {
			fiveHourPct: null,
			weeklyPct: 55,
		});
	});
});
