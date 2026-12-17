// checkAndRefresh runs detached (`void` at start and on every interval), so
// its catch must not throw: Bun exits on an unhandled rejection.
import { describe, expect, it, spyOn } from "bun:test";

describe("AutoRefreshScheduler.checkAndRefresh error handling", () => {
	for (const [what, value] of [
		[
			"a circular object",
			(() => {
				const o: Record<string, unknown> = {};
				o.self = o;
				return o;
			})(),
		],
		["a bigint", 10n],
	] as const) {
		it(`resolves when a check rejects with ${what}`, async () => {
			const db = { query: async () => [], run: async () => {} };
			const { AutoRefreshScheduler } = await import(
				"../auto-refresh-scheduler"
			);
			const step = spyOn(
				AutoRefreshScheduler.prototype as unknown as {
					cleanupTracking(): Promise<void>;
				},
				"cleanupTracking",
			).mockRejectedValue(value);
			const scheduler = new AutoRefreshScheduler(
				db as never,
				{
					runtime: { port: 8080, clientId: "test-client" },
					refreshInFlight: new Map(),
				} as never,
			) as unknown as { checkAndRefresh(): Promise<void> };

			try {
				await expect(scheduler.checkAndRefresh()).resolves.toBeUndefined();
				// The mutex is released, so the next check runs instead of skipping.
				await expect(scheduler.checkAndRefresh()).resolves.toBeUndefined();
				expect(step).toHaveBeenCalledTimes(2);
			} finally {
				step.mockRestore();
			}
		});
	}
});
