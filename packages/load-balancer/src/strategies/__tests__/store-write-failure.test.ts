// select() is synchronous, so its store writes run detached. A locked or full
// database must cost that write, not the process: Bun exits on an unhandled
// rejection.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { LeastUsedStrategy, SessionStrategy } from "@clankermux/load-balancer";
import { makeAccount as canonicalAccount } from "@clankermux/test-support";
import type { Account, RequestMeta, StrategyStore } from "@clankermux/types";

const now = Date.now();

function makeAccount(overrides: Partial<Account> = {}): Account {
	return canonicalAccount({
		id: "a1",
		name: "a1",
		refresh_token: "test",
		access_token: "test",
		expires_at: now + 3_600_000,
		created_at: now,
		...overrides,
	});
}

function pausedForOverage(): Account {
	return makeAccount({
		paused: true,
		pause_reason: "overage",
		auto_fallback_enabled: true,
		rate_limit_reset: now - 2_000,
	});
}

class FailingStore implements StrategyStore {
	writes: string[] = [];

	async resetAccountSession(accountId: string): Promise<void> {
		this.writes.push(`reset:${accountId}`);
		throw new Error("SQLITE_FULL: database or disk is full");
	}

	async resumeAccount(accountId: string): Promise<void> {
		this.writes.push(`resume:${accountId}`);
		throw new Error("SQLITE_BUSY: database is locked");
	}
}

const meta: RequestMeta = {
	id: "req",
	headers: new Headers(),
	path: "/v1/messages",
	method: "POST",
	timestamp: now,
};

describe("a failed store write during select()", () => {
	let unhandled: unknown[];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);

	beforeEach(() => {
		unhandled = [];
		process.on("unhandledRejection", onUnhandled);
	});

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	async function settle(): Promise<void> {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	it("SessionStrategy still selects when starting a session fails to persist", async () => {
		const store = new FailingStore();
		const strategy = new SessionStrategy();
		strategy.initialize(store);
		const account = makeAccount({ session_start: null });

		expect(strategy.select([account], meta).map((a) => a.id)).toEqual(["a1"]);
		await settle();

		expect(store.writes).toContain("reset:a1");
		expect(unhandled).toEqual([]);
	});

	it("SessionStrategy still unpauses when the resume fails to persist", async () => {
		const store = new FailingStore();
		const strategy = new SessionStrategy();
		strategy.initialize(store);
		const account = pausedForOverage();

		strategy.select([account], meta);
		await settle();

		expect(store.writes).toContain("resume:a1");
		expect(account.paused).toBe(false);
		expect(unhandled).toEqual([]);
	});

	it("LeastUsedStrategy still unpauses when the resume fails to persist", async () => {
		const store = new FailingStore();
		const strategy = new LeastUsedStrategy();
		strategy.initialize(store);
		const account = pausedForOverage();

		strategy.select([account], meta);
		await settle();

		expect(store.writes).toContain("resume:a1");
		expect(account.paused).toBe(false);
		expect(unhandled).toEqual([]);
	});
});
