import { describe, expect, it, spyOn } from "bun:test";
import {
	type Account,
	type ChatField,
	type RequestMeta,
	type RoutingRule,
	sdkBridgeRefusedField,
} from "@clankermux/types";
import {
	buildResolvedRoute,
	enforceOutgoingModel,
	getAttemptTarget,
	installResolvedRoute,
	noteSerializedRequestBody,
} from "../resolved-route";

const account = (id: string, provider: string) =>
	({ id, provider, name: id }) as Account;
const a = account("a", "anthropic"),
	c = account("c", "codex"),
	o = account("o", "openrouter");
const rule: RoutingRule = {
	id: "r",
	name: "Experiment",
	position: 0,
	enabled: true,
	match_api_key_id: null,
	match_model_kind: "any",
	match_model_value: null,
	pool_kind: "provider",
	pool_provider: "codex",
	pool_account_ids: null,
	target_kind: "literal",
	target_model: "gpt-6-astra",
};
const known = {
	completeness: "known-complete" as const,
	discovered_ids: ["gpt-6-astra", "claude-fable-5-1"],
	manual_ids: [],
};
const build = (patch: Partial<Parameters<typeof buildResolvedRoute>[0]> = {}) =>
	buildResolvedRoute({
		accounts: [a, c, o],
		rules: [rule],
		requestedModel: "claude-fable-5-1",
		apiKeyId: "key",
		pin: { accountId: null, providers: ["codex", "openrouter"] },
		permissions: new Map([
			["a", known],
			["c", known],
			["o", known],
		]),
		...patch,
	});
describe("resolved route authority", () => {
	it("provider exclusions constrain explicit routing rules and account headers", () => {
		const pin = {
			accountId: null,
			providers: null,
			excludedProviders: ["codex"],
		};
		expect(() => build({ pin })).toThrow();
		expect(() => build({ pin, headerAccountId: c.id })).toThrow();
		expect(() => build({ pin: { ...pin, accountId: c.id } })).toThrow(
			"Invalid API key destinations",
		);
	});

	it("intersects every destination restriction before admission", () => {
		const route = build();
		expect(route.accountIds()).toEqual(["c"]);
		expect(() => build({ headerAccountId: "a" })).toThrow();
		expect(() => build({ headerAccountId: "o" })).toThrow();
		expect(() => build({ pin: { accountId: "o", providers: null } })).toThrow();
		expect(() =>
			build({
				rules: [],
				pin: { accountId: "a", providers: null },
				officialAnthropicExclusion: "the SDK bridge is unavailable",
			}),
		).toThrow();
	});
	it("requires runtime request authorization and keeps targets fixed across edits", () => {
		const meta = {} as RequestMeta;
		expect(() => getAttemptTarget(meta, c)).toThrow();
		const input = { ...rule };
		const route = build({ rules: [input] });
		installResolvedRoute(meta, route);
		input.target_model = "changed";
		expect(getAttemptTarget(meta, c).upstreamModel).toBe("gpt-6-astra");
		expect(() => getAttemptTarget(meta, o)).toThrow();
		expect(() =>
			getAttemptTarget(meta, { ...c, provider: "anthropic" }),
		).toThrow();
		expect(() => installResolvedRoute(meta, build())).toThrow();
	});
	it("does not fall through a winning empty rule to a later matching rule", () => {
		expect(() =>
			build({
				rules: [
					rule,
					{ ...rule, id: "late", position: 1, pool_provider: "openrouter" },
				],
				permissions: new Map([["c", { ...known, discovered_ids: [] }]]),
			}),
		).toThrow();
	});
	it("asserts the final serialized model and rejects model-switch escape fields", async () => {
		const request = (body: unknown) =>
			new Request("https://example.test/v1/messages", {
				method: "POST",
				body: JSON.stringify(body),
			});
		expect(
			await enforceOutgoingModel(
				request({ model: "gpt-6-astra", custom: true }),
				"gpt-6-astra",
			),
		).toBe("gpt-6-astra");
		await expect(
			enforceOutgoingModel(request({ model: "other" }), "gpt-6-astra"),
		).rejects.toThrow();
		for (const fields of [
			{ models: ["other"] },
			{ fallbacks: ["other"] },
			{ route: "fallback" },
		])
			await expect(
				enforceOutgoingModel(
					request({ model: "gpt-6-astra", ...fields }),
					"gpt-6-astra",
				),
			).rejects.toThrow();
	});
});

