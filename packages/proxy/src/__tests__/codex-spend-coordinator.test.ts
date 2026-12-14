/**
 * Unit tests for CodexSpendCoordinator — the authority for autonomous
 * (scheduled-prime) Codex SPEND and the manual free-GET usage READ.
 *
 * Strategy: inject the policy dependencies via the coordinator's optional `deps`
 * constructor param — `getValidAccessToken`, `applyCodexObservation` (header
 * path), and `fetchCodexUsageStatus` + `applyCodexUsageStatus` + a
 * `readChatgptAccountId` stub (the free-GET read path) — so we can observe the
 * exact opts each applicator is called with and count calls. Injection (not
 * `mock.module`) is deliberate: bun's
 * `mock.module` registrations are GLOBAL for the whole test process and are NOT
 * undone by `mock.restore()`/`afterEach`, so they leak into every later file in
 * the suite. Plain `mock()`/closure doubles passed as deps stay local to this
 * file. The native ping transport (`sendCodexNativePing` from @clankermux/providers)
 * runs for real (the default dep) but issues its `fetch` against a mocked
 * `globalThis.fetch`, so we also count physical requests and can force a
 * transport failure. `getProvider("codex").parseRateLimit` (also the default dep)
 * runs against the real, self-registered Codex provider.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import {
	CODEX_PING_MODEL,
	type CodexCreditsInfo,
	type CodexRateLimitResetCreditsFetchResult,
	type CodexSubscription,
	type CodexUsageStatus,
	codexRateLimitResetCreditsCache,
	type FetchCodexSubscriptionArgs,
	type FetchCodexUsageStatusArgs,
	type UsageData,
	usageCache,
} from "@clankermux/providers";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import type {
	Account,
	AccountSubscriptionState,
	CodexRateLimitResetCreditConsumeRequest,
	CodexRateLimitResetCreditConsumeResult,
	InternalDispatchSpendRow,
} from "@clankermux/types";
import { CodexSpendCoordinator } from "../codex-spend-coordinator";
import {
	type ApplyCodexObservationOptions,
	type ApplyCodexUsageStatusOptions,
	applyCodexUsageStatus,
	type CodexObservationResult,
} from "../handlers/codex-observation";
import type { ProxyContext } from "../handlers/proxy-types";

// ---------------------------------------------------------------------------
// Injected test doubles — plain mock()/closures, wired through the coordinator's
// `deps` param in makeCoordinator(). No mock.module: those would leak globally.
// ---------------------------------------------------------------------------

// getValidAccessToken: pluggable impl so a test can gate the token (to let a
// concurrent caller join), force a refresh failure, or rotate the LIVE account
// object the way a real expired-token refresh does (the account is handed to the
// impl for exactly that).
let tokenImpl: (account: Account) => Promise<string> = async () => "token";
const mockGetValidAccessToken = mock((...args: unknown[]) =>
	tokenImpl(args[0] as Account),
);
// refreshAccessTokenSafe: the FORCED refresh the coordinator performs after a
// 401 from one of the free Codex reads. Pluggable so a test can return a new
// token, the SAME (already-rejected) token, or throw.
let forcedRefreshImpl: (account: Account) => Promise<string> = async () =>
	"fresh-token";
const mockRefreshAccessTokenSafe = mock((account: Account, _ctx: unknown) =>
	forcedRefreshImpl(account),
);
// The reset-credit read now reports the HTTP status alongside the summary, so a
// 401 is distinguishable from any other failure.
let resetCreditsFetchImpl: (
	token: string,
) => Promise<CodexRateLimitResetCreditsFetchResult> = async () => ({
	summary: { availableCount: 2, credits: [] },
	status: 200,
});
const mockFetchCodexRateLimitResetCredits = mock((token: string) =>
	resetCreditsFetchImpl(token),
);
let consumeImpl: (
	token: string,
	request: CodexRateLimitResetCreditConsumeRequest,
) => Promise<CodexRateLimitResetCreditConsumeResult> = async () => ({
	outcome: "reset",
	windowsReset: 2,
});
const mockConsumeCodexRateLimitResetCredit = mock(
	(token: string, request: CodexRateLimitResetCreditConsumeRequest) =>
		consumeImpl(token, request),
);

// applyCodexObservation: records the opts it was called with and returns a
// pluggable observation.
let observationResult: CodexObservationResult = makeObservation();
const applyCalls: Array<{
	account: Account;
	response: Response;
	opts: ApplyCodexObservationOptions;
}> = [];
const mockApplyCodexObservation = mock(
	(
		account: Account,
		response: Response,
		_ctx: unknown,
		opts: ApplyCodexObservationOptions,
	) => {
		applyCalls.push({ account, response, opts });
		return { ...observationResult, responseStatus: response.status };
	},
);

// fetchCodexUsageStatus (the FREE GET): records the args it was called with and
// returns a pluggable CodexUsageStatus. Injected so a test can force ok/failure
// without any network and assert the fresh token + chatgpt account id flow.
let usageStatusResult: CodexUsageStatus = makeUsageStatus();
// Optional per-call override, for tests that need the GET to answer DIFFERENTLY
// on the first attempt and the post-refresh retry (or to park mid-flight).
let usageStatusImpl:
	| ((args: FetchCodexUsageStatusArgs) => Promise<CodexUsageStatus>)
	| null = null;
const fetchStatusCalls: FetchCodexUsageStatusArgs[] = [];
const mockFetchCodexUsageStatus = mock(
	async (args: FetchCodexUsageStatusArgs) => {
		fetchStatusCalls.push(args);
		if (usageStatusImpl) return usageStatusImpl(args);
		return usageStatusResult;
	},
);

// fetchCodexSubscription (the FREE subscription GET the usage read piggybacks
// on): injected so no test ever issues a real request to the billing endpoint,
// and so the throttle can be observed by counting calls. The default answers a
// transport failure, i.e. "captured nothing", which is the quietest outcome for
// the tests that are not about subscriptions.
let subscriptionResult: CodexSubscription = makeSubscription({
	ok: false,
	status: null,
});
const fetchSubscriptionCalls: FetchCodexSubscriptionArgs[] = [];
const mockFetchCodexSubscription = mock(
	async (args: FetchCodexSubscriptionArgs) => {
		fetchSubscriptionCalls.push(args);
		return subscriptionResult;
	},
);

// applyCodexUsageStatus (the JSON applicator): records the opts it was called with
// and returns a pluggable observation (reuses observationResult so isRateLimited
// drives the message wording).
const applyStatusCalls: Array<{
	account: Account;
	status: CodexUsageStatus;
	opts: ApplyCodexUsageStatusOptions;
}> = [];
const mockApplyCodexUsageStatus = mock(
	(
		account: Account,
		status: CodexUsageStatus,
		_ctx: unknown,
		opts: ApplyCodexUsageStatusOptions,
	) => {
		applyStatusCalls.push({ account, status, opts });
		return { ...observationResult, responseStatus: status.status ?? 200 };
	},
);

// ---------------------------------------------------------------------------
// fetch mock (drives the real sendCodexNativePing)
// ---------------------------------------------------------------------------

const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
let fetchImpl: (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response> = async () =>
	new Response("event: ignored\n\n", {
		status: 200,
		headers: { "x-codex-primary-reset-at": "1775000000" },
	});

const originalFetch = globalThis.fetch;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeUsageStatus(
	overrides: Partial<CodexUsageStatus> = {},
): CodexUsageStatus {
	return {
		usage: {
			five_hour: { utilization: 12, resets_at: null },
			seven_day: { utilization: 34, resets_at: null },
		},
		weeklyUsedPct: 34,
		allowed: true,
		limitReached: false,
		rateLimitReachedType: null,
		resetCreditsAvailableCount: null,
		ok: true,
		status: 200,
		...overrides,
	};
}

function makeSubscription(
	overrides: Partial<CodexSubscription> = {},
): CodexSubscription {
	return {
		activeStartMs: null,
		activeUntilMs: null,
		billingPeriod: null,
		willRenew: null,
		isDelinquent: null,
		graceEndsAtMs: null,
		becameDelinquentAtMs: null,
		planType: null,
		ok: false,
		unsupported: false,
		status: null,
		...overrides,
	};
}

function makeObservation(
	overrides: Partial<CodexObservationResult> = {},
): CodexObservationResult {
	return {
		usage: {
			five_hour: { utilization: 12, resets_at: null },
			seven_day: { utilization: 34, resets_at: null },
		},
		effectiveCredits: null,
		earliestResetMs: null,
		windowRolledOver: false,
		isRateLimited: false,
		responseStatus: 200,
		...overrides,
	};
}

function makeCodexAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		id: "acct-1",
		name: "codex-account",
		provider: "codex",
		refresh_token: "rt",
		access_token: "at",
		expires_at: Date.now() + 3600_000,
		created_at: Date.now(),
		auto_refresh_enabled: true,
		...overrides,
	});
}

function makeCtx() {
	const accounts = new Map<string, Account>();
	const getAccountCalls: string[] = [];
	const forceResetCalls: string[] = [];
	const resumeOverageCalls: string[] = [];
	const resolveLedgerCalls: Array<{
		id: string;
		status: string;
		windowsReset: number | null;
		errorMessage: string | null;
	}> = [];
	const manualLedgerEvents: Array<Record<string, unknown>> = [];
	const subscriptionWrites: Array<{
		id: string;
		state: AccountSubscriptionState;
	}> = [];
	const subscriptionTouches: Array<{ id: string; checkedAtMs: number }> = [];
	const anchorSyncs: Array<{ id: string; sync: Record<string, unknown> }> = [];
	const resumeReasonCalls: Array<{ id: string; reason: string }> = [];
	// Every internal_dispatch_spend row the coordinator booked — one per native
	// ping, the record of the proxy's own quota burn.
	const spendRows: InternalDispatchSpendRow[] = [];
	// Toggle: when true, every ledger write throws (proves writes never break
	// the consume flow).
	const ledgerFailure = { throwOnWrite: false };
	const ctx = {
		dbOps: {
			saveInternalDispatchSpend: mock(async (row: InternalDispatchSpendRow) => {
				spendRows.push(row);
			}),
			// Return a shallow COPY so a mid-flight mutation of the stored account
			// only affects a subsequent getAccount (mirrors a fresh DB re-read).
			getAccount: mock(async (id: string) => {
				getAccountCalls.push(id);
				const a = accounts.get(id);
				return a ? { ...a } : null;
			}),
			forceResetAccountRateLimit: mock(async (id: string) => {
				forceResetCalls.push(id);
				return true;
			}),
			// Compare-and-resume double: lifts the pause only when the stored row
			// is the proxy's own overage pause, mirroring the SQL predicate.
			resumeAccountIfOveragePaused: mock(async (id: string) => {
				resumeOverageCalls.push(id);
				const a = accounts.get(id);
				if (
					!a?.paused ||
					!a.auto_pause_on_overage_enabled ||
					(a.pause_reason != null && a.pause_reason !== "overage")
				) {
					return false;
				}
				a.paused = false;
				a.pause_reason = null;
				return true;
			}),
			setAccountSubscriptionState: mock(
				async (id: string, state: AccountSubscriptionState) => {
					subscriptionWrites.push({ id, state });
					const a = accounts.get(id);
					if (a) a.identity_subscription_checked_at = state.checkedAtMs;
				},
			),
			touchAccountSubscriptionCheck: mock(
				async (id: string, checkedAtMs: number) => {
					subscriptionTouches.push({ id, checkedAtMs });
					const a = accounts.get(id);
					if (a) a.identity_subscription_checked_at = checkedAtMs;
				},
			),
			syncProviderRenewalAnchor: mock(
				async (id: string, sync: Record<string, unknown>) => {
					anchorSyncs.push({ id, sync });
					return true;
				},
			),
			// Compare-and-resume double: lifts the pause only when the stored row
			// carries that exact reason, mirroring the SQL predicate.
			resumeAccountIfPausedWithReason: mock(
				async (id: string, reason: string) => {
					resumeReasonCalls.push({ id, reason });
					const a = accounts.get(id);
					if (!a?.paused || a.pause_reason !== reason) return false;
					a.paused = false;
					a.pause_reason = null;
					return true;
				},
			),
			resolveCodexResetCreditAttempt: mock(
				async (
					id: string,
					status: string,
					windowsReset: number | null,
					errorMessage: string | null,
				) => {
					if (ledgerFailure.throwOnWrite) throw new Error("ledger down");
					resolveLedgerCalls.push({ id, status, windowsReset, errorMessage });
				},
			),
			recordManualCodexResetCreditEvent: mock(
				async (input: Record<string, unknown>) => {
					if (ledgerFailure.throwOnWrite) throw new Error("ledger down");
					manualLedgerEvents.push({ ...input });
				},
			),
		},
		asyncWriter: {
			enqueue: (job: () => void | Promise<void>) => {
				void job();
			},
		},
	} as unknown as ProxyContext;
	return {
		ctx,
		getAccountCalls,
		forceResetCalls,
		resumeOverageCalls,
		resolveLedgerCalls,
		manualLedgerEvents,
		subscriptionWrites,
		subscriptionTouches,
		anchorSyncs,
		resumeReasonCalls,
		spendRows,
		ledgerFailure,
		setAccount: (a: Account) => accounts.set(a.id, a),
		mutateAccount: (id: string, patch: Partial<Account>) => {
			const a = accounts.get(id);
			if (a) Object.assign(a, patch);
		},
		deleteAccount: (id: string) => accounts.delete(id),
	};
}

function makeCoordinator() {
	const harness = makeCtx();
	// Inject the two policy doubles via deps; sendCodexNativePing and getProvider
	// fall through to their real defaults (real transport against mocked fetch,
	// real self-registered Codex provider for parseRateLimit).
	const coordinator = new CodexSpendCoordinator(harness.ctx, {
		getValidAccessToken: mockGetValidAccessToken,
		applyCodexObservation: mockApplyCodexObservation,
		applyCodexUsageStatus: mockApplyCodexUsageStatus,
		fetchCodexUsageStatus: mockFetchCodexUsageStatus,
		fetchCodexSubscription: mockFetchCodexSubscription,
		readChatgptAccountId: () => "acct-123",
		fetchCodexRateLimitResetCredits: mockFetchCodexRateLimitResetCredits,
		consumeCodexRateLimitResetCredit: mockConsumeCodexRateLimitResetCredit,
		refreshAccessTokenSafe: mockRefreshAccessTokenSafe,
	});
	return { coordinator, ...harness };
}

// Real-path harness for the END-TO-END manual-refresh tests. Unlike
// makeCoordinator() (which injects a DOUBLE for applyCodexObservation), this
// leaves applyCodexObservation, sendCodexNativePing, and getProvider at their
// REAL defaults so the whole side-effect chain — native ping → provider
// parseRateLimit → real applyCodexObservation → the real `usageCache` singleton —
// runs for real. Only getValidAccessToken is stubbed (to skip token/network
// work). This is how we prove the credits-carry-forward bug fix end-to-end: the
// old server callback did `usageCache.set(accountId, windowOnlyData)` which
// dropped prior codexCredits; the coordinator path routes through
// applyCodexObservation, which carries them forward.
function makeRealCoordinator() {
	const accounts = new Map<string, Account>();
	const resetSessionCalls: Array<{ accountId: string; now: number }> = [];
	const runSql: Array<{ sql: string; params: unknown[] }> = [];
	const ctx = {
		dbOps: {
			getAccount: async (id: string) => {
				const a = accounts.get(id);
				return a ? { ...a } : null;
			},
			saveInternalDispatchSpend: async () => {},
			setAccountSubscriptionState: async () => {},
			touchAccountSubscriptionCheck: async () => {},
			syncProviderRenewalAnchor: async () => false,
			resumeAccountIfPausedWithReason: async () => false,
			updateAccountUsage: () => {},
			updateAccountRateLimitMeta: () => {},
			resetConsecutiveRateLimits: async () => {},
			markAccountRateLimited: async () => 1,
			markAccountRateLimitedDeadlineOnly: async () => {},
			resetAccountSession: async (accountId: string, now: number) => {
				resetSessionCalls.push({ accountId, now });
			},
			getAdapter: () => ({
				get: async () => ({ rate_limited_until: null }),
				run: async (sql: string, params: unknown[]) => {
					runSql.push({ sql, params });
				},
				// The Codex usage-snapshot persist is credential-CAS'd and reads the
				// changed-row count. This double has no rows: report a match.
				runTransaction: async (body: () => number) => body(),
				getSQLiteDb: () => ({
					run: (sql: string, params: unknown[]) => {
						runSql.push({ sql, params });
						return { changes: 1 };
					},
				}),
			}),
		},
		asyncWriter: {
			// Run synchronously so cache/session side-effects are observable in-test.
			enqueue: (job: () => void | Promise<void>) => {
				void job();
			},
		},
	} as unknown as ProxyContext;
	// Inject ONLY the token stub; applyCodexObservation/sendCodexNativePing/
	// getProvider fall through to the real defaults.
	const coordinator = new CodexSpendCoordinator(ctx, {
		getValidAccessToken: mockGetValidAccessToken,
		fetchCodexRateLimitResetCredits: mockFetchCodexRateLimitResetCredits,
		// Stubbed even here: an unstubbed subscription read would issue a real
		// request to the billing endpoint and consume one of this harness's
		// queued fetch responses.
		fetchCodexSubscription: mockFetchCodexSubscription,
	});
	return {
		coordinator,
		setAccount: (a: Account) => accounts.set(a.id, a),
		resetSessionCalls,
		runSql,
	};
}

// Track ids seeded into the real usageCache singleton so afterEach can wipe them
// (the singleton persists across files → must not leak).
const seededCacheIds = new Set<string>();
function seedId(id: string): string {
	seededCacheIds.add(id);
	return id;
}

// Build a `GET /wham/usage` JSON fetch response (primary → five_hour, secondary
// → seven_day) for the REAL fetchCodexUsageStatus in the end-to-end read tests.
function whamUsageResponse(
	fiveHourPct: number,
	sevenDayPct: number,
	opts: {
		allowed?: boolean;
		limitReached?: boolean;
		credits?: {
			has_credits: boolean;
			balance?: number | string;
			unlimited?: boolean;
		};
		planType?: string | null;
		status?: number;
	} = {},
): Response {
	const fiveHourResetSec = Math.floor((Date.now() + 4 * 3600_000) / 1000);
	const sevenDayResetSec = Math.floor((Date.now() + 6 * 24 * 3600_000) / 1000);
	const body: Record<string, unknown> = {
		plan_type: opts.planType ?? null,
		rate_limit: {
			allowed: opts.allowed ?? true,
			limit_reached: opts.limitReached ?? false,
			primary_window: {
				used_percent: fiveHourPct,
				limit_window_seconds: 5 * 60 * 60,
				reset_at: fiveHourResetSec,
			},
			secondary_window: {
				used_percent: sevenDayPct,
				limit_window_seconds: 7 * 24 * 60 * 60,
				reset_at: sevenDayResetSec,
			},
		},
	};
	if (opts.credits) body.credits = opts.credits;
	return new Response(JSON.stringify(body), {
		status: opts.status ?? 200,
		headers: { "content-type": "application/json" },
	});
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------

beforeEach(() => {
	fetchCalls.length = 0;
	applyCalls.length = 0;
	fetchStatusCalls.length = 0;
	fetchSubscriptionCalls.length = 0;
	applyStatusCalls.length = 0;
	mockApplyCodexObservation.mockClear();
	mockApplyCodexUsageStatus.mockClear();
	mockFetchCodexUsageStatus.mockClear();
	mockFetchCodexSubscription.mockClear();
	mockGetValidAccessToken.mockClear();
	mockRefreshAccessTokenSafe.mockClear();
	mockFetchCodexRateLimitResetCredits.mockClear();
	mockConsumeCodexRateLimitResetCredit.mockClear();
	codexRateLimitResetCreditsCache.clear();
	tokenImpl = async () => "token";
	forcedRefreshImpl = async () => "fresh-token";
	resetCreditsFetchImpl = async () => ({
		summary: { availableCount: 2, credits: [] },
		status: 200,
	});
	consumeImpl = async () => ({ outcome: "reset", windowsReset: 2 });
	observationResult = makeObservation();
	usageStatusResult = makeUsageStatus();
	usageStatusImpl = null;
	subscriptionResult = makeSubscription({ ok: false, status: null });
	fetchImpl = async () =>
		new Response("event: ignored\n\n", {
			status: 200,
			headers: { "x-codex-primary-reset-at": "1775000000" },
		});
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		fetchCalls.push({ url: String(input), init: init ?? {} });
		return fetchImpl(input, init);
	}) as unknown as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	// Wipe any real-usageCache entries seeded by the end-to-end tests so the
	// shared singleton doesn't leak state into later files.
	for (const id of seededCacheIds) usageCache.delete(id);
	seededCacheIds.clear();
	codexRateLimitResetCreditsCache.clear();
});

// ---------------------------------------------------------------------------
// Earned reset-credit consumption. All transports are injected doubles: these
// tests can never redeem a real reset.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.consumeResetCredit", () => {
	it("consumes once, clears local limits, and refreshes reset metadata", async () => {
		const { coordinator, setAccount, forceResetCalls } = makeCoordinator();
		const id = seedId("consume-reset");
		setAccount(makeCodexAccount({ id, name: "codex-reset" }));
		usageCache.set(id, {
			five_hour: { utilization: 100, resets_at: null },
			seven_day: { utilization: 100, resets_at: null },
		});

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-123",
			creditId: "credit-456",
		});

		expect(mockConsumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
		expect(mockConsumeCodexRateLimitResetCredit).toHaveBeenCalledWith("token", {
			idempotencyKey: "redeem-123",
			creditId: "credit-456",
		});
		expect(forceResetCalls).toEqual([id]);
		expect(usageCache.get(id)).toBeNull();
		expect(mockFetchCodexRateLimitResetCredits).toHaveBeenCalledWith("token");
		expect(
			codexRateLimitResetCreditsCache.get(id)?.summary.availableCount,
		).toBe(2);
		expect(outcome).toEqual({
			status: "completed",
			accountName: "codex-reset",
			result: { outcome: "reset", windowsReset: 2 },
			resetMetadataRefreshed: true,
			availableResetCount: 2,
			localRateLimitStateCleared: true,
		});
	});

	// The proxy's own overage pause exists only because the week is spent. The
	// reset un-spends it, and neither automatic resumer fires afterwards (both
	// key on a reset deadline the redemption clears and the next free read
	// re-stamps a week out), so the redemption lifts the pause itself.
	it("a reset lifts the proxy's overage pause", async () => {
		const { coordinator, setAccount, resumeOverageCalls } = makeCoordinator();
		const id = seedId("consume-overage-pause");
		const account = makeCodexAccount({
			id,
			name: "codex-overage",
			paused: true,
			pause_reason: "overage",
			auto_pause_on_overage_enabled: true,
		});
		setAccount(account);

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-overage",
			creditId: "credit-1",
		});

		expect(outcome.status).toBe("completed");
		expect(resumeOverageCalls).toEqual([id]);
		expect(account.paused).toBe(false);
		expect(account.pause_reason).toBeNull();
	});

	it("a reset does NOT lift a manual pause", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("consume-manual-pause");
		const account = makeCodexAccount({
			id,
			name: "codex-manual",
			paused: true,
			pause_reason: "manual",
			auto_pause_on_overage_enabled: true,
		});
		setAccount(account);

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-manual",
			creditId: "credit-1",
		});

		expect(outcome.status).toBe("completed");
		expect(account.paused).toBe(true);
		expect(account.pause_reason).toBe("manual");
	});

	// alreadyRedeemed = the windows were restored by an EARLIER attempt whose
	// response was lost. A pending replay can surface it long after, once the
	// account has spent the restored week again — resuming would route a
	// re-exhausted account onto paid credits. Only a live `reset` resumes.
	it("alreadyRedeemed does NOT lift the overage pause", async () => {
		const { coordinator, setAccount, resumeOverageCalls, forceResetCalls } =
			makeCoordinator();
		const id = seedId("consume-already-redeemed-pause");
		const account = makeCodexAccount({
			id,
			name: "codex-already-redeemed",
			paused: true,
			pause_reason: "overage",
			auto_pause_on_overage_enabled: true,
		});
		setAccount(account);
		consumeImpl = async () => ({ outcome: "alreadyRedeemed", windowsReset: 0 });

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-already",
			creditId: "credit-1",
		});

		expect(outcome.status).toBe("completed");
		// The stale-state cleanup still runs (the windows DID change at some point)…
		expect(forceResetCalls).toEqual([id]);
		// …but the pause is not lifted on that evidence.
		expect(resumeOverageCalls).toEqual([]);
		expect(account.paused).toBe(true);
	});

	// The fence is raised the instant the outcome is known, BEFORE the ledger
	// await: a read issued while the ledger write is still pending is genuinely
	// post-reset and must apply, not be discarded as pre-reset.
	it("a read issued during the post-outcome ledger write applies", async () => {
		const { coordinator, setAccount, ctx } = makeCoordinator();
		const id = seedId("consume-ledger-await");
		setAccount(makeCodexAccount({ id, name: "codex-ledger-await" }));

		// Park the auto-row ledger resolve so the consume sits in its await.
		let releaseLedger!: () => void;
		const ledgerGate = new Promise<void>((res) => {
			releaseLedger = res;
		});
		(
			ctx.dbOps as { resolveCodexResetCreditAttempt: unknown }
		).resolveCodexResetCreditAttempt = async () => {
			await ledgerGate;
		};

		const consumeP = coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-ledger-await",
			creditId: "credit-1",
			autoApply: { ledgerRowId: "row-1" },
		});
		await flush();
		// The fence is already up while the consume is parked…
		expect(usageCache.get(id)).toBeNull();

		// …and a read issued now carries post-reset state: it applies.
		const fresh = await coordinator.readUsageStatus(id);
		expect(fresh.success).toBe(true);
		expect(fresh.message).not.toContain("superseded");
		expect(applyStatusCalls).toHaveLength(1);

		releaseLedger();
		const outcome = await consumeP;
		expect(outcome.status).toBe("completed");
	});

	it("a consume that restored nothing (noCredit) never touches the pause", async () => {
		const { coordinator, setAccount, resumeOverageCalls } = makeCoordinator();
		const id = seedId("consume-nocredit-pause");
		const account = makeCodexAccount({
			id,
			name: "codex-nocredit-paused",
			paused: true,
			pause_reason: "overage",
			auto_pause_on_overage_enabled: true,
		});
		setAccount(account);
		consumeImpl = async () => ({ outcome: "noCredit", windowsReset: 0 });

		await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-nocredit-paused",
		});

		expect(resumeOverageCalls).toEqual([]);
		expect(account.paused).toBe(true);
	});

	// A free usage GET that was ISSUED before the reset but RETURNS after it
	// carries the pre-reset snapshot (weekly 100%). Applying it would re-store
	// the exhausted reading the reset just cleared — and that stale 100% is what
	// the weekly-limit trigger and the pool-availability check consume, so it
	// could authorize a second redemption. The reset must supersede it.
	it("a usage read in flight during a reset does NOT re-apply its pre-reset snapshot", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("consume-inflight-read");
		setAccount(makeCodexAccount({ id, name: "codex-inflight" }));

		let releaseRead!: (s: CodexUsageStatus) => void;
		usageStatusImpl = () =>
			new Promise<CodexUsageStatus>((res) => {
				releaseRead = res;
			});

		// 1. The read is issued first and parks on the network.
		const readP = coordinator.readUsageStatus(id);
		await flush();

		// 2. The reset completes while the read is still in flight.
		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-inflight",
			creditId: "credit-1",
		});
		expect(outcome.status).toBe("completed");

		// 3. The stale read returns: it must be skipped, not applied.
		releaseRead(makeUsageStatus());
		const read = await readP;
		expect(read.success).toBe(true);
		expect(read.message).toContain("superseded by a newer observation");
		expect(applyStatusCalls).toHaveLength(0);
		expect(usageCache.get(id)).toBeNull();

		// 4. A read issued AFTER the reset reflects post-reset state and applies.
		usageStatusImpl = null;
		const later = await coordinator.readUsageStatus(id);
		expect(later.success).toBe(true);
		expect(applyStatusCalls).toHaveLength(1);
	});

	// Same race, later interleaving: the read has ALREADY passed its sequence
	// claim and is parked on the credential re-read (an await) when the reset
	// completes. The re-validation after that await must catch it.
	it("a read parked on its final account re-read when the reset completes does NOT apply", async () => {
		const { coordinator, setAccount, ctx } = makeCoordinator();
		const id = seedId("consume-inflight-reread");
		setAccount(makeCodexAccount({ id, name: "codex-inflight-reread" }));

		// Park ONLY the read's second getAccount (the credential re-read): the
		// first call (before the GET) and the consume's own call pass through.
		let releaseReread!: () => void;
		const rereadGate = new Promise<void>((res) => {
			releaseReread = res;
		});
		const realGetAccount = ctx.dbOps.getAccount.bind(ctx.dbOps);
		let readCalls = 0;
		let parked = false;
		(ctx.dbOps as { getAccount: typeof realGetAccount }).getAccount = async (
			accountId: string,
		) => {
			if (accountId === id && !parked && ++readCalls === 2) {
				parked = true;
				await rereadGate;
			}
			return realGetAccount(accountId);
		};

		const readP = coordinator.readUsageStatus(id);
		// Let the GET resolve and the read advance to (and park on) the re-read.
		await flush();
		await flush();
		expect(parked).toBe(true);

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-inflight-reread",
			creditId: "credit-1",
		});
		expect(outcome.status).toBe("completed");

		releaseReread();
		const read = await readP;
		expect(read.success).toBe(true);
		expect(read.message).toContain("superseded by a newer observation");
		expect(applyStatusCalls).toHaveLength(0);
		expect(usageCache.get(id)).toBeNull();
	});

	it("a consume that changed nothing upstream (noCredit) leaves an in-flight read valid", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("consume-inflight-nocredit");
		setAccount(makeCodexAccount({ id, name: "codex-inflight-none" }));
		consumeImpl = async () => ({ outcome: "noCredit", windowsReset: 0 });

		let releaseRead!: (s: CodexUsageStatus) => void;
		usageStatusImpl = () =>
			new Promise<CodexUsageStatus>((res) => {
				releaseRead = res;
			});
		const readP = coordinator.readUsageStatus(id);
		await flush();

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-inflight-none",
		});
		expect(outcome.status).toBe("completed");

		// Nothing was reset, so the snapshot the read carries is still current.
		releaseRead(makeUsageStatus());
		const read = await readP;
		expect(read.success).toBe(true);
		expect(applyStatusCalls).toHaveLength(1);
	});

	it("treats noCredit as a completed business outcome without clearing local limits", async () => {
		const { coordinator, setAccount, forceResetCalls } = makeCoordinator();
		const id = seedId("consume-none");
		setAccount(makeCodexAccount({ id, name: "codex-none" }));
		usageCache.set(id, {
			five_hour: { utilization: 50, resets_at: null },
			seven_day: { utilization: 60, resets_at: null },
		});
		consumeImpl = async () => ({ outcome: "noCredit", windowsReset: 0 });

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "redeem-none",
		});

		expect(outcome.status).toBe("completed");
		if (outcome.status === "completed") {
			expect(outcome.result.outcome).toBe("noCredit");
			expect(outcome.localRateLimitStateCleared).toBe(false);
		}
		expect(forceResetCalls).toEqual([]);
		expect(usageCache.get(id)).not.toBeNull();
	});

	it("returns an ambiguous transport failure without clearing state or inventing an outcome", async () => {
		const { coordinator, setAccount, forceResetCalls } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "consume-failure", name: "codex-fail" }));
		consumeImpl = async () => {
			throw new Error("upstream timed out");
		};

		const outcome = await coordinator.consumeResetCredit("consume-failure", {
			idempotencyKey: "redeem-retry-me",
		});

		expect(outcome).toEqual({
			status: "failed",
			message:
				"Failed to apply a banked reset for 'codex-fail': upstream timed out",
		});
		expect(forceResetCalls).toEqual([]);
		expect(mockFetchCodexRateLimitResetCredits).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// consumeResetCredit — reset-credit ledger writes (auto resolve vs manual event)
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.consumeResetCredit — ledger", () => {
	const businessOutcomes = [
		{ outcome: "reset", windowsReset: 2 },
		{ outcome: "nothingToReset", windowsReset: 0 },
		{ outcome: "noCredit", windowsReset: 0 },
		{ outcome: "alreadyRedeemed", windowsReset: 1 },
	] as const;

	for (const business of businessOutcomes) {
		it(`auto path resolves the claimed ledger row with outcome '${business.outcome}'`, async () => {
			const {
				coordinator,
				setAccount,
				resolveLedgerCalls,
				manualLedgerEvents,
			} = makeCoordinator();
			const id = seedId(`ledger-auto-${business.outcome}`);
			setAccount(makeCodexAccount({ id, name: "codex-ledger" }));
			consumeImpl = async () => ({ ...business });

			const outcome = await coordinator.consumeResetCredit(id, {
				idempotencyKey: `codex-reset-auto:${id}:credit-1:1`,
				creditId: "credit-1",
				autoApply: { ledgerRowId: `${id}:credit-1:1` },
			});

			expect(outcome.status).toBe("completed");
			expect(resolveLedgerCalls).toEqual([
				{
					id: `${id}:credit-1:1`,
					status: business.outcome,
					windowsReset: business.windowsReset,
					errorMessage: null,
				},
			]);
			// Auto attempts never double-book a manual event.
			expect(manualLedgerEvents).toEqual([]);
		});
	}

	it("manual path records a manual ledger event with the business outcome", async () => {
		const { coordinator, setAccount, resolveLedgerCalls, manualLedgerEvents } =
			makeCoordinator();
		const id = seedId("ledger-manual");
		setAccount(makeCodexAccount({ id, name: "codex-manual" }));
		consumeImpl = async () => ({ outcome: "reset", windowsReset: 3 });

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "manual-key-1",
			creditId: "credit-9",
		});

		expect(outcome.status).toBe("completed");
		expect(resolveLedgerCalls).toEqual([]);
		expect(manualLedgerEvents).toEqual([
			{
				accountId: id,
				accountName: "codex-manual",
				creditId: "credit-9",
				idempotencyKey: "manual-key-1",
				status: "reset",
				windowsReset: 3,
				errorMessage: null,
			},
		]);
	});

	it("manual path records creditId null when the request omits it", async () => {
		const { coordinator, setAccount, manualLedgerEvents } = makeCoordinator();
		const id = seedId("ledger-manual-nocredit");
		setAccount(makeCodexAccount({ id, name: "codex-manual" }));
		consumeImpl = async () => ({ outcome: "noCredit", windowsReset: 0 });

		await coordinator.consumeResetCredit(id, {
			idempotencyKey: "manual-key-2",
		});

		expect(manualLedgerEvents).toEqual([
			{
				accountId: id,
				accountName: "codex-manual",
				creditId: null,
				idempotencyKey: "manual-key-2",
				status: "noCredit",
				windowsReset: 0,
				errorMessage: null,
			},
		]);
	});

	it("a failed AUTO dispatch leaves the pending row untouched (same-key retry)", async () => {
		const { coordinator, setAccount, resolveLedgerCalls, manualLedgerEvents } =
			makeCoordinator();
		const id = seedId("ledger-auto-fail");
		setAccount(makeCodexAccount({ id, name: "codex-fail" }));
		consumeImpl = async () => {
			throw new Error("upstream timed out");
		};

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: `codex-reset-auto:${id}:credit-1:1`,
			creditId: "credit-1",
			autoApply: { ledgerRowId: `${id}:credit-1:1` },
		});

		expect(outcome.status).toBe("failed");
		// The pending auto row must NOT be resolved (nor a manual event booked):
		// the next tick retries with the same idempotency key.
		expect(resolveLedgerCalls).toEqual([]);
		expect(manualLedgerEvents).toEqual([]);
	});

	it("a failed MANUAL dispatch records a manual 'failed' event with the message", async () => {
		const { coordinator, setAccount, resolveLedgerCalls, manualLedgerEvents } =
			makeCoordinator();
		const id = seedId("ledger-manual-fail");
		setAccount(makeCodexAccount({ id, name: "codex-fail" }));
		consumeImpl = async () => {
			throw new Error("upstream timed out");
		};

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "manual-key-3",
			creditId: "credit-1",
		});

		expect(outcome.status).toBe("failed");
		expect(resolveLedgerCalls).toEqual([]);
		expect(manualLedgerEvents).toEqual([
			{
				accountId: id,
				accountName: "codex-fail",
				creditId: "credit-1",
				idempotencyKey: "manual-key-3",
				status: "failed",
				windowsReset: null,
				errorMessage:
					"Failed to apply a banked reset for 'codex-fail': upstream timed out",
			},
		]);
	});

	it("a MANUAL validation failure (non-codex account) records a manual 'failed' event", async () => {
		const { coordinator, setAccount, manualLedgerEvents } = makeCoordinator();
		const id = seedId("ledger-manual-validation");
		setAccount(
			makeCodexAccount({ id, name: "not-codex", provider: "anthropic" }),
		);

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "manual-key-4",
		});

		expect(outcome.status).toBe("failed");
		expect(manualLedgerEvents).toHaveLength(1);
		expect(manualLedgerEvents[0]).toMatchObject({
			accountId: id,
			accountName: "not-codex",
			status: "failed",
			windowsReset: null,
		});
	});

	it("a ledger-write throw does not break the AUTO consume result", async () => {
		const { coordinator, setAccount, ledgerFailure } = makeCoordinator();
		const id = seedId("ledger-throw-auto");
		setAccount(makeCodexAccount({ id, name: "codex-ledger-down" }));
		ledgerFailure.throwOnWrite = true;
		consumeImpl = async () => ({ outcome: "reset", windowsReset: 2 });

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: `codex-reset-auto:${id}:credit-1:1`,
			creditId: "credit-1",
			autoApply: { ledgerRowId: `${id}:credit-1:1` },
		});

		expect(outcome.status).toBe("completed");
		if (outcome.status === "completed") {
			expect(outcome.result).toEqual({ outcome: "reset", windowsReset: 2 });
		}
	});

	it("a ledger-write throw does not break the MANUAL consume result", async () => {
		const { coordinator, setAccount, ledgerFailure } = makeCoordinator();
		const id = seedId("ledger-throw-manual");
		setAccount(makeCodexAccount({ id, name: "codex-ledger-down" }));
		ledgerFailure.throwOnWrite = true;
		consumeImpl = async () => ({ outcome: "noCredit", windowsReset: 0 });

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "manual-key-5",
		});

		expect(outcome.status).toBe("completed");
		if (outcome.status === "completed") {
			expect(outcome.result.outcome).toBe("noCredit");
		}
	});
});

// ---------------------------------------------------------------------------
// Per-cause gate
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — per-cause gate", () => {
	it("rejects a scheduled prime when auto-refresh is off (no fetch, no applicator)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: false }));

		const result = await coordinator.observe("a", "scheduled-prime");

		expect(result.status).toBe("skipped");
		if (result.status === "skipped") {
			expect(result.reason).toContain("auto-refresh disabled");
		}
		expect(fetchCalls.length).toBe(0);
		expect(mockApplyCodexObservation).not.toHaveBeenCalled();
	});

	it("lets a manual refresh proceed even when auto-refresh is off", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: false }));

		const result = await coordinator.observe("a", "manual-refresh");

		expect(result.status).toBe("completed");
		expect(fetchCalls.length).toBe(1);
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(1);
	});
});

// ---------------------------------------------------------------------------
// Validation → skipped
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — validation", () => {
	it("skips when the account is missing", async () => {
		const { coordinator } = makeCoordinator();
		const result = await coordinator.observe("ghost", "manual-refresh");
		expect(result.status).toBe("skipped");
		if (result.status === "skipped") {
			expect(result.reason).toContain("not found");
		}
		expect(fetchCalls.length).toBe(0);
	});

	it("skips a non-codex account", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", provider: "anthropic" }));
		const result = await coordinator.observe("a", "manual-refresh");
		expect(result.status).toBe("skipped");
		if (result.status === "skipped") {
			expect(result.reason).toContain("is not a Codex account");
		}
		expect(fetchCalls.length).toBe(0);
	});

	it("skips an account with no tokens", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "a", access_token: null, refresh_token: "" }),
		);
		const result = await coordinator.observe("a", "manual-refresh");
		expect(result.status).toBe("skipped");
		if (result.status === "skipped") {
			expect(result.reason).toContain("has no tokens");
		}
		expect(fetchCalls.length).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Concurrency + in-flight lifecycle
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — concurrency", () => {
	it("concurrent scheduled+manual share ONE native fetch and ONE applicator call", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "x", auto_refresh_enabled: true }));

		// Gate the token so the manual caller joins before the ping fires.
		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});

		const p1 = coordinator.observe("x", "scheduled-prime");
		const p2 = coordinator.observe("x", "manual-refresh");
		await flush();
		release();
		const [r1, r2] = await Promise.all([p1, p2]);

		expect(fetchCalls.length).toBe(1);
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(1);
		expect(mockGetValidAccessToken).toHaveBeenCalledTimes(1);
		// Scheduled wins the accounting tie: counted once as count-only.
		expect(applyCalls[0]?.opts.requestAccounting).toBe("count-only");
		expect(r1.status).toBe("completed");
		expect(r2.status).toBe("completed");
		// All joiners observe the SAME shared result object.
		expect(r1).toBe(r2);
	});

	it("distinct account ids run independently (two fetches, two applicator calls)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		setAccount(
			makeCodexAccount({
				id: "b",
				name: "codex-b",
				auto_refresh_enabled: true,
			}),
		);

		const [ra, rb] = await Promise.all([
			coordinator.observe("a", "scheduled-prime"),
			coordinator.observe("b", "scheduled-prime"),
		]);

		expect(ra.status).toBe("completed");
		expect(rb.status).toBe("completed");
		expect(fetchCalls.length).toBe(2);
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(2);
	});

	it("clears the in-flight entry after success so a later call issues a fresh spend", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		const r1 = await coordinator.observe("a", "scheduled-prime");
		const r2 = await coordinator.observe("a", "scheduled-prime");

		expect(r1.status).toBe("completed");
		expect(r2.status).toBe("completed");
		// Not shared (sequential): each issued its own physical request.
		expect(fetchCalls.length).toBe(2);
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(2);
	});

	it("clears the in-flight entry after a transport error so a later call retries", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		fetchImpl = async () => {
			throw new Error("network down");
		};
		const r1 = await coordinator.observe("a", "manual-refresh");
		expect(r1.status).toBe("failed");

		// Next call succeeds — proving the entry was cleared, not stuck.
		fetchImpl = async () => new Response("event: ignored\n\n", { status: 200 });
		const r2 = await coordinator.observe("a", "manual-refresh");
		expect(r2.status).toBe("completed");
		expect(fetchCalls.length).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// Accounting
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — accounting", () => {
	it("scheduled-only spend is counted (count-only)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		await coordinator.observe("a", "scheduled-prime");

		expect(applyCalls[0]?.opts.requestAccounting).toBe("count-only");
		expect(applyCalls[0]?.opts.source).toBe("scheduled-prime");
	});

	it("manual-only spend is NOT counted (none)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		await coordinator.observe("a", "manual-refresh");

		expect(applyCalls[0]?.opts.requestAccounting).toBe("none");
		expect(applyCalls[0]?.opts.source).toBe("manual-refresh");
	});
});

// ---------------------------------------------------------------------------
// internal_dispatch_spend — the ping is a real quota spend and has to be booked
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — internal dispatch spend", () => {
	it("books one row per native ping, source auto-refresh, every token field null", async () => {
		const { coordinator, setAccount, spendRows } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		const before = Date.now();

		await coordinator.observe("a", "scheduled-prime");

		expect(spendRows).toHaveLength(1);
		const row = spendRows[0];
		expect(row.accountId).toBe("a");
		expect(row.source).toBe("auto-refresh");
		expect(row.model).toBe(CODEX_PING_MODEL);
		expect(row.httpStatus).toBe(200);
		// Null is a READING here, not a gap: the transport cancels the response body
		// to bound generation, so no usage is ever parsed. A zero would claim the
		// provider reported zero.
		expect(row.inputTokens).toBeNull();
		expect(row.outputTokens).toBeNull();
		expect(row.cacheReadInputTokens).toBeNull();
		expect(row.cacheCreationInputTokens).toBeNull();
		expect(row.startedAt).toBeGreaterThanOrEqual(before);
		expect(row.completedAt).not.toBeNull();
		expect(row.completedAt as number).toBeGreaterThanOrEqual(row.startedAt);
		// No forwardToClient request id exists here, so the id is minted.
		expect(row.id).not.toBe("a");
		expect(row.id.length).toBeGreaterThan(0);
	});

	it("books the spend on a 429 too — the quota was consumed either way", async () => {
		const { coordinator, setAccount, spendRows } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		fetchImpl = async () =>
			new Response("rate limited", {
				status: 429,
				headers: { "x-codex-primary-reset-at": "1775000000" },
			});

		await coordinator.observe("a", "scheduled-prime");

		expect(spendRows.map((r) => r.httpStatus)).toEqual([429]);
	});

	it("books nothing when the transport never produced a response", async () => {
		const { coordinator, setAccount, spendRows } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		fetchImpl = async () => {
			throw new Error("network down");
		};

		await coordinator.observe("a", "scheduled-prime");

		// No status, and no evidence the request reached the backend.
		expect(spendRows).toHaveLength(0);
	});

	it("books one row per PHYSICAL ping when concurrent causes share the request", async () => {
		const { coordinator, setAccount, spendRows } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		tokenImpl = async () => {
			await gate;
			return "token";
		};

		const first = coordinator.observe("a", "scheduled-prime");
		const second = coordinator.observe("a", "manual-refresh");
		release();
		await Promise.all([first, second]);

		// One shared physical ping ⇒ one spend, never one per joined cause.
		expect(fetchCalls.length).toBe(1);
		expect(spendRows).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// Rate-limit action (success must NOT apply a cooldown)
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — rate-limit action", () => {
	it("uses skip on a successful response (no cooldown on a healthy account)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		await coordinator.observe("a", "manual-refresh");

		expect(applyCalls[0]?.opts.rateLimitAction.kind).toBe("skip");
		expect(applyCalls[0]?.opts.successRecovery).toBe("scheduled-prime");
	});

	it("uses apply on a 429 (applicator owns the cooldown)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		fetchImpl = async () =>
			new Response("rate limited", {
				status: 429,
				headers: { "x-codex-primary-reset-at": "1775000000" },
			});

		const result = await coordinator.observe("a", "manual-refresh");

		expect(result.status).toBe("completed");
		if (result.status === "completed") {
			expect(result.responseStatus).toBe(429);
			expect(result.responseOk).toBe(false);
		}
		expect(applyCalls[0]?.opts.rateLimitAction.kind).toBe("apply");
	});
	it("passes the exhausted weekly reset to the scheduled-prime cooldown", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		const now = Math.floor(Date.now() / 1000) * 1000;
		const weeklyReset = now + 4 * 24 * 60 * 60 * 1000;
		fetchImpl = async () =>
			new Response("rate limited", {
				status: 429,
				headers: {
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-used-percent": "0",
					"x-codex-primary-reset-at": String((now + 3600000) / 1000),
					"x-codex-secondary-window-minutes": "10080",
					"x-codex-secondary-used-percent": "100",
					"x-codex-secondary-reset-at": String(weeklyReset / 1000),
				},
			});

		await coordinator.observe("a", "scheduled-prime");

		expect(fetchCalls).toHaveLength(1);
		expect(applyCalls).toHaveLength(1);
		expect(applyCalls[0]?.opts.rateLimitAction).toEqual({ kind: "apply" });
		expect(applyCalls[0]?.opts.rateLimitInfo.resetTime).toBe(weeklyReset);
	});
});

// ---------------------------------------------------------------------------
// Failure paths — no translated fallback
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — failures", () => {
	it("returns failed on a token refresh error without any fetch or applicator", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		tokenImpl = async () => {
			throw new Error("invalid_grant");
		};

		const result = await coordinator.observe("a", "manual-refresh");

		expect(result.status).toBe("failed");
		if (result.status === "failed") {
			expect(result.message).toContain("Could not refresh access token");
		}
		expect(fetchCalls.length).toBe(0);
		expect(mockApplyCodexObservation).not.toHaveBeenCalled();
	});

	it("returns failed on a native transport error and does NOT fall back to a translated request", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));
		fetchImpl = async () => {
			throw new Error("network down");
		};

		const result = await coordinator.observe("a", "manual-refresh");

		expect(result.status).toBe("failed");
		if (result.status === "failed") {
			expect(result.message).toContain("Codex request failed");
		}
		// Exactly one native attempt; no applicator, no second (translated) request.
		expect(fetchCalls.length).toBe(1);
		expect(mockApplyCodexObservation).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Last-moment scheduled gate
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — last-moment scheduled gate", () => {
	it("suppresses a scheduled-only prime when auto-refresh is disabled during the token refresh", async () => {
		const { coordinator, setAccount, mutateAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		// Gate the token; flip auto-refresh OFF while the refresh is in flight.
		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});

		const p = coordinator.observe("a", "scheduled-prime");
		await flush();
		mutateAccount("a", { auto_refresh_enabled: false });
		release();
		const result = await p;

		expect(result.status).toBe("skipped");
		if (result.status === "skipped") {
			expect(result.reason).toContain("auto-refresh disabled");
		}
		// Suppressed BEFORE the ping — no spend.
		expect(fetchCalls.length).toBe(0);
		expect(mockApplyCodexObservation).not.toHaveBeenCalled();
	});

	it("a joined manual cause authorizes the spend even if auto-refresh was disabled mid-refresh", async () => {
		const { coordinator, setAccount, mutateAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});

		const pScheduled = coordinator.observe("a", "scheduled-prime");
		const pManual = coordinator.observe("a", "manual-refresh");
		await flush();
		mutateAccount("a", { auto_refresh_enabled: false });
		release();
		const [rScheduled, rManual] = await Promise.all([pScheduled, pManual]);

		// Manual consent authorized the single shared request.
		expect(rScheduled.status).toBe("completed");
		expect(rManual.status).toBe("completed");
		expect(fetchCalls.length).toBe(1);
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(1);
		// Scheduled still won the accounting tie.
		expect(applyCalls[0]?.opts.requestAccounting).toBe("count-only");
	});
});

// ---------------------------------------------------------------------------
// Read-only earned reset metadata
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.refreshResetCredits", () => {
	it("stores a normalized reset summary without issuing a model request", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "reset-a" }));

		const outcome = await coordinator.refreshResetCredits("reset-a", true);

		expect(outcome.success).toBe(true);
		expect(mockFetchCodexRateLimitResetCredits).toHaveBeenCalledWith("token");
		expect(fetchCalls).toHaveLength(0);
		expect(
			codexRateLimitResetCreditsCache.get("reset-a")?.summary.availableCount,
		).toBe(2);
	});

	it("uses the fresh cache for a background refresh", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "reset-b" }));
		codexRateLimitResetCreditsCache.set("reset-b", {
			availableCount: 1,
			credits: [],
		});

		const outcome = await coordinator.refreshResetCredits("reset-b");

		expect(outcome.success).toBe(true);
		expect(mockFetchCodexRateLimitResetCredits).not.toHaveBeenCalled();
		expect(mockGetValidAccessToken).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// refreshManual — CodexUsageRefreshOutcome mapping
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.refreshManual — GET-only (zero-cost)", () => {
	it("reads the FREE GET and never issues a native ping", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", name: "codex-x" }));
		usageStatusResult = makeUsageStatus();

		const outcome = await coordinator.refreshManual("a");

		expect(outcome).toEqual({
			success: true,
			message: "Usage refreshed for 'codex-x' (5h: 12%, 7d: 34%).",
		});
		// The free GET ran; the JSON applicator ran with `none` accounting.
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(applyStatusCalls[0]?.opts.requestAccounting).toBe("none");
		// The fresh token + chatgpt account id were passed to the GET.
		expect(fetchStatusCalls[0]?.accessToken).toBe("token");
		expect(fetchStatusCalls[0]?.chatgptAccountId).toBe("acct-123");
		// Absolutely NO native ping (no global fetch) and no header applicator.
		expect(fetchCalls.length).toBe(0);
		expect(mockApplyCodexObservation).not.toHaveBeenCalled();
		// The separate reset-credit GET still ran (kept separate).
		expect(mockFetchCodexRateLimitResetCredits).toHaveBeenCalledTimes(1);
	});

	it("does not celebrate an exhausted (rate-limited) account", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", name: "codex-x" }));
		observationResult = makeObservation({ isRateLimited: true });
		usageStatusResult = makeUsageStatus({ allowed: false, limitReached: true });

		const outcome = await coordinator.refreshManual("a");

		expect(outcome.success).toBe(true);
		expect(outcome.message).toBe(
			"Usage refreshed for 'codex-x' — account is rate limited (5h: 12%, 7d: 34%).",
		);
		expect(fetchCalls.length).toBe(0);
	});

	it("proceeds even when auto_refresh_enabled is 0 (a free read is always allowed)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({
				id: "a",
				name: "codex-x",
				auto_refresh_enabled: false,
			}),
		);

		const outcome = await coordinator.refreshManual("a");

		expect(outcome).toEqual({
			success: true,
			message: "Usage refreshed for 'codex-x' (5h: 12%, 7d: 34%).",
		});
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(fetchCalls.length).toBe(0);
	});

	it("on a GET failure keeps the prior cache, applies nothing, and sends NO ping", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("get-fail");
		setAccount(makeCodexAccount({ id, name: "codex-x" }));
		const prior: UsageData = {
			five_hour: { utilization: 55, resets_at: null },
			seven_day: { utilization: 66, resets_at: null },
		};
		usageCache.set(id, prior);
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: 500,
			usage: null,
		});

		const outcome = await coordinator.refreshManual(id);

		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain("Codex usage read failed for 'codex-x'");
		// No applicator call, no native ping, and the prior cache is untouched.
		expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();
		expect(fetchCalls.length).toBe(0);
		expect(usageCache.get(id)).toEqual(prior);
	});

	it("on a network throw (status null) keeps the cache and sends NO ping", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", name: "codex-x" }));
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: null,
			usage: null,
		});

		const outcome = await coordinator.refreshManual("a");

		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain("(status network error)");
		expect(fetchCalls.length).toBe(0);
		expect(mockApplyCodexObservation).not.toHaveBeenCalled();
	});

	it("maps a non-codex account to a failure outcome without a read", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "a", name: "codex-x", provider: "anthropic" }),
		);

		const outcome = await coordinator.refreshManual("a");

		expect(outcome.success).toBe(false);
		// Both halves reject a non-Codex account, so the combined message leads with
		// the usage half and appends the reset-credit half.
		expect(
			outcome.message.startsWith("Account 'codex-x' is not a Codex account"),
		).toBe(true);
		expect(outcome.message).toContain("banked-reset refresh also failed");
		expect(mockFetchCodexUsageStatus).not.toHaveBeenCalled();
	});

	it("maps a token refresh failure to a failure outcome without a read or ping", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", name: "codex-x" }));
		tokenImpl = async () => {
			throw new Error("invalid_grant");
		};

		const outcome = await coordinator.refreshManual("a");

		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain(
			"Could not refresh access token for 'codex-x'",
		);
		expect(mockFetchCodexUsageStatus).not.toHaveBeenCalled();
		expect(fetchCalls.length).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// readUsageStatus in-flight dedup + isolation from the spend dedup
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.readUsageStatus — subscription capture", () => {
	const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
	const activeSubscription = (overrides: Partial<CodexSubscription> = {}) =>
		makeSubscription({
			planType: "plus",
			activeUntilMs: Date.now() + 20 * 86_400_000,
			billingPeriod: "monthly",
			willRenew: true,
			isDelinquent: false,
			ok: true,
			status: 200,
			...overrides,
		});

	it("persists the period and syncs the anchor after a successful read", async () => {
		const { coordinator, setAccount, subscriptionWrites, anchorSyncs } =
			makeCoordinator();
		const id = seedId("sub-capture-ok");
		setAccount(makeCodexAccount({ id }));
		const subscription = activeSubscription();
		subscriptionResult = subscription;

		const outcome = await coordinator.readUsageStatus(id);

		expect(outcome.success).toBe(true);
		expect(subscriptionWrites).toEqual([
			{
				id,
				state: {
					endsAtMs: subscription.activeUntilMs,
					willRenew: true,
					graceEndsAtMs: null,
					checkedAtMs: expect.any(Number),
				},
			},
		]);
		expect(anchorSyncs).toEqual([
			{
				id,
				sync: {
					endsAtMs: subscription.activeUntilMs,
					cadence: "monthly",
					graceEndsAtMs: null,
				},
			},
		]);
	});

	it("uses the token the read actually used, not the rejected one", async () => {
		// On the 401 path the retry token is never assigned back to the local
		// variable, so a capture reading that variable would present the token the
		// provider has just rejected.
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("sub-capture-401");
		setAccount(makeCodexAccount({ id }));
		forcedRefreshImpl = async () => "rotated-token";
		let attempt = 0;
		usageStatusImpl = async () => {
			attempt++;
			return attempt === 1
				? makeUsageStatus({ ok: false, status: 401, usage: null })
				: makeUsageStatus();
		};
		subscriptionResult = activeSubscription();

		await coordinator.readUsageStatus(id);

		expect(fetchSubscriptionCalls).toHaveLength(1);
		expect(fetchSubscriptionCalls[0]?.accessToken).toBe("rotated-token");
	});

	it("throttles on checked_at alone, including after a 404", async () => {
		const { coordinator, setAccount, mutateAccount, subscriptionWrites } =
			makeCoordinator();
		const id = seedId("sub-capture-throttle");
		setAccount(makeCodexAccount({ id }));
		// The 404 account: no subscription record, so the period stays null
		// forever. Gating on the period instead of on checked_at would re-issue
		// the GET on every poll.
		subscriptionResult = makeSubscription({ unsupported: true, status: 404 });

		await coordinator.readUsageStatus(id);
		expect(fetchSubscriptionCalls).toHaveLength(1);
		expect(subscriptionWrites).toHaveLength(1);
		expect(subscriptionWrites[0]?.state.endsAtMs).toBeNull();

		await coordinator.readUsageStatus(id);
		expect(fetchSubscriptionCalls).toHaveLength(1);

		mutateAccount(id, {
			identity_subscription_checked_at: Date.now() - SIX_HOURS_MS - 1,
		});
		await coordinator.readUsageStatus(id);
		expect(fetchSubscriptionCalls).toHaveLength(2);
	});

	it("advances only the throttle when the read failed", async () => {
		const { coordinator, setAccount, subscriptionWrites, subscriptionTouches } =
			makeCoordinator();
		const id = seedId("sub-capture-failed");
		setAccount(makeCodexAccount({ id }));
		subscriptionResult = makeSubscription({ ok: false, status: 502 });

		await coordinator.readUsageStatus(id);

		// Writing the empty state would erase a period an earlier read observed.
		expect(subscriptionWrites).toEqual([]);
		expect(subscriptionTouches).toEqual([
			{ id, checkedAtMs: expect.any(Number) },
		]);
	});

	it("never issues the GET without a workspace id, and leaves the throttle alone", async () => {
		const harness = makeCtx();
		const coordinator = new CodexSpendCoordinator(harness.ctx, {
			getValidAccessToken: mockGetValidAccessToken,
			applyCodexUsageStatus: mockApplyCodexUsageStatus,
			fetchCodexUsageStatus: mockFetchCodexUsageStatus,
			fetchCodexSubscription: mockFetchCodexSubscription,
			readChatgptAccountId: () => null,
		});
		const id = seedId("sub-capture-no-account-id");
		harness.setAccount(makeCodexAccount({ id }));

		const outcome = await coordinator.readUsageStatus(id);

		expect(outcome.success).toBe(true);
		expect(fetchSubscriptionCalls).toEqual([]);
		expect(harness.subscriptionTouches).toEqual([]);
	});

	it("resumes an account paused for a lapsed subscription, and nothing else", async () => {
		const { coordinator, setAccount, resumeReasonCalls } = makeCoordinator();
		const id = seedId("sub-capture-resume");
		const account = makeCodexAccount({
			id,
			paused: true,
			pause_reason: "subscription_expired",
		});
		setAccount(account);
		subscriptionResult = activeSubscription();

		await coordinator.readUsageStatus(id);

		expect(resumeReasonCalls).toEqual([{ id, reason: "subscription_expired" }]);
		expect(account.paused).toBe(false);
	});

	it("does not resume on a delinquent or lapsed subscription", async () => {
		for (const subscription of [
			activeSubscription({ isDelinquent: true }),
			activeSubscription({ activeUntilMs: Date.now() - 86_400_000 }),
			makeSubscription({ unsupported: true, status: 404 }),
		]) {
			const { coordinator, setAccount, resumeReasonCalls } = makeCoordinator();
			const id = seedId(`sub-capture-no-resume-${subscription.status}`);
			setAccount(
				makeCodexAccount({
					id,
					paused: true,
					pause_reason: "subscription_expired",
				}),
			);
			subscriptionResult = subscription;

			await coordinator.readUsageStatus(id);

			expect(resumeReasonCalls).toEqual([]);
		}
	});

	it("keeps the usage read successful when the capture throws", async () => {
		const { coordinator, setAccount, ctx } = makeCoordinator();
		const id = seedId("sub-capture-throws");
		setAccount(makeCodexAccount({ id }));
		subscriptionResult = activeSubscription();
		(
			ctx.dbOps as { setAccountSubscriptionState: unknown }
		).setAccountSubscriptionState = async () => {
			throw new Error("database busy");
		};

		const outcome = await coordinator.readUsageStatus(id);

		expect(outcome.success).toBe(true);
	});
});

describe("CodexSpendCoordinator.readUsageStatus — D3 resume evidence", () => {
	it("D3: does not resume on an ok read that states no period and no delinquency", async () => {
		// `ok` only means the body was parseable. A body carrying plan_type but
		// neither is_delinquent nor active_until says nothing about whether the
		// plan covers Codex, so it is not evidence that lifts the pause the
		// request path set.
		const { coordinator, setAccount, resumeReasonCalls } = makeCoordinator();
		const id = seedId("sub-capture-no-evidence");
		const account = makeCodexAccount({
			id,
			paused: true,
			pause_reason: "subscription_expired",
		});
		setAccount(account);
		subscriptionResult = makeSubscription({
			ok: true,
			status: 200,
			planType: "plus",
			isDelinquent: null,
			activeUntilMs: null,
		});

		await coordinator.readUsageStatus(id);

		expect(resumeReasonCalls).toEqual([]);
		expect(account.paused).toBe(true);
	});
});

describe("CodexSpendCoordinator.readUsageStatus — in-flight isolation", () => {
	it("a concurrent read and scheduled prime do NOT join (separate in-flight maps)", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		const [read, spend] = await Promise.all([
			coordinator.readUsageStatus("a"),
			coordinator.observe("a", "scheduled-prime"),
		]);

		expect(read.success).toBe(true);
		expect(spend.status).toBe("completed");
		// The read used the FREE GET; the spend issued its OWN native ping. Neither
		// suppressed nor joined the other.
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(fetchCalls.length).toBe(1); // exactly one native ping (the spend)
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(1);
	});

	it("concurrent reads for the same account share ONE free GET", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", name: "codex-x" }));

		// Gate the token so the second read joins before the GET fires.
		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});

		const p1 = coordinator.readUsageStatus("a");
		const p2 = coordinator.readUsageStatus("a");
		await flush();
		release();
		const [r1, r2] = await Promise.all([p1, p2]);

		// Both joiners observe the SAME shared result and only ONE GET was issued.
		expect(r1).toBe(r2);
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(mockGetValidAccessToken).toHaveBeenCalledTimes(1);
	});

	it("names a scheduled poll's read on the reading it applies, and no other read", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a" }));
		const pollRead = Symbol("poll read");

		await coordinator.readUsageStatus("a", pollRead);
		await coordinator.readUsageStatus("a");

		expect(applyStatusCalls.map((c) => c.opts.pollRead)).toEqual([
			pollRead,
			null,
		]);
	});

	it("a poll that joins a read in flight names the reading it applies", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a" }));
		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});
		const pollRead = Symbol("poll read");

		const manual = coordinator.readUsageStatus("a");
		const polled = coordinator.readUsageStatus("a", pollRead);
		await flush();
		release();
		await Promise.all([manual, polled]);

		expect(applyStatusCalls.map((c) => c.opts.pollRead)).toEqual([pollRead]);
	});

	it("clears the read in-flight entry after settling so a later read re-issues", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a" }));

		await coordinator.readUsageStatus("a");
		await coordinator.readUsageStatus("a");

		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(2);
	});
});

// ---------------------------------------------------------------------------
// Scheduled priming still SPENDS via the native ping (unchanged by 1b)
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.observe — scheduled prime still spends", () => {
	it("scheduled-prime issues the native ping and never uses the free GET", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "a", auto_refresh_enabled: true }));

		const result = await coordinator.observe("a", "scheduled-prime");

		expect(result.status).toBe("completed");
		// The native ping fired (real sendCodexNativePing → one global fetch) and
		// the header applicator ran — priming is unchanged.
		expect(fetchCalls.length).toBe(1);
		expect(mockApplyCodexObservation).toHaveBeenCalledTimes(1);
		// The free GET was NOT substituted for priming.
		expect(mockFetchCodexUsageStatus).not.toHaveBeenCalled();
		expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// refreshManual — END-TO-END through the REAL applyCodexObservation + usageCache.
// These prove the manual "Refresh usage" path preserves prior codexCredits (the
// bug the old server callback introduced by overwriting the cache with
// window-only data), and that fresh credits/window-rolls are still applied.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.readUsageStatus — window-less read still recovers", () => {
	it("clears the cooldown on an allowed read whose windows carry no used_percent", async () => {
		// The free read is the ONLY channel that can observe recovery for an idle
		// account. A 200 that says `allowed: true` proves the account is no longer
		// limited even when its windows carry no percentage and therefore parse to
		// no usage at all — bailing out before the applicator would leave the
		// account locked until its cooldown expired on its own.
		const { coordinator, setAccount, runSql } = makeRealCoordinator();
		const id = seedId("read-no-windows");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-cf",
				rate_limited_until: Date.now() + 60_000,
				rate_limited_reason: "model_fallback_429",
			}),
		);

		fetchImpl = async () =>
			new Response(
				JSON.stringify({
					plan_type: "pro",
					rate_limit: {
						allowed: true,
						limit_reached: false,
						primary_window: {
							limit_window_seconds: 7 * 24 * 60 * 60,
							reset_at: Math.floor((Date.now() + 6 * 24 * 3600_000) / 1000),
						},
						secondary_window: {
							limit_window_seconds: 5 * 60 * 60,
							reset_at: Math.floor((Date.now() + 4 * 3600_000) / 1000),
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);

		const outcome = await coordinator.readUsageStatus(id);

		// The read itself produced nothing applicable, and says so with the same
		// failure outcome the poller backs off on.
		expect(outcome).toEqual({
			success: false,
			message: "Codex returned no usage windows for 'codex-cf' (status 200).",
		});
		// …but the cooldown clear ran.
		expect(
			runSql.filter((c) => c.sql.includes("rate_limited_until = NULL")),
		).toHaveLength(1);
		// Nothing was invented: no cache entry, no persisted reset.
		expect(usageCache.get(id)).toBeNull();
		expect(
			runSql.filter((c) => c.sql.includes("rate_limit_reset")),
		).toHaveLength(0);
	});
});

describe("CodexSpendCoordinator.refreshManual — free-GET application (end-to-end)", () => {
	it("PRESERVES prior codexCredits when the free GET carries NO credits object", async () => {
		const { coordinator, setAccount } = makeRealCoordinator();
		const id = seedId("cf-carry");
		setAccount(makeCodexAccount({ id, name: "codex-cf" }));

		// Seed the cache with learned credits and null resets (so no window roll).
		const seeded: CodexCreditsInfo = {
			hasCredits: true,
			balance: 12.5,
			unlimited: false,
			planType: "pro",
			weeklyUsedPct: 42,
		};
		usageCache.set(id, {
			five_hour: { utilization: 10, resets_at: null },
			seven_day: { utilization: 50, resets_at: null },
			codexCredits: seeded,
		});

		// Free GET returns fresh usage windows but NO `credits` object.
		fetchImpl = async () => whamUsageResponse(20, 40);

		const outcome = await coordinator.refreshManual(id);

		expect(outcome).toEqual({
			success: true,
			message: "Usage refreshed for 'codex-cf' (5h: 20%, 7d: 40%).",
		});
		const cached = usageCache.get(id) as UsageData | null;
		// Credit availability survives; the weekly reading is refreshed.
		expect(cached?.codexCredits).toEqual({ ...seeded, weeklyUsedPct: 40 });
		// …while the window utilizations were genuinely refreshed (not the seed).
		expect(cached?.five_hour?.utilization).toBe(20);
		expect(cached?.seven_day.utilization).toBe(40);
	});

	it("REPLACES codexCredits when the free GET DOES carry a credits object", async () => {
		const { coordinator, setAccount } = makeRealCoordinator();
		const id = seedId("cf-fresh");
		setAccount(makeCodexAccount({ id, name: "codex-cf" }));

		usageCache.set(id, {
			five_hour: { utilization: 10, resets_at: null },
			seven_day: { utilization: 50, resets_at: null },
			codexCredits: {
				hasCredits: false,
				balance: null,
				unlimited: false,
				planType: "prolite",
				weeklyUsedPct: null,
			},
		});

		fetchImpl = async () =>
			whamUsageResponse(20, 88, {
				credits: { has_credits: true, balance: 7.25, unlimited: false },
				planType: "pro",
			});

		const outcome = await coordinator.refreshManual(id);

		expect(outcome.success).toBe(true);
		const cached = usageCache.get(id) as UsageData | null;
		expect(cached?.codexCredits).toEqual({
			hasCredits: true,
			balance: 7.25,
			unlimited: false,
			planType: "pro",
			weeklyUsedPct: 88,
		});
	});

	it("resets the session on a genuine 5h window roll during a free refresh", async () => {
		const { coordinator, setAccount, resetSessionCalls } =
			makeRealCoordinator();
		const id = seedId("cf-roll");
		setAccount(makeCodexAccount({ id, name: "codex-cf" }));

		// Seed a prior 5h reset that has already ARRIVED so the incoming later
		// reset is a genuine roll (not sub-second forward drift).
		const passedResetMs = Date.now() - 60_000;
		usageCache.set(id, {
			five_hour: {
				utilization: 98,
				resets_at: new Date(passedResetMs).toISOString(),
			},
			seven_day: { utilization: 50, resets_at: null },
		});

		fetchImpl = async () => whamUsageResponse(3, 40);

		const outcome = await coordinator.refreshManual(id);

		expect(outcome.success).toBe(true);
		expect(resetSessionCalls).toHaveLength(1);
		expect(resetSessionCalls[0]?.accountId).toBe(id);
	});

	it("CRITICAL GUARD: a 200 for an EXHAUSTED account updates windows but does NOT clear rate_limited_until", async () => {
		const { coordinator, setAccount, runSql } = makeRealCoordinator();
		const id = seedId("exhausted-200");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-x",
				rate_limited_until: Date.now() + 3600_000,
				rate_limited_at: Date.now(),
			}),
		);

		fetchImpl = async () =>
			whamUsageResponse(100, 90, { allowed: false, limitReached: true });

		const outcome = await coordinator.refreshManual(id);

		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("rate limited");
		// Windows WERE observed/cached…
		const cached = usageCache.get(id) as UsageData | null;
		expect(cached?.five_hour?.utilization).toBe(100);
		// …but the lock was NOT cleared: no rate_limited_until = NULL write ran.
		expect(
			runSql.some((c) => c.sql.includes("rate_limited_until = NULL")),
		).toBe(false);
	});

	// REGRESSION: the supersession guard compares the usage-cache entry's write
	// time before and after the GET. Reconstructing that instant as
	// `Date.now() - peekAge()` costs TWO clock reads, so it yields
	// `timestamp - δ` for whatever δ elapsed between them — and when δ differs
	// between the two evaluations (δ ≥ 1 before, 0 after, i.e. only the first
	// pair straddles a millisecond boundary) the guard sees a phantom advance and
	// reports "superseded by a newer observation" although nothing wrote.
	//
	// The fake models exactly that asymmetry with no call counting: the clock
	// advances 1ms per read while the pre-call phase runs, and is frozen from the
	// moment the GET is issued (the toggle lives in fetchImpl, which the read path
	// invokes strictly between the two evaluations). So the "before" read spans a
	// boundary and the "after" read does not — the phantom-advance case, made
	// deterministic. A UNIFORMLY ticking clock cannot express it: both evaluations
	// would skew by the same 1ms and compare equal.
	it("applies the read when the clock advances between the guard's two evaluations", async () => {
		const { coordinator, setAccount } = makeRealCoordinator();
		const id = seedId("cf-clock-skew");
		setAccount(makeCodexAccount({ id, name: "codex-skew" }));

		usageCache.set(id, {
			five_hour: { utilization: 10, resets_at: null },
			seven_day: { utilization: 50, resets_at: null },
		});

		let clock = Date.now();
		let ticking = true;
		fetchImpl = async () => {
			ticking = false; // freeze from the moment the GET is issued
			return whamUsageResponse(20, 40);
		};
		const nowSpy = spyOn(Date, "now").mockImplementation(() =>
			ticking ? ++clock : clock,
		);
		try {
			const outcome = await coordinator.refreshManual(id);

			expect(outcome).toEqual({
				success: true,
				message: "Usage refreshed for 'codex-skew' (5h: 20%, 7d: 40%).",
			});
		} finally {
			nowSpy.mockRestore();
		}

		// The observation was really applied, not skipped as "superseded".
		const cached = usageCache.get(id) as UsageData | null;
		expect(cached?.five_hour?.utilization).toBe(20);
		expect(cached?.seven_day.utilization).toBe(40);
	});

	it("clears rate_limited_until on a genuinely-recovered (allowed) 200", async () => {
		const { coordinator, setAccount, runSql } = makeRealCoordinator();
		const id = seedId("recovered-200");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-x",
				rate_limited_until: Date.now() + 3600_000,
				rate_limited_at: null,
			}),
		);

		fetchImpl = async () =>
			whamUsageResponse(20, 40, { allowed: true, limitReached: false });

		const outcome = await coordinator.refreshManual(id);

		expect(outcome.success).toBe(true);
		expect(
			runSql.some((c) => c.sql.includes("rate_limited_until = NULL")),
		).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// applyCodexUsageStatus — exhausted-200 recovery guard (both signals null).
// A 200 that reports NEITHER `allowed` NOR `limit_reached` cannot confirm
// recovery, so the account's rate_limited_until lock must be left intact.
// Tested directly against the applicator (not through the coordinator) so the
// null-signal case is exercised without a JSON-parse round trip.
// ---------------------------------------------------------------------------

describe("applyCodexUsageStatus — exhausted-200 recovery guard", () => {
	function makeRecoveryCtx() {
		const runSql: Array<{ sql: string; params: unknown[] }> = [];
		const ctx = {
			dbOps: {
				updateAccountUsage: () => {},
				resetConsecutiveRateLimits: async () => {},
				getAdapter: () => ({
					run: async (sql: string, params: unknown[]) => {
						runSql.push({ sql, params });
					},
					// The Codex usage-snapshot persist is credential-CAS'd and reads
					// the changed-row count. This double has no rows: report a match.
					runTransaction: async (body: () => number) => body(),
					getSQLiteDb: () => ({
						run: (sql: string, params: unknown[]) => {
							runSql.push({ sql, params });
							return { changes: 1 };
						},
					}),
				}),
			},
			asyncWriter: {
				enqueue: (job: () => void | Promise<void>) => {
					void job();
				},
			},
		} as unknown as ProxyContext;
		return { ctx, runSql };
	}

	it("both signals null does NOT clear rate_limited_until (fail-safe)", () => {
		const { ctx, runSql } = makeRecoveryCtx();
		const id = seedId("null-signals-200");
		const account = makeCodexAccount({
			id,
			name: "codex-null",
			rate_limited_until: Date.now() + 3600_000,
			rate_limited_at: Date.now(),
		});
		const status: CodexUsageStatus = {
			usage: {
				five_hour: { utilization: 50, resets_at: null },
				seven_day: { utilization: 50, resets_at: null },
			},
			weeklyUsedPct: 50,
			allowed: null,
			limitReached: null,
			rateLimitReachedType: null,
			resetCreditsAvailableCount: null,
			ok: true,
			status: 200,
		};

		const result = applyCodexUsageStatus(account, status, ctx, {
			requestAccounting: "none",
		});

		// A missing signal is "cannot confirm", not "recovered": no cooldown clear.
		expect(result.isRateLimited).toBe(false);
		expect(
			runSql.some((c) => c.sql.includes("rate_limited_until = NULL")),
		).toBe(false);
	});

	it("a positive allowed=true signal DOES clear rate_limited_until", () => {
		const { ctx, runSql } = makeRecoveryCtx();
		const id = seedId("allowed-signal-200");
		const account = makeCodexAccount({
			id,
			name: "codex-ok",
			rate_limited_until: Date.now() + 3600_000,
			rate_limited_at: null,
		});
		const status: CodexUsageStatus = {
			usage: {
				five_hour: { utilization: 20, resets_at: null },
				seven_day: { utilization: 20, resets_at: null },
			},
			weeklyUsedPct: 20,
			allowed: true,
			limitReached: false,
			rateLimitReachedType: null,
			resetCreditsAvailableCount: null,
			ok: true,
			status: 200,
		};

		applyCodexUsageStatus(account, status, ctx, { requestAccounting: "none" });

		expect(
			runSql.some((c) => c.sql.includes("rate_limited_until = NULL")),
		).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Cross-transport application ordering (SF1). A free-GET read and a native-ping
// spend for the SAME account can complete out of order; an observation that
// BEGAN before another observation was APPLIED must not overwrite the newer
// state. Completion order is controlled deterministically with a deferred GET.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator — cross-transport application ordering (SF1)", () => {
	it("a stale read completing AFTER a newer spend applied does NOT apply (no overwrite)", async () => {
		const accounts = new Map<string, Account>();
		const id = "ordering-stale-read";
		accounts.set(
			id,
			makeCodexAccount({ id, name: "codex-order", auto_refresh_enabled: true }),
		);
		const ctx = {
			dbOps: {
				getAccount: async (i: string) => {
					const a = accounts.get(i);
					return a ? { ...a } : null;
				},
				saveInternalDispatchSpend: async () => {},
			},
			asyncWriter: {
				enqueue: (job: () => void | Promise<void>) => {
					void job();
				},
			},
		} as unknown as ProxyContext;

		// Deferred GET: the read blocks here until we release it, so we can force
		// the spend to apply FIRST and the read to return SECOND.
		let releaseRead!: (s: CodexUsageStatus) => void;
		const readGate = new Promise<CodexUsageStatus>((res) => {
			releaseRead = res;
		});

		const obsApplyCount = { n: 0 };
		const statusApplyCount = { n: 0 };

		const coordinator = new CodexSpendCoordinator(ctx, {
			getValidAccessToken: async () => "token",
			readChatgptAccountId: () => "acct-123",
			fetchCodexUsageStatus: async () => readGate,
			applyCodexObservation: (_a, response) => {
				obsApplyCount.n += 1;
				return makeObservation({ responseStatus: response.status });
			},
			applyCodexUsageStatus: (_a, status) => {
				statusApplyCount.n += 1;
				return makeObservation({ responseStatus: status.status ?? 200 });
			},
			fetchCodexRateLimitResetCredits: mockFetchCodexRateLimitResetCredits,
		});

		// 1. Start the READ first so it reserves the LOWER (older) sequence, then
		//    parks on the deferred GET.
		const readP = coordinator.readUsageStatus(id);
		await flush();

		// 2. Run the SPEND to completion; it reserves the HIGHER sequence and applies
		//    (its native ping resolves against the mocked global fetch immediately).
		const spend = await coordinator.observe(id, "scheduled-prime");
		expect(spend.status).toBe("completed");
		expect(obsApplyCount.n).toBe(1); // the newer spend applied

		// 3. Release the now-stale read; it completes and tries to apply.
		releaseRead(makeUsageStatus());
		const read = await readP;

		// The read still reports success (the GET succeeded) but its applicator was
		// SKIPPED — the sole cache/reset/cooldown writer never ran, so nothing the
		// newer spend wrote was overwritten.
		expect(read.success).toBe(true);
		expect(read.message).toContain("superseded by a newer observation");
		expect(statusApplyCount.n).toBe(0);
	});

	it("normal order (read issued, then spend) applies BOTH observations", async () => {
		const accounts = new Map<string, Account>();
		const id = "ordering-normal";
		accounts.set(
			id,
			makeCodexAccount({ id, name: "codex-order", auto_refresh_enabled: true }),
		);
		const ctx = {
			dbOps: {
				getAccount: async (i: string) => {
					const a = accounts.get(i);
					return a ? { ...a } : null;
				},
				saveInternalDispatchSpend: async () => {},
			},
			asyncWriter: {
				enqueue: (job: () => void | Promise<void>) => {
					void job();
				},
			},
		} as unknown as ProxyContext;

		const obsApplyCount = { n: 0 };
		const statusApplyCount = { n: 0 };
		const coordinator = new CodexSpendCoordinator(ctx, {
			getValidAccessToken: async () => "token",
			readChatgptAccountId: () => "acct-123",
			fetchCodexUsageStatus: async () => makeUsageStatus(),
			applyCodexObservation: (_a, response) => {
				obsApplyCount.n += 1;
				return makeObservation({ responseStatus: response.status });
			},
			applyCodexUsageStatus: (_a, status) => {
				statusApplyCount.n += 1;
				return makeObservation({ responseStatus: status.status ?? 200 });
			},
			fetchCodexRateLimitResetCredits: mockFetchCodexRateLimitResetCredits,
		});

		// Read fully completes and applies (seq 1) BEFORE the spend is issued (seq 2).
		const read = await coordinator.readUsageStatus(id);
		const spend = await coordinator.observe(id, "scheduled-prime");

		expect(read.success).toBe(true);
		expect(spend.status).toBe("completed");
		expect(statusApplyCount.n).toBe(1);
		expect(obsApplyCount.n).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Unhandled-rejection safety (SF3). An in-flight body whose applicator throws
// must reject to the caller that awaits it, WITHOUT the in-flight-map cleanup
// copy surfacing an unhandledRejection.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator — in-flight cleanup rejection safety", () => {
	it("a read whose applicator throws rejects to the caller with NO unhandled rejection", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const { coordinator, setAccount } = makeCoordinator();
			setAccount(makeCodexAccount({ id: "throw-read", name: "codex-x" }));
			mockApplyCodexUsageStatus.mockImplementationOnce(() => {
				throw new Error("applicator boom");
			});

			await expect(coordinator.readUsageStatus("throw-read")).rejects.toThrow(
				"applicator boom",
			);

			// Give any stray finally-chained rejection a chance to surface.
			await flush();
			await flush();
			expect(rejections).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	it("a spend whose applicator throws rejects to the caller with NO unhandled rejection", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const { coordinator, setAccount } = makeCoordinator();
			setAccount(
				makeCodexAccount({
					id: "throw-spend",
					name: "codex-x",
					auto_refresh_enabled: true,
				}),
			);
			mockApplyCodexObservation.mockImplementationOnce(() => {
				throw new Error("applicator boom");
			});

			await expect(
				coordinator.observe("throw-spend", "manual-refresh"),
			).rejects.toThrow("applicator boom");

			await flush();
			await flush();
			expect(rejections).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});
});

// ---------------------------------------------------------------------------
// 401 recovery on the FREE reads. A stored access token that has not expired can
// still be rejected by the free usage / reset-credit endpoints (observed after a
// ChatGPT plan upgrade). getValidAccessToken only refreshes on EXPIRY, so such a
// token is handed out forever and every read 401s with no recovery path. One
// forced refresh + exactly one retry closes that hole.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator — 401 forced token refresh (free usage read)", () => {
	it("retries the GET exactly once with the refreshed token and applies the result", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "r401", name: "codex-401" }));
		let attempt = 0;
		usageStatusImpl = async () => {
			attempt += 1;
			return attempt === 1
				? makeUsageStatus({ ok: false, status: 401, usage: null })
				: makeUsageStatus();
		};

		const outcome = await coordinator.readUsageStatus("r401");

		expect(outcome).toEqual({
			success: true,
			message: "Usage refreshed for 'codex-401' (5h: 12%, 7d: 34%).",
		});
		// Exactly one forced refresh and exactly one retry (two GETs total).
		expect(mockRefreshAccessTokenSafe).toHaveBeenCalledTimes(1);
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(2);
		expect(fetchStatusCalls[0]?.accessToken).toBe("token");
		expect(fetchStatusCalls[1]?.accessToken).toBe("fresh-token");
		// The retried result was applied.
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
	});

	it("does NOT retry when the refresh returns the same, already-rejected token", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "r401-same", name: "codex-401" }));
		forcedRefreshImpl = async () => "token";
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: 401,
			usage: null,
		});

		const outcome = await coordinator.readUsageStatus("r401-same");

		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain("(status 401)");
		expect(mockRefreshAccessTokenSafe).toHaveBeenCalledTimes(1);
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();
	});

	it("never forces a refresh for a non-401 failure", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "r500", name: "codex-401" }));
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: 500,
			usage: null,
		});

		const outcome = await coordinator.readUsageStatus("r500");

		expect(outcome.success).toBe(false);
		expect(mockRefreshAccessTokenSafe).not.toHaveBeenCalled();
		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
	});

	it("reports the refresh failure reason and does not retry when the refresh throws", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const { coordinator, setAccount } = makeCoordinator();
			setAccount(makeCodexAccount({ id: "r401-throw", name: "codex-401" }));
			forcedRefreshImpl = async () => {
				throw new Error("invalid_grant: refresh token rejected");
			};
			usageStatusResult = makeUsageStatus({
				ok: false,
				status: 401,
				usage: null,
			});

			const outcome = await coordinator.readUsageStatus("r401-throw");

			expect(outcome.success).toBe(false);
			expect(outcome.message).toContain("(status 401)");
			expect(outcome.message).toContain(
				"invalid_grant: refresh token rejected",
			);
			expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
			expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();

			await flush();
			await flush();
			expect(rejections).toHaveLength(0);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});
});

describe("CodexSpendCoordinator — 401 forced token refresh (reset-credit read)", () => {
	it("retries the reset-credit read once with the refreshed token and caches the summary", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "rc401", name: "codex-rc" }));
		resetCreditsFetchImpl = async (token: string) =>
			token === "fresh-token"
				? { summary: { availableCount: 3, credits: [] }, status: 200 }
				: { summary: null, status: 401 };

		const outcome = await coordinator.refreshResetCredits("rc401", true);

		expect(outcome.success).toBe(true);
		expect(mockRefreshAccessTokenSafe).toHaveBeenCalledTimes(1);
		expect(mockFetchCodexRateLimitResetCredits).toHaveBeenCalledTimes(2);
		expect(
			codexRateLimitResetCreditsCache.get("rc401")?.summary.availableCount,
		).toBe(3);
	});

	it("fails with the refresh reason when the forced refresh throws", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "rc401-throw", name: "codex-rc" }));
		resetCreditsFetchImpl = async () => ({ summary: null, status: 401 });
		forcedRefreshImpl = async () => {
			throw new Error("invalid_grant: refresh token rejected");
		};

		const outcome = await coordinator.refreshResetCredits("rc401-throw", true);

		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain("invalid_grant: refresh token rejected");
		expect(mockFetchCodexRateLimitResetCredits).toHaveBeenCalledTimes(1);
		expect(codexRateLimitResetCreditsCache.get("rc401-throw")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// An account already paused for re-authentication has a refresh token the
// provider rejected. Forcing yet another refresh only produces more
// invalid_grant traffic, so the 401 recovery must be suppressed for it.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator — reauth-paused accounts", () => {
	const reauthPaused = { paused: true, pause_reason: "oauth_invalid_grant" };

	it("makes NO reset-credit fetch and NO token refresh, however often it is asked", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "paused-rc", name: "codex-p", ...reauthPaused }),
		);

		const first = await coordinator.refreshResetCredits("paused-rc", true);
		const second = await coordinator.refreshResetCredits("paused-rc", true);
		const third = await coordinator.refreshResetCredits("paused-rc");

		for (const outcome of [first, second, third]) {
			expect(outcome.success).toBe(false);
			expect(outcome.message).toContain("re-authentication");
		}
		expect(mockFetchCodexRateLimitResetCredits).not.toHaveBeenCalled();
		expect(mockRefreshAccessTokenSafe).not.toHaveBeenCalled();
		expect(mockGetValidAccessToken).not.toHaveBeenCalled();
	});

	it("still performs the free usage GET but never forces a refresh on its 401", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "paused-read", name: "codex-p", ...reauthPaused }),
		);
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: 401,
			usage: null,
		});

		const outcome = await coordinator.readUsageStatus("paused-read");

		expect(mockFetchCodexUsageStatus).toHaveBeenCalledTimes(1);
		expect(mockRefreshAccessTokenSafe).not.toHaveBeenCalled();
		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain("re-authentication");
	});
});

// ---------------------------------------------------------------------------
// Cache supersession. claimApplication only orders COORDINATOR-issued
// observations; a real-traffic response applied while a read (or its retry) was
// in flight writes the cache directly. Applying the older read afterwards would
// relabel that fresher state, so the written-at stamp is re-checked at apply
// time.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator — usage-cache supersession guard", () => {
	it("skips the application when the cache was written while the retried GET was pending", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("supersede-retry");
		setAccount(makeCodexAccount({ id, name: "codex-s" }));
		// A pre-existing entry with a known age; the mid-flight write below is
		// strictly newer than it.
		usageCache.setWithAgeForTests(
			id,
			{
				five_hour: { utilization: 5, resets_at: null },
				seven_day: { utilization: 6, resets_at: null },
			},
			5_000,
		);

		let releaseRetry!: (s: CodexUsageStatus) => void;
		const retryGate = new Promise<CodexUsageStatus>((res) => {
			releaseRetry = res;
		});
		let attempt = 0;
		usageStatusImpl = async () => {
			attempt += 1;
			return attempt === 1
				? makeUsageStatus({ ok: false, status: 401, usage: null })
				: retryGate;
		};

		const readP = coordinator.readUsageStatus(id);
		await flush();
		await flush();

		// A fresher observation lands while the retry is still in flight.
		usageCache.set(id, {
			five_hour: { utilization: 91, resets_at: null },
			seven_day: { utilization: 92, resets_at: null },
		});
		releaseRetry(makeUsageStatus());
		const outcome = await readP;

		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("superseded by a newer observation");
		expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();
		// The fresher entry survived untouched.
		expect(
			(usageCache.get(id) as UsageData | null)?.five_hour?.utilization,
		).toBe(91);
	});

	it("applies normally when nothing wrote the cache in the meantime", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("supersede-none");
		setAccount(makeCodexAccount({ id, name: "codex-s" }));
		usageCache.setWithAgeForTests(
			id,
			{
				five_hour: { utilization: 5, resets_at: null },
				seven_day: { utilization: 6, resets_at: null },
			},
			5_000,
		);

		const outcome = await coordinator.readUsageStatus(id);

		expect(outcome.success).toBe(true);
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
	});
});

// ---------------------------------------------------------------------------
// Credential-generation supersession. Re-authentication replaces the account's
// credentials and DELETES the usage cache entry + the persisted columns. That
// delete makes the written-at check above read -Infinity, which never registers
// as "advanced" — so a read issued under the OLD credentials would sail through
// the newer-observation guard and repopulate exactly the state the reauth
// cleared.
//
// The generation marker is the ACCESS token, matched against EVERY generation
// the read legitimately spanned (pre-call, post-getValidAccessToken, post-401
// rotation). A rotation's durable write is enqueued fire-and-forget, so the
// stored row routinely lags the live account object by design — a lagging row
// is NOT a credential change, and must not void a good read.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.readUsageStatus — credential supersession", () => {
	it("APPLIES the read when getValidAccessToken rotated the token and the durable write has not landed", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("cred-rotate-lag");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-cred",
				access_token: "at-pre",
				refresh_token: "rt-pre",
			}),
		);

		// The expired-token refresh inside getValidAccessToken updates the LIVE
		// account object immediately and enqueues the DB write fire-and-forget, so
		// the stored row still carries the PREVIOUS access token at apply time.
		tokenImpl = async (account: Account) => {
			account.access_token = "at-rotated";
			account.refresh_token = "rt-rotated";
			return "at-rotated";
		};

		const outcome = await coordinator.readUsageStatus(id);

		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("Usage refreshed for 'codex-cred'");
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
	});

	it("APPLIES the read for a refresh-token-only account whose rotation has not been persisted", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("cred-null-token-lag");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-cred",
				// Refresh-token-only account: the row carries NO access token at all,
				// which the entry check explicitly accepts.
				access_token: null,
				refresh_token: "rt-pre",
			}),
		);

		// The rotation mints the first access token on the LIVE account only; the
		// stored row still reads NULL when the guard re-reads it.
		tokenImpl = async (account: Account) => {
			account.access_token = "at-rotated";
			return "at-rotated";
		};

		const outcome = await coordinator.readUsageStatus(id);

		// NULL is itself a legitimate pre-rotation generation for such an account,
		// so a lagging row must not void the read.
		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("Usage refreshed for 'codex-cred'");
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
	});

	it("APPLIES the retry result when the read's OWN 401 rotation has not been persisted yet", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("cred-401-lag");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-cred",
				access_token: "at-pre",
				refresh_token: "rt-pre",
			}),
		);
		tokenImpl = async () => "at-pre";
		// The forced post-401 refresh mutates ONLY the live account; the row stays
		// on the pre-retry access token until the async write flushes.
		forcedRefreshImpl = async (account: Account) => {
			account.access_token = "at-401-rotated";
			account.refresh_token = "rt-401-rotated";
			return "at-401-rotated";
		};
		let attempt = 0;
		usageStatusImpl = async () => {
			attempt += 1;
			return attempt === 1
				? makeUsageStatus({ ok: false, status: 401, usage: null })
				: makeUsageStatus();
		};

		const outcome = await coordinator.readUsageStatus(id);

		expect(mockRefreshAccessTokenSafe).toHaveBeenCalledTimes(1);
		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("Usage refreshed for 'codex-cred'");
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
	});

	it("APPLIES the retry result when the read's OWN 401 rotation HAS reached the row", async () => {
		const { coordinator, setAccount, mutateAccount } = makeCoordinator();
		const id = seedId("cred-401-flushed");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-cred",
				access_token: "at-pre",
				refresh_token: "rt-pre",
			}),
		);
		tokenImpl = async () => "at-pre";
		// Same rotation, but this time the durable write lands before the guard
		// runs: the row now holds the token this read's OWN retry used.
		forcedRefreshImpl = async (account: Account) => {
			account.access_token = "at-401-rotated";
			account.refresh_token = "rt-401-rotated";
			mutateAccount(id, {
				access_token: "at-401-rotated",
				refresh_token: "rt-401-rotated",
			});
			return "at-401-rotated";
		};
		let attempt = 0;
		usageStatusImpl = async () => {
			attempt += 1;
			return attempt === 1
				? makeUsageStatus({ ok: false, status: 401, usage: null })
				: makeUsageStatus();
		};

		const outcome = await coordinator.readUsageStatus(id);

		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("Usage refreshed for 'codex-cred'");
		expect(mockApplyCodexUsageStatus).toHaveBeenCalledTimes(1);
	});

	it("does NOT apply a read when the row holds an access token this read never saw", async () => {
		const { coordinator, setAccount, mutateAccount } = makeCoordinator();
		const id = seedId("cred-reauthed");
		setAccount(
			makeCodexAccount({
				id,
				name: "codex-cred",
				access_token: "at-pre",
				refresh_token: "rt-pre",
			}),
		);
		tokenImpl = async () => "at-pre";

		let releaseRead!: (s: CodexUsageStatus) => void;
		const readGate = new Promise<CodexUsageStatus>((res) => {
			releaseRead = res;
		});
		usageStatusImpl = async () => readGate;

		const readP = coordinator.readUsageStatus(id);
		await flush();

		// Re-authentication lands: credentials this read never used (a reauth
		// writes them synchronously), usage state wiped.
		mutateAccount(id, {
			access_token: "at-reauthed",
			refresh_token: "rt-reauthed",
		});
		usageCache.delete(id);

		releaseRead(makeUsageStatus());
		const outcome = await readP;

		// The GET itself succeeded, so this is not a failure — but its payload
		// belongs to a credential generation that no longer exists.
		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("superseded by a credential change");
		expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();
	});

	it("does NOT apply a read whose account row vanished while the GET was in flight", async () => {
		const { coordinator, setAccount, deleteAccount } = makeCoordinator();
		const id = seedId("cred-deleted");
		setAccount(makeCodexAccount({ id, name: "codex-cred" }));

		let releaseRead!: (s: CodexUsageStatus) => void;
		const readGate = new Promise<CodexUsageStatus>((res) => {
			releaseRead = res;
		});
		usageStatusImpl = async () => readGate;

		const readP = coordinator.readUsageStatus(id);
		await flush();

		deleteAccount(id);

		releaseRead(makeUsageStatus());
		const outcome = await readP;

		expect(outcome.success).toBe(true);
		expect(outcome.message).toContain("superseded by a credential change");
		expect(mockApplyCodexUsageStatus).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// refreshManual combines TWO free reads. The reset-credit half used to be
// discarded, so a failed metadata refresh was reported as a clean success.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator.refreshManual — combined outcome", () => {
	it("reports a failed reset-credit read even when the usage read succeeded", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "combo-a", name: "codex-c" }));
		resetCreditsFetchImpl = async () => ({ summary: null, status: 500 });

		const outcome = await coordinator.refreshManual("combo-a");

		expect(outcome.success).toBe(false);
		expect(outcome.message).toContain("Usage refreshed for 'codex-c'");
		expect(outcome.message).toContain("banked-reset refresh failed");
	});

	it("leads with the usage failure when only the usage read failed", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "combo-b", name: "codex-c" }));
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: 500,
			usage: null,
		});

		const outcome = await coordinator.refreshManual("combo-b");

		expect(outcome.success).toBe(false);
		expect(
			outcome.message.startsWith("Codex usage read failed for 'codex-c'"),
		).toBe(true);
		expect(outcome.message).not.toContain("banked-reset refresh");
	});

	it("appends the reset-credit failure when BOTH reads failed", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "combo-c", name: "codex-c" }));
		usageStatusResult = makeUsageStatus({
			ok: false,
			status: 500,
			usage: null,
		});
		resetCreditsFetchImpl = async () => ({ summary: null, status: 500 });

		const outcome = await coordinator.refreshManual("combo-c");

		expect(outcome.success).toBe(false);
		expect(
			outcome.message.startsWith("Codex usage read failed for 'codex-c'"),
		).toBe(true);
		expect(outcome.message).toContain("banked-reset refresh also failed");
	});
});

// ---------------------------------------------------------------------------
// Usage ceilings: automatic spends and redemptions stop at the account's
// ceiling; operator-initiated ones do not.
// ---------------------------------------------------------------------------

describe("CodexSpendCoordinator — usage ceiling", () => {
	const seedWeekly = (id: string, utilization: number) => {
		usageCache.set(seedId(id), {
			seven_day: {
				utilization,
				resets_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
			},
		} as UsageData);
	};

	it("skips a scheduled prime on an account held at its ceiling", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "ceiling-prime", usage_ceiling_weekly_pct: 50 }),
		);
		seedWeekly("ceiling-prime", 60);

		const result = await coordinator.observe(
			"ceiling-prime",
			"scheduled-prime",
		);

		expect(result.status).toBe("skipped");
		if (result.status === "skipped")
			expect(result.reason).toContain("usage ceiling");
		expect(fetchCalls.length).toBe(0);
	});

	it("skips a scheduled prime whose ceiling is reached during the token refresh", async () => {
		const { coordinator, setAccount, mutateAccount } = makeCoordinator();
		setAccount(makeCodexAccount({ id: "ceiling-prime-late" }));
		seedWeekly("ceiling-prime-late", 60);
		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});

		const pending = coordinator.observe(
			"ceiling-prime-late",
			"scheduled-prime",
		);
		await flush();
		mutateAccount("ceiling-prime-late", { usage_ceiling_weekly_pct: 50 });
		release();

		expect((await pending).status).toBe("skipped");
		expect(fetchCalls.length).toBe(0);
	});

	it("still primes an account under its ceiling", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "ceiling-under", usage_ceiling_weekly_pct: 80 }),
		);
		seedWeekly("ceiling-under", 40);

		const result = await coordinator.observe(
			"ceiling-under",
			"scheduled-prime",
		);

		expect(result.status).toBe("completed");
		expect(fetchCalls.length).toBe(1);
	});

	it("lets a manual-refresh spend through a held account", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		setAccount(
			makeCodexAccount({ id: "ceiling-manual", usage_ceiling_weekly_pct: 50 }),
		);
		seedWeekly("ceiling-manual", 60);

		const result = await coordinator.observe(
			"ceiling-manual",
			"manual-refresh",
		);

		expect(result.status).toBe("completed");
		expect(fetchCalls.length).toBe(1);
	});

	it("refuses unsent an automatic redemption whose ceiling is set during the token refresh", async () => {
		const { coordinator, setAccount, mutateAccount, resolveLedgerCalls } =
			makeCoordinator();
		const id = seedId("ceiling-consume-token");
		setAccount(makeCodexAccount({ id }));
		let release: () => void = () => {};
		tokenImpl = () =>
			new Promise<string>((resolve) => {
				release = () => resolve("token");
			});

		const pending = coordinator.consumeResetCredit(id, {
			idempotencyKey: "auto-key",
			creditId: "credit-1",
			autoApply: { ledgerRowId: "row-1" },
		});
		await flush();
		mutateAccount(id, { usage_ceiling_5h_pct: 70 });
		release();
		const outcome = await pending;

		expect(outcome).toMatchObject({ status: "failed", notSent: true });
		expect(mockConsumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
		// The pending row is the applier's to withdraw or keep.
		expect(resolveLedgerCalls).toEqual([]);
	});

	it("refuses unsent an automatic redemption whose ceiling is set during the metadata read it waits for", async () => {
		const { coordinator, setAccount, mutateAccount } = makeCoordinator();
		const id = seedId("ceiling-consume-metadata");
		setAccount(makeCodexAccount({ id }));
		let releaseRead: () => void = () => {};
		resetCreditsFetchImpl = () =>
			new Promise((resolve) => {
				releaseRead = () =>
					resolve({ summary: { availableCount: 1, credits: [] }, status: 200 });
			});

		const read = coordinator.refreshResetCredits(id, true);
		await flush();
		const pending = coordinator.consumeResetCredit(id, {
			idempotencyKey: "auto-key",
			creditId: "credit-1",
			autoApply: { ledgerRowId: "row-1" },
		});
		await flush();
		mutateAccount(id, { usage_ceiling_weekly_pct: 90 });
		releaseRead();
		await read;

		expect(await pending).toMatchObject({ status: "failed", notSent: true });
		expect(mockConsumeCodexRateLimitResetCredit).not.toHaveBeenCalled();
	});

	it("redeems a manual reset on an account with a ceiling", async () => {
		const { coordinator, setAccount } = makeCoordinator();
		const id = seedId("ceiling-consume-manual");
		setAccount(makeCodexAccount({ id, usage_ceiling_weekly_pct: 50 }));

		const outcome = await coordinator.consumeResetCredit(id, {
			idempotencyKey: "manual-key",
			creditId: "credit-1",
		});

		expect(outcome.status).toBe("completed");
		expect(mockConsumeCodexRateLimitResetCredit).toHaveBeenCalledTimes(1);
	});
});
