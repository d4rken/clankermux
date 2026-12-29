import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { AccountResponse } from "@clankermux/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { type Account, api } from "../../api";
import { AccountsTab } from "../AccountsTab";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
let client: QueryClient | null = null;

function makeAccount(overrides: Partial<AccountResponse> = {}): Account {
	return {
		id: "codex-1",
		name: "codex-main",
		provider: "codex",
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
		hasRefreshToken: true,
		sessionStats: null,
		isPrimary: false,
		notes: null,
		billingType: null,
		...overrides,
	} as Account;
}

async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

async function mountTab(account: Account) {
	spyOn(api, "getAccounts").mockResolvedValue([account]);
	// Every other read the page makes fails; only the accounts list matters.
	spyOn(api, "get").mockRejectedValue(new Error("not under test"));
	client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false },
		},
	});
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root?.render(
			<QueryClientProvider client={client as QueryClient}>
				<MemoryRouter>
					<AccountsTab />
				</MemoryRouter>
			</QueryClientProvider>,
		);
	});
	await settle();
}

async function openMenu() {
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

function voiceItem(): HTMLElement | undefined {
	return Array.from(
		document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
	).find((el) => el.textContent === "Voice calls");
}

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	client?.clear();
	root = null;
	host = null;
	client = null;
	mock.restore();
});

describe("Accounts › Voice calls", () => {
	it("turns voice on through the API and reloads the accounts", async () => {
		const update = spyOn(api, "updateAccountVoiceEnabled").mockResolvedValue();
		await mountTab(makeAccount({ fastModeAvailable: true }));
		const loadsBefore = (api.getAccounts as ReturnType<typeof spyOn>).mock.calls
			.length;

		await openMenu();
		const item = voiceItem();
		expect(item?.getAttribute("aria-checked")).toBe("false");
		expect(item?.getAttribute("title")).toContain(
			"data controls have model training turned off",
		);
		await act(async () => item?.click());
		await settle();

		expect(update).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledWith("codex-1", true);
		expect(
			(api.getAccounts as ReturnType<typeof spyOn>).mock.calls.length,
		).toBeGreaterThan(loadsBefore);
	});

	it("turns an enabled account off", async () => {
		const update = spyOn(api, "updateAccountVoiceEnabled").mockResolvedValue();
		await mountTab(
			makeAccount({ fastModeAvailable: true, voiceEnabled: true }),
		);

		await openMenu();
		const item = voiceItem();
		expect(item?.getAttribute("aria-checked")).toBe("true");
		await act(async () => item?.click());
		await settle();

		expect(update).toHaveBeenCalledWith("codex-1", false);
	});

	it("is absent on a Codex account off the ChatGPT backend with voice off", async () => {
		await mountTab(makeAccount({ fastModeAvailable: false }));
		await openMenu();
		expect(
			document.querySelectorAll('[role="menuitemcheckbox"]').length,
		).toBeGreaterThan(0);
		expect(voiceItem()).toBeUndefined();
	});
});