describe("enforceOutgoingModel on a body noted as the request's serialization", () => {
	const request = (body: unknown) =>
		new Request("https://example.test/v1/messages", {
			method: "POST",
			body: JSON.stringify(body),
		});

	it("checks the noted body without cloning or parsing the bytes", async () => {
		const body = { model: "gpt-6-astra", messages: [] };
		const sent = request(body);
		noteSerializedRequestBody(sent, body);
		const clone = spyOn(Request.prototype, "clone");
		const parse = spyOn(JSON, "parse");
		try {
			expect(await enforceOutgoingModel(sent, "gpt-6-astra")).toBe(
				"gpt-6-astra",
			);
			expect(clone).not.toHaveBeenCalled();
			expect(parse).not.toHaveBeenCalled();
		} finally {
			clone.mockRestore();
			parse.mockRestore();
		}
		expect(sent.bodyUsed).toBe(false);
	});

	it("rejects a noted body whose model or switch fields fail the check", async () => {
		for (const body of [
			{ model: "other" },
			{ model: "gpt-6-astra", fallbacks: ["other"] },
			{ model: "gpt-6-astra", extra_body: { model: "other" } },
		]) {
			const sent = request(body);
			noteSerializedRequestBody(sent, body);
			await expect(enforceOutgoingModel(sent, "gpt-6-astra")).rejects.toThrow();
		}
	});

	it("keeps the facts the bytes were serialized from, not later edits", async () => {
		const body: Record<string, unknown> = { model: "gpt-6-astra" };
		const sent = request(body);
		noteSerializedRequestBody(sent, body);
		body.model = "other";
		body.route = "fallback";
		expect(await enforceOutgoingModel(sent, "gpt-6-astra")).toBe("gpt-6-astra");
	});

	it("refuses a noted request whose body was read or locked since", async () => {
		const body = { model: "gpt-6-astra" };
		const read = request(body);
		noteSerializedRequestBody(read, body);
		await read.text();
		await expect(enforceOutgoingModel(read, "gpt-6-astra")).rejects.toThrow(
			"Cannot verify serialized upstream request model",
		);
		const locked = request(body);
		noteSerializedRequestBody(locked, body);
		const reader = locked.body?.getReader();
		try {
			await expect(enforceOutgoingModel(locked, "gpt-6-astra")).rejects.toThrow(
				"Cannot verify serialized upstream request model",
			);
		} finally {
			reader?.releaseLock();
		}
	});

	it("checks the bytes of a clone or a rebuilt request, which carry no note", async () => {
		// The note deliberately disagrees with the bytes, so only a byte check
		// rejects.
		const sent = request({ model: "other" });
		noteSerializedRequestBody(sent, { model: "gpt-6-astra" });
		await expect(
			enforceOutgoingModel(sent.clone(), "gpt-6-astra"),
		).rejects.toThrow();
		const rebuilt = new Request(sent.url, {
			method: sent.method,
			headers: sent.headers,
			body: await sent.clone().text(),
		});
		await expect(
			enforceOutgoingModel(rebuilt, "gpt-6-astra"),
		).rejects.toThrow();
	});
});

