import { afterEach, describe, expect, it } from "bun:test";
import type { AccountResponse } from "@clankermux/types";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Account } from "../../api";
import { AccountListItem } from "./AccountListItem";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

const noop = () => {};

function makeAccount(overrides: Partial<AccountResponse> = {}): Account {
	return {
		id: "a1",
		name: "acct",
		provider: "anthropic",
		requestCount: 0,
		totalRequests: 0,
		lastUsed: null,
		created: "2024-01-01T00:00:00Z",
		paused: false,
		tokenStatus: "valid",
		tokenExpiresAt: null,
		rateLimitStatus: "OK",
		rateLimitReset: null,
		rateLimitRemaining: null,
		rateLimitedUntil: null,
		rateLimitedReason: null,
		rateLimitedAt: null,
		sessionInfo: "No active session",
		priority: 0,
		autoFallbackEnabled: false,
		autoRefreshEnabled: false,
		customEndpoint: null,
		modelMappings: null,
		usageUtilization: null,
		usageWindow: null,
		usageData: null,
		usageRateLimitedUntil: null,
		usageThrottledUntil: null,
		usageThrottledWindows: [],
		hasRefreshToken: false,
		sessionStats: null,
		isPrimary: false,
		notes: null,
		billingType: null,
		...overrides,
	} as Account;
}

async function mount(node: ReactNode): Promise<void> {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root?.render(node);
	});
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = null;
	host?.remove();
	host = null;
});

/**
 * Mounts the row with EVERY optional automation handler supplied and opens the
 * overflow menu. Nothing else in the suite opens it: `AccountListItem.test.tsx`
 * renders static markup with the dropdown closed and omits the optional
 * handlers, so the menu's automation group is otherwise never exercised.
 */
async function mountAccountItem(
	account: Account,
	onRefreshUsage: (account: Account) => Promise<void> = async () => {},
	handlers: Partial<Parameters<typeof AccountListItem>[0]> = {},
): Promise<void> {
	await mount(
		<AccountListItem
			account={account}
			onPauseToggle={noop}
			onForceResetRateLimit={noop}
			onRefreshUsage={onRefreshUsage}
			onRemove={noop}
			onRename={noop}
			onPriorityChange={noop}
			onUsageCeilingChange={noop}
			onSaveNotes={noop}
			onRenewalChange={noop}
			onRecordPayment={noop}
			onAutoFallbackToggle={noop}
			onAutoRefreshToggle={noop}
			onBillingTypeToggle={noop}
			onAutoPauseOnOverageToggle={noop}
			onPeakHoursPauseToggle={noop}
			onAutoApplyResetCreditsToggle={noop}
			onAutoApplyResetOnWeeklyLimitToggle={noop}
			onFastModeToggle={noop}
			onVoiceToggle={noop}
			onAutoApplyBankedResetsToggle={noop}
			onAutoApplyBankedResetOnWeeklyLimitToggle={noop}
			{...handlers}
		/>,
	);
}

async function openAutomationMenu(
	account: Account,
	handlers: Partial<Parameters<typeof AccountListItem>[0]> = {},
): Promise<void> {
	await mountAccountItem(account, undefined, handlers);
	const trigger = document.querySelector<HTMLButtonElement>(
		'button[title="More actions"]',
	);
	expect(trigger).not.toBeNull();
	// Radix opens the menu from `pointerdown`, not `click`.
	await act(async () => {
		trigger?.dispatchEvent(
			new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
		);
	});
}

interface MenuCheckbox {
	label: string;
	title: string;
	checked: boolean;
}

function automationItems(): MenuCheckbox[] {
	return Array.from(document.querySelectorAll('[role="menuitemcheckbox"]')).map(
		(element) => ({
			label: element.textContent ?? "",
			title: element.getAttribute("title") ?? "",
			checked: element.getAttribute("aria-checked") === "true",
		}),
	);
}

