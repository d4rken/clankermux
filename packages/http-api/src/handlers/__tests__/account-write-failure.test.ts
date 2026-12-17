// A dashboard edit whose write fails must answer with an error, not report a
// change that never happened, and must not leave an unhandled rejection
// behind: Bun exits on one.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { DatabaseOperations } from "@clankermux/database";
import {
	createAccountAutoPauseOnOverageHandler,
	createAccountPriorityUpdateHandler,
	createAccountRenameHandler,
} from "../accounts";

const failure = () =>
	Promise.reject(new Error("SQLITE_BUSY: database is locked"));

const db = {
	getAdapter: () => ({
		get: async (sql: string) =>
			sql.includes("AND id != ?")
				? null
				: { id: "a1", name: "old", provider: "anthropic" },
	}),
	updateAccountPriority: failure,
	renameAccount: failure,
	setAutoPauseOnOverageEnabled: failure,
} as unknown as DatabaseOperations;

const post = (body: unknown) =>
	new Request("http://localhost/api/accounts/a1", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});

const cases = [
	["priority", createAccountPriorityUpdateHandler(db), { priority: 5 }],
	["rename", createAccountRenameHandler(db), { name: "new" }],
	[
		"auto-pause on overage",
		createAccountAutoPauseOnOverageHandler(db),
		{ enabled: 1 },
	],
] as const;

describe("a failed account write", () => {
	let unhandled: unknown[];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);

	beforeEach(() => {
		unhandled = [];
		process.on("unhandledRejection", onUnhandled);
	});

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	for (const [what, handler, body] of cases) {
		it(`answers ${what} with an error and leaves no unhandled rejection`, async () => {
			const response = await handler(post(body), "a1");
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(response.status).toBe(500);
			expect(unhandled).toEqual([]);
		});
	}
});