it("resolves identity for every provider in the pool", () => {
	// Codex, Qwen and Devin each once had a default map or an alias expansion
	// between the client's string and the wire. Now the client's string is the
	// target everywhere, and only an account permitting THAT string qualifies.
	const model = "claude-sonnet-4-5";
	const accounts = [
		account("cx", "codex"),
		account("qw", "qwen"),
		account("dv", "devin"),
		account("an", "anthropic"),
	];
	const route = buildResolvedRoute({
		accounts,
		rules: [],
		requestedModel: model,
		apiKeyId: null,
		pin: null,
		permissions: new Map(
			accounts.map((a) => [a.id, { ...known, discovered_ids: [model] }]),
		),
	});
	for (const a of accounts)
		expect(route.target(a)).toMatchObject({
			upstreamModel: model,
			targetSource: "identity",
		});
});
it("keeps a Devin account out of the pool unless it permits the exact model", () => {
	const devin = account("d", "devin");
	const input = {
		accounts: [devin],
		rules: [],
		requestedModel: "swe-2",
		apiKeyId: null,
		pin: null,
		permissions: new Map([["d", { ...known, discovered_ids: ["swe-2"] }]]),
	};
	expect(buildResolvedRoute(input).target(devin)?.upstreamModel).toBe("swe-2");
	// A variant the account advertises is not a substitute for the requested id.
	expect(() =>
		buildResolvedRoute({
			...input,
			permissions: new Map([
				["d", { ...known, discovered_ids: ["swe-2-high"] }],
			]),
		}),
	).toThrow("No permitted");
	expect(() =>
		buildResolvedRoute({
			...input,
			suppressedPairs: new Set([JSON.stringify(["d", "swe-2"])]),
		}),
	).toThrow("No permitted");
});
it("changes the model only through a literal rule", () => {
	const devin = account("d", "devin");
	const literal: RoutingRule = {
		...rule,
		pool_kind: "inherit",
		pool_provider: null,
		target_kind: "literal",
		target_model: "swe-2-high",
	};
	expect(
		buildResolvedRoute({
			accounts: [devin],
			rules: [literal],
			requestedModel: "claude-sonnet-4-5",
			apiKeyId: null,
			pin: null,
			permissions: new Map([
				["d", { ...known, discovered_ids: ["swe-2-high"] }],
			]),
		}).target(devin),
	).toMatchObject({ upstreamModel: "swe-2-high", targetSource: "literal" });
});
it("names the requested model and why each account dropped out", () => {
	try {
		buildResolvedRoute({
			accounts: [c],
			rules: [],
			requestedModel: "claude-fable-5-1",
			apiKeyId: null,
			pin: null,
			permissions: new Map([
				["c", { ...known, discovered_ids: ["gpt-6-astra"] }],
			]),
			// routing-service drops accounts before they ever reach the loop, so
			// their reasons arrive this way or the operator never sees them.
			priorExclusions: new Map([
				["a", "a (anthropic): excluded by the API key's destinations"],
			]),
		});
		throw new Error("Expected rejection");
	} catch (error) {
		const { message } = error as Error;
		expect(message).toContain('model "claude-fable-5-1"');
		expect(message).toContain(
			'c (codex): does not permit model "claude-fable-5-1"',
		);
		expect(message).toContain(
			"a (anthropic): excluded by the API key's destinations",
		);
	}
});

describe("Chat capability boundary", () => {
	it("filters only within pinned permitted targets and freezes the field requirements", () => {
		const fields: ChatField[] = ["stop"];
		const route = build({
			rules: [],
			requestedModel: "gpt-6-astra",
			chatRequirements: { fields },
		});
		expect(route.accountIds()).toEqual(["o"]);
		fields.length = 0;
		expect(route.accountIds()).toEqual(["o"]);
		expect(JSON.parse(route.snapshot).chatRequirements.fields).toEqual([
			"stop",
		]);
		expect(route.target(c)).toBeNull();
	});
	for (const field of ["stop", "reasoning_content"] as const)
		it(`returns a field-specific capability error for a Codex-only pin (${field})`, () => {
			try {
				build({ chatRequirements: { fields: ["max_tokens", field] } });
				throw new Error("Expected rejection");
			} catch (error) {
				expect(error).toMatchObject({
					statusCode: 400,
					code: "unsupported_parameter",
					param: field,
				});
			}
		});
	it("admits a Codex-only pin for the fields Codex accepts without applying", () => {
		const route = build({
			chatRequirements: { fields: ["max_tokens", "temperature", "top_p"] },
		});
		expect(route.accountIds()).toEqual(["c"]);
	});
	it("does not classify a permission or pin conflict as a field error", () => {
		expect(() =>
			build({
				pin: { accountId: "o", providers: null },
				chatRequirements: { fields: ["stop"] },
			}),
		).toThrow("No permitted");
	});
	it("rejects unsupported providers even without official-Anthropic exclusion headers", () => {
		expect(() =>
			build({
				rules: [],
				pin: { accountId: "a", providers: null },
				chatRequirements: { fields: [] },
			}),
		).toThrow("Chat Completions");
	});
	it("admits Chat on an official Anthropic account only when the SDK bridge serves it", () => {
		const onA = { rules: [], pin: { accountId: "a", providers: null } };
		expect(
			build({
				...onA,
				bridgesOfficialAnthropic: true,
				chatRequirements: { fields: ["reasoning_content"] },
			}).accountIds(),
		).toEqual(["a"]);
		expect(() =>
			build({
				...onA,
				bridgesOfficialAnthropic: false,
				chatRequirements: { fields: [] },
			}),
		).toThrow("supports Chat Completions");
	});
	it("leaves the Chat fields of a bridged turn to the bridge's own field policy", () => {
		const route = build({
			rules: [],
			pin: { accountId: "a", providers: null },
			bridgesOfficialAnthropic: true,
			chatRequirements: {
				fields: [
					"reasoning_content",
					"max_tokens",
					"temperature",
					"top_p",
					"stop",
				],
			},
		});
		expect(route.accountIds()).toEqual(["a"]);
	});
	it("keeps other providers' Chat capabilities when official Anthropic is bridged", () => {
		const route = build({
			rules: [],
			pin: { accountId: null, providers: ["openrouter", "anthropic"] },
			bridgesOfficialAnthropic: true,
			requestedModel: "claude-fable-5-1",
			chatRequirements: { fields: ["temperature"] },
		});
		expect([...route.accountIds()].sort()).toEqual(["a", "o"]);
	});
});