describe("AccountListItem — automation menu copy", () => {
	it("labels and explains every codex automation item", async () => {
		await openAutomationMenu(
			makeAccount({
				provider: "codex",
				autoFallbackEnabled: true,
				autoRefreshEnabled: false,
				// Protected: the inverted "allow credits" item must read unchecked.
				autoPauseOnOverageEnabled: true,
				autoApplyResetCreditsEnabled: true,
				autoApplyResetOnWeeklyLimitEnabled: false,
			}),
		);

		expect(automationItems()).toEqual([
			{
				label: "Auto-fallback",
				title:
					"Automatically switch back to this account from lower-priority ones when its rate limit resets. Requires multiple accounts with different priorities.",
				checked: true,
			},
			{
				label: "Auto-refresh",
				title:
					"Automatically sends a minimal message when the usage window resets to avoid cold-start latency. Does not affect OAuth token refreshing.",
				checked: false,
			},
			{
				label: "Allow credits past weekly limit",
				title:
					"When the weekly Codex limit is reached, allow this account to keep running on purchased credits. When OFF (default), the account pauses and traffic fails over to other accounts, then auto-resumes when the weekly window resets.",
				checked: false,
			},
			{
				label: "Auto-apply expiring banked resets",
				title:
					"Automatically apply the next banked reset shortly (~10 min) before it expires so it isn't wasted. Applies even while paused, unless the account needs re-authentication.",
				checked: true,
			},
			{
				label: "Auto-apply banked reset at weekly limit",
				title:
					"Automatically apply the next banked reset when this account reaches 100% weekly usage, no other Codex account can serve, and the account's natural weekly reset is at least 12 hours away. An account whose usage is unknown counts as able to serve. Respects API-key account pins. Manual pauses conserve banked resets; an overage pause is lifted by the reset. At most one auto-apply per hour.",
				checked: false,
			},
		]);
	});

	it("labels and explains every anthropic automation item", async () => {
		await openAutomationMenu(
			makeAccount({
				provider: "anthropic",
				autoFallbackEnabled: false,
				autoRefreshEnabled: true,
				// Unprotected: the inverted "allow overage" item must read checked.
				autoPauseOnOverageEnabled: false,
			}),
		);

		expect(automationItems()).toEqual([
			{
				label: "Auto-fallback",
				title:
					"Automatically switch back to this account from lower-priority ones when its rate limit resets. Requires multiple accounts with different priorities.",
				checked: false,
			},
			{
				label: "Auto-refresh",
				title:
					"Automatically sends a minimal message when the usage window resets to avoid cold-start latency. Does not affect OAuth token refreshing.",
				checked: true,
			},
			{
				label: "Allow overage spend",
				title:
					"Allow this account to incur overage charges past its plan limit. When OFF (default), the account auto-pauses when overage usage is detected and resumes when the usage window resets. Note: detection relies on Anthropic reporting overage, so some overage may occur before pausing.",
				checked: true,
			},
		]);
	});

	it("adds the two banked-reset items on an anthropic OAuth account and toggles each", async () => {
		const toggled: string[] = [];
		await openAutomationMenu(
			makeAccount({
				provider: "anthropic",
				hasRefreshToken: true,
				autoApplyBankedResetsEnabled: false,
				autoApplyBankedResetOnWeeklyLimitEnabled: true,
			}),
			{
				onAutoApplyBankedResetsToggle: () => toggled.push("expiry"),
				onAutoApplyBankedResetOnWeeklyLimitToggle: () => toggled.push("weekly"),
			},
		);

		const items = automationItems();
		expect(items.map((item) => item.label)).toEqual([
			"Auto-fallback",
			"Auto-refresh",
			"Allow overage spend",
			"Auto-apply expiring banked resets",
			"Auto-apply banked reset at weekly limit",
		]);
		expect(items[3]).toEqual({
			label: "Auto-apply expiring banked resets",
			title:
				"Automatically apply the next banked reset shortly (~10 min) before it expires so it isn't wasted. Only grants that clear a weekly limit are applied, and a grant usable only at a limit is applied only while one is reached. Applies even while paused, unless the account needs re-authentication.",
			checked: false,
		});
		expect(items[4]).toEqual({
			label: "Auto-apply banked reset at weekly limit",
			title:
				"Automatically apply the next banked reset when this account reaches a weekly limit it clears, no other Claude account can serve the same models, and the account's natural weekly reset is at least 72 hours away; or when the banked reset would expire before that limit lifts. An account whose usage is unknown counts as able to serve. Respects API-key account pins. Manual pauses conserve banked resets; an overage pause is lifted by the reset. At most one auto-apply per hour.",
			checked: true,
		});

		const checkboxes = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
		);
		await act(async () => checkboxes[3]?.click());
		await act(async () => checkboxes[4]?.click());
		expect(toggled).toEqual(["expiry", "weekly"]);
	});

	it("offers fast mode where it takes effect, and toggles it", async () => {
		const toggled: string[] = [];
		await openAutomationMenu(
			makeAccount({ provider: "codex", fastModeAvailable: true }),
			{ onFastModeToggle: () => toggled.push("fast") },
		);

		// Voice calls follows fast mode on the same backend gate.
		const items = automationItems();
		expect(items.at(-2)).toEqual({
			label: "Fast mode (priority tier)",
			title:
				"Send every request this account serves with OpenAI's priority service tier, replacing the tier the client asked for. Faster responses, and the account's usage limits are likely used up faster. When OFF (default), the client's own tier passes through unchanged. Applies only when this account targets the ChatGPT backend.",
			checked: false,
		});
		const checkboxes = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
		);
		await act(async () => checkboxes.at(-2)?.click());
		expect(toggled).toEqual(["fast"]);
	});

	it("offers voice calls after fast mode on the ChatGPT backend, and toggles it", async () => {
		const toggled: string[] = [];
		await openAutomationMenu(
			makeAccount({
				provider: "codex",
				fastModeAvailable: true,
				voiceEnabled: true,
			}),
			{ onVoiceToggle: () => toggled.push("voice") },
		);

		const items = automationItems();
		expect(items.at(-1)).toEqual({
			label: "Voice calls",
			title:
				"Let this account serve realtime voice sessions on /wire/voice. The calls run on this ChatGPT account, so enable it only if the account's ChatGPT data controls have model training turned off. When OFF (default), voice sessions never use this account.",
			checked: true,
		});
		const checkboxes = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
		);
		await act(async () => checkboxes.at(-1)?.click());
		expect(toggled).toEqual(["voice"]);
	});

	it("keeps voice calls clearable off the ChatGPT backend", async () => {
		await openAutomationMenu(
			makeAccount({
				provider: "codex",
				fastModeAvailable: false,
				voiceEnabled: true,
			}),
		);
		expect(automationItems().at(-1)?.label).toBe("Voice calls");
	});

	it("keeps a stranded fast-mode flag visible as inactive so it can be cleared", async () => {
		const toggled: string[] = [];
		await openAutomationMenu(
			makeAccount({
				provider: "codex",
				fastModeAvailable: false,
				fastModeEnabled: true,
			}),
			{ onFastModeToggle: () => toggled.push("fast") },
		);

		const last = automationItems().at(-1);
		expect(last?.label).toBe("Fast mode — inactive on this endpoint");
		expect(last?.checked).toBe(true);
		const checkboxes = Array.from(
			document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
		);
		await act(async () => checkboxes.at(-1)?.click());
		expect(toggled).toEqual(["fast"]);
	});

	it("hides fast mode where it cannot take effect and is off", async () => {
		await openAutomationMenu(
			makeAccount({ provider: "codex", fastModeAvailable: false }),
		);
		expect(automationItems().map((item) => item.label)).not.toContain(
			"Fast mode (priority tier)",
		);
		expect(
			automationItems().some((item) => item.label.startsWith("Fast mode")),
		).toBe(false);
	});

	it("labels and explains the zai peak-hours item", async () => {
		await openAutomationMenu(
			makeAccount({ provider: "zai", peakHoursPauseEnabled: true }),
		);

		expect(automationItems().at(-1)).toEqual({
			label: "Peak hours pause",
			title:
				"Automatically pause this account during Zai peak hours (14:00–18:00 SGT)",
			checked: true,
		});
	});

	it("labels and explains the compatible-provider billing item", async () => {
		await openAutomationMenu(
			makeAccount({ provider: "openai-compatible", billingType: "plan" }),
		);

		expect(automationItems()).toEqual([
			{
				label: "Plan billing",
				title: "Toggle plan billing for this account",
				checked: true,
			},
		]);
	});
});

