// fetchAndCache's own catch can throw (it serializes a non-Error rejection
// value), so the first poll can reject. It must count as a failed poll and
// still arm the loop, as a scheduled tick does; polling is the only channel
// that observes an account recover.
import { describe, expect, it } from "bun:test";
import { usageCache } from "../usage-fetcher";

type FetchOutcome = {
	success: boolean;
	retryAfterMs: number | null;
	superseded?: boolean;
	deferred?: boolean;
};
type Shadowed = {
	fetchAndCache?: (...args: unknown[]) => Promise<FetchOutcome>;
};

async function until(predicate: () => boolean, ms = 2000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await Bun.sleep(5);
	}
}

describe("UsageCache first poll", () => {
	it("arms the loop when the first poll throws", async () => {
		const id = `first-poll-throw-${Math.floor(performance.now())}`;
		const shadow = usageCache as unknown as Shadowed;
		let calls = 0;
		shadow.fetchAndCache = async () => {
			calls++;
			if (calls === 1) {
				const circular: Record<string, unknown> = {};
				circular.self = circular;
				throw circular;
			}
			return { success: true, retryAfterMs: null };
		};
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			usageCache.startPolling(id, async () => "token", "anthropic", 10, null);
			await until(() => calls >= 2);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			usageCache.stopPolling(id);
			delete shadow.fetchAndCache;
		}
	});

	it("does not arm a replaced generation when its first poll throws", async () => {
		const id = `first-poll-replaced-${Math.floor(performance.now())}`;
		const shadow = usageCache as unknown as Shadowed;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const providerA = async () => "token-a";
		const providerB = async () => "token-b";
		const callsByProvider = new Map<unknown, number>();
		shadow.fetchAndCache = async (...args: unknown[]) => {
			const provider = args[1];
			callsByProvider.set(provider, (callsByProvider.get(provider) ?? 0) + 1);
			if (provider === providerA) {
				await gate;
				throw new Error("old generation");
			}
			return { success: true, retryAfterMs: null };
		};
		try {
			usageCache.startPolling(id, providerA, "anthropic", 10, null);
			await until(() => (callsByProvider.get(providerA) ?? 0) === 1);
			usageCache.stopPolling(id);
			usageCache.startPolling(id, providerB, "anthropic", 10, null);
			release();
			await until(() => (callsByProvider.get(providerB) ?? 0) >= 2);
			await Bun.sleep(50);

			expect(callsByProvider.get(providerA)).toBe(1);
		} finally {
			usageCache.stopPolling(id);
			delete shadow.fetchAndCache;
		}
	});
});