describe("fields the SDK bridge refuses", () => {
	const refusal = {
		field: "stop_sequences",
		message: "stop_sequences is not supported through the SDK bridge",
	} as const;
	const mixed = {
		rules: [],
		pin: { accountId: null, providers: ["openrouter", "anthropic"] },
		chatRequirements: { fields: ["stop"] as ChatField[] },
	};

	it("leave a bridged account out of a route with another candidate", () => {
		const route = build({
			...mixed,
			bridgesOfficialAnthropic: true,
			sdkBridgeRefusal: refusal,
		});
		expect(route.accountIds()).toEqual(["o"]);
		expect(JSON.parse(route.snapshot).sdkBridgeRefusedField).toBe(
			"stop_sequences",
		);
		expect(route.officialAnthropicExcluded).toContain(
			'cannot honor field "stop_sequences"',
		);
	});

	it("raise the bridge's 400 when nothing else remains", () => {
		expect(() =>
			build({
				rules: [],
				pin: { accountId: "a", providers: null },
				bridgesOfficialAnthropic: true,
				sdkBridgeRefusal: refusal,
			}),
		).toThrow(
			expect.objectContaining({
				statusCode: 400,
				code: "invalid_request_error",
				param: "stop_sequences",
				message: refusal.message,
			}),
		);
	});

	it("change nothing without a bridge serving the account", () => {
		expect(
			build({
				rules: [],
				pin: { accountId: "a", providers: null },
				sdkBridgeRefusal: refusal,
			}).accountIds(),
		).toEqual(["a"]);
		expect(
			[
				...build({
					...mixed,
					bridgesOfficialAnthropic: true,
					sdkBridgeRefusal: null,
				}).accountIds(),
			].sort(),
		).toEqual(["a", "o"]);
	});
});