it("exposes the Devin quota override without session automation", async () => {
	await openAutomationMenu(
		makeAccount({ provider: "devin", autoPauseOnOverageEnabled: true }),
	);
	const items = automationItems();
	expect(items).toHaveLength(2);
	expect(items[0]).toMatchObject({
		label: "Auto-recover quota",
		checked: false,
	});
	expect(items[0]?.title).toContain("metadata");
	expect(items[1]).toMatchObject({
		label: "Allow requests beyond verified included quota",
		checked: false,
	});
	expect(items[1]?.title).toContain("unknown");
	expect(items[1]?.title).toContain("prepaid credits");
	expect(items[1]?.title).not.toContain("Anthropic");
});

it("refreshes Devin metadata from its account card and stays busy until the read completes", async () => {
	const account = makeAccount({
		provider: "devin",
		identityEmail: "devin@example.test",
		identityExternalId: "devin-account-123",
		identityPlanTier: "free",
	});
	const calls: Account[] = [];
	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	await mountAccountItem(account, async (value) => {
		calls.push(value);
		await pending;
	});
	const button = document.querySelector<HTMLButtonElement>(
		'button[title="Refresh Devin account and usage metadata (does not consume inference quota)"]',
	);
	expect(button).not.toBeNull();
	if (!button) throw new Error("Missing Devin refresh action");
	expect(button.disabled).toBe(false);
	await act(async () => button.click());
	expect(calls).toEqual([account]);
	expect(button.disabled).toBe(true);
	expect(button.querySelector("svg")?.getAttribute("class")).toContain(
		"animate-spin",
	);
	await act(async () => button.click());
	expect(calls).toHaveLength(1);
	await act(async () => finish());
	expect(button.disabled).toBe(false);
	expect(button.querySelector("svg")?.getAttribute("class")).not.toContain(
		"animate-spin",
	);
});