describe("the SDK bridge's version floors", () => {
	const floor = {
		model: "claude-fable-5-1",
		requiredVersion: "2.1.290",
		rejectedVersion: "2.1.280",
		learnedAt: 0,
		expiresAt: 1,
	};
	const floored = (model: string) =>
		model === "claude-fable-5-1[1m]" || model === "claude-fable-5-1"
			? floor
			: null;
	const mixed = {
		rules: [],
		pin: { accountId: null, providers: ["openrouter", "anthropic"] },
	};

	it("leave a bridged account out of a route to the floored model, and say so", () => {
		const route = build({
			...mixed,
			bridgesOfficialAnthropic: true,
			sdkBridgeVersionFloor: floored,
		});
		expect(route.accountIds()).toEqual(["o"]);
		expect(route.officialAnthropicExcluded).toContain(
			"below the 2.1.290 Anthropic requires",
		);
		expect(JSON.parse(route.snapshot).sdkBridgeVersionFloor).toEqual({
			model: "claude-fable-5-1",
			requiredVersion: "2.1.290",
			rejectedVersion: "2.1.280",
		});
	});

	it("raise the bridge's version 400 when nothing else remains", () => {
		expect(() =>
			build({
				rules: [],
				pin: { accountId: "a", providers: null },
				bridgesOfficialAnthropic: true,
				sdkBridgeVersionFloor: floored,
			}),
		).toThrow(
			expect.objectContaining({
				statusCode: 400,
				code: "invalid_request_error",
				errorCode: "claude_code_version_too_old",
			}),
		);
	});

	it("change nothing for another model, or without a bridge serving the account", () => {
		const route = build({
			...mixed,
			bridgesOfficialAnthropic: true,
			sdkBridgeVersionFloor: (model) =>
				model === "claude-sonnet-5" ? { ...floor, model } : null,
		});
		expect([...route.accountIds()].sort()).toEqual(["a", "o"]);
		expect(route.officialAnthropicExcluded).toBeNull();
		expect(
			build({
				rules: [],
				pin: { accountId: "a", providers: null },
				sdkBridgeVersionFloor: floored,
			}).accountIds(),
		).toEqual(["a"]);
	});
});

describe("server tools under the SDK bridge field policy", () => {
	const serverTool = sdkBridgeRefusedField({
		tools: [
			{ name: "read", input_schema: { type: "object" } },
			{ type: "custom", name: "edit", input_schema: { type: "object" } },
			{ type: "web_search_20250305", name: "web_search" },
		],
	});
	const mixed = {
		rules: [],
		pin: { accountId: null, providers: ["openrouter", "anthropic"] },
		bridgesOfficialAnthropic: true,
		sdkBridgeRefusal: serverTool,
	};

	it("are refused by the policy; custom and untyped tools are not", () => {
		expect(serverTool).toEqual({
			field: "tools",
			message:
				'Tool type "web_search_20250305" is not supported through the SDK bridge; only custom tools are',
		});
		expect(
			sdkBridgeRefusedField({
				tools: [{ name: "read" }, { type: "custom", name: "edit" }],
			}),
		).toBeNull();
	});

	it("leave a bridged account out of a route with another candidate", () => {
		expect(build(mixed).accountIds()).toEqual(["o"]);
	});

	it("raise the bridge's 400 naming tools when nothing else remains", () => {
		expect(() =>
			build({ ...mixed, pin: { accountId: "a", providers: null } }),
		).toThrow(expect.objectContaining({ statusCode: 400, param: "tools" }));
	});
});

describe("server tools on providers that translate Messages tools", () => {
	const open = {
		rules: [],
		pin: { accountId: null, providers: ["codex", "openrouter"] },
		serverToolType: "web_search_20250305",
	};

	it("leave Codex out of a route with another candidate", () => {
		expect(build(open).accountIds()).toEqual(["o"]);
		expect(build({ ...open, serverToolType: null }).accountIds()).toEqual([
			"c",
			"o",
		]);
	});

	it("keep a cooling forwarder in the route, so availability decides, not a 400", () => {
		const cooling = {
			...o,
			rate_limited_until: Date.now() + 3_600_000,
		} as Account;
		expect(build({ ...open, accounts: [a, c, cooling] }).accountIds()).toEqual([
			"o",
		]);
	});

	it("raise a 400 naming the tool when Codex was all that was left", () => {
		expect(() =>
			build({ ...open, pin: { accountId: "c", providers: null } }),
		).toThrow(
			expect.objectContaining({
				statusCode: 400,
				code: "invalid_request_error",
				param: "tools",
				message: expect.stringContaining('"web_search_20250305"'),
			}),
		);
	});

	it("treat an empty tool type like any other", () => {
		expect(() =>
			build({
				...open,
				serverToolType: "",
				pin: { accountId: "c", providers: null },
			}),
		).toThrow(expect.objectContaining({ statusCode: 400, param: "tools" }));
	});

	it("keep the bridge's own 400 when bridged accounts were left out too", () => {
		const bridged = sdkBridgeRefusedField({
			tools: [{ type: "web_search_20250305", name: "web_search" }],
		});
		expect(() =>
			build({
				...open,
				pin: { accountId: null, providers: ["codex", "anthropic"] },
				bridgesOfficialAnthropic: true,
				sdkBridgeRefusal: bridged,
			}),
		).toThrow(bridged?.message);
	});
});

describe("a [1m] id", () => {
	const bare = {
		completeness: "known-complete" as const,
		discovered_ids: ["claude-opus-5-5"],
		manual_ids: ["claude-opus-5-5"],
	};
	const oneM = (
		patch: Partial<Parameters<typeof buildResolvedRoute>[0]> = {},
	) =>
		build({
			rules: [],
			pin: null,
			requestedModel: "claude-opus-5-5[1m]",
			permissions: new Map([
				["a", bare],
				["c", bare],
				["o", bare],
			]),
			...patch,
		});

	it("reaches an official Anthropic account listing the bare id, as the suffixed id, when bridged", () => {
		const route = oneM({ bridgesOfficialAnthropic: true });
		expect(route.accountIds()).toEqual(["a"]);
		expect(route.target(a)?.upstreamModel).toBe("claude-opus-5-5[1m]");
	});

	it("matches a family rule, which pools its accounts", () => {
		const b = account("b", "anthropic");
		const route = oneM({
			accounts: [a, b, c, o],
			permissions: new Map([
				["a", bare],
				["b", bare],
				["c", bare],
				["o", bare],
			]),
			bridgesOfficialAnthropic: true,
			rules: [
				{
					...rule,
					match_model_kind: "family",
					match_model_value: "anthropic:opus",
					pool_kind: "accounts",
					pool_provider: null,
					pool_account_ids: ["a"],
					target_kind: "requested",
					target_model: null,
				},
			],
		});
		expect(route.accountIds()).toEqual(["a"]);
		expect(route.target(a)?.upstreamModel).toBe("claude-opus-5-5[1m]");
	});

	it("is rewritten by a family rule's literal target", () => {
		const route = oneM({
			bridgesOfficialAnthropic: true,
			permissions: new Map([
				["a", bare],
				["c", known],
				["o", known],
			]),
			rules: [
				{
					...rule,
					match_model_kind: "family",
					match_model_value: "anthropic:opus",
				},
			],
		});
		expect(route.accountIds()).toEqual(["c"]);
		expect(route.target(c)?.upstreamModel).toBe("gpt-6-astra");
	});

	it("is refused on a direct send with a named 400", () => {
		expect(() => oneM()).toThrow(
			expect.objectContaining({
				statusCode: 400,
				code: "model_suffix_requires_claude_code",
				message:
					'Anthropic serves no model "claude-opus-5-5[1m]": Claude Code sends the bare id itself, and other clients reach it through the SDK bridge',
			}),
		);
	});

	it("is refused on a direct send with an account header too", () => {
		expect(() => oneM({ headerAccountId: "a" })).toThrow(
			expect.objectContaining({
				statusCode: 400,
				code: "model_suffix_requires_claude_code",
			}),
		);
	});

	it("is a literal no other provider permits", () => {
		expect(() =>
			oneM({ bridgesOfficialAnthropic: true, accounts: [c, o] }),
		).toThrow(
			expect.objectContaining({
				statusCode: 403,
				message: expect.stringContaining(
					'does not permit model "claude-opus-5-5[1m]"',
				),
			}),
		);
	});

	it("leaves the bare id on a direct send alone", () => {
		expect(
			oneM({ requestedModel: "claude-opus-5-5" }).accountIds().sort(),
		).toEqual(["a", "c", "o"]);
	});
});

it("disabled accounts cannot be forced by header, pin, or maintenance", () => {
	const disabled = { ...c, disabled: true };
	for (const restriction of [
		{},
		{ headerAccountId: "c" },
		{ pin: { accountId: "c", providers: null } },
		{ maintenance: { accountId: "c", purpose: "keepalive" as const } },
		{ maintenance: { accountId: "c", purpose: "auto_refresh" as const } },
	]) {
		expect(() => build({ accounts: [disabled], ...restriction })).toThrow(
			"account is disabled",
		);
	}
});
