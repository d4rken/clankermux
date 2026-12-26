import { describe, expect, it } from "bun:test";
import { validateCreateRequest } from "../create-request";
import {
	GPT_LIVE_CAPABILITIES,
	GPT_LIVE_LIMITS,
	type VoiceHttpError,
} from "../protocol";

const backend = {
	capabilities: GPT_LIVE_CAPABILITIES,
	limits: GPT_LIVE_LIMITS,
};

function valid(extra: Record<string, unknown> = {}) {
	const result = validateCreateRequest(
		{ protocol: "1.0", instructions: "You are a helpful voice.", ...extra },
		backend,
	);
	if (!result.ok) throw new Error(`unexpected: ${result.error.message}`);
	return result;
}

function invalid(body: unknown): VoiceHttpError {
	const result = validateCreateRequest(body, backend);
	if (result.ok) throw new Error("expected a rejection");
	return result.error;
}

describe("validateCreateRequest", () => {
	it("applies the GPT-Live defaults to a minimal request", () => {
		const { config, limits, warnings } = valid();
		expect(warnings).toEqual([]);
		expect(limits).toEqual({ ...GPT_LIVE_LIMITS });
		expect(config).toEqual({
			instructions: "You are a helpful voice.",
			initialItems: [],
			voice: null,
			delegation: {
				ackFiller: null,
				defaultDeadlineMs: 10_000,
				maxDeadlineMs: 30_000,
			},
			metadata: null,
			clientRef: null,
		});
	});

	it("takes the contract's example request", () => {
		const { config, limits, warnings } = valid({
			initial_items: [
				{ role: "user", text: "my dog is Bruno" },
				{ role: "assistant", text: "Got it." },
			],
			voice: null,
			language: "en",
			delegation: {
				enabled: true,
				ack_filler: true,
				default_deadline_ms: 10000,
				max_deadline_ms: 30000,
			},
			max_duration_s: 10800,
			idle_timeout_s: 0,
			require: ["delegation"],
			metadata: { client_ref: "cnc-ride-2026-12-18" },
		});
		expect(config.initialItems).toHaveLength(2);
		expect(config.delegation.ackFiller).toBe(true);
		expect(config.clientRef).toBe("cnc-ride-2026-12-18");
		expect(limits.max_duration_s).toBe(7200);
		expect(warnings.map((w) => w.code)).toEqual([
			"option_ignored",
			"max_duration_clamped",
		]);
		expect(warnings[0]?.field).toBe("language");
		expect(warnings[1]).toMatchObject({
			field: "max_duration_s",
			requested: 10800,
			effective: 7200,
		});
	});

	it("rejects an unsupported major version and a malformed one", () => {
		const e = invalid({ protocol: "2.0", instructions: "x" });
		expect([e.status, e.type]).toEqual([400, "unsupported_protocol"]);
		expect(invalid({ protocol: "one", instructions: "x" }).type).toBe(
			"invalid_request",
		);
		expect(invalid({ instructions: "x" }).type).toBe("invalid_request");
		expect(valid({ protocol: "1.7" }).warnings).toEqual([]);
	});

	it("rejects initial_items over initial_items_max_chars with its own code", () => {
		const e = invalid({
			protocol: "1.0",
			instructions: "x",
			initial_items: [
				{ role: "user", text: "a".repeat(4000) },
				{ role: "assistant", text: "b".repeat(4001) },
			],
		});
		expect([e.status, e.type]).toEqual([400, "initial_items_too_large"]);
		expect(e.details).toEqual({ max_chars: 8000, chars: 8001 });
		expect(
			valid({ initial_items: [{ role: "user", text: "a".repeat(8000) }] })
				.config.initialItems,
		).toHaveLength(1);
	});

	it("rejects malformed initial items", () => {
		for (const items of [
			"nope",
			[{ role: "system", text: "x" }],
			[{ role: "user" }],
		]) {
			expect(
				invalid({ protocol: "1.0", instructions: "x", initial_items: items })
					.type,
			).toBe("invalid_request");
		}
	});

	it("rejects max_duration_s above 3 h and clamps above the backend cap", () => {
		expect(
			invalid({ protocol: "1.0", instructions: "x", max_duration_s: 10801 })
				.type,
		).toBe("invalid_request");
		expect(valid({ max_duration_s: 600 }).limits.max_duration_s).toBe(600);
	});

	it("clamps controller_grace_s to 120 with a warning", () => {
		const { limits, warnings } = valid({ controller_grace_s: 300 });
		expect(limits.controller_grace_s).toBe(120);
		expect(warnings[0]?.code).toBe("controller_grace_clamped");
		expect(valid({ controller_grace_s: 5 }).limits.controller_grace_s).toBe(5);
	});

	it("caps delegation deadlines at the gateway ceiling", () => {
		const { config, limits, warnings } = valid({
			delegation: { max_deadline_ms: 500_000, default_deadline_ms: 200_000 },
		});
		expect(limits.delegation_max_deadline_ms).toBe(120_000);
		expect(config.delegation).toMatchObject({
			maxDeadlineMs: 120_000,
			defaultDeadlineMs: 120_000,
		});
		expect(warnings.map((w) => w.code)).toEqual([
			"delegation_deadline_clamped",
			"delegation_deadline_clamped",
		]);
	});

	it("keeps idle_timeout_s, with 0 meaning off", () => {
		expect(valid({ idle_timeout_s: 90 }).limits.idle_timeout_s).toBe(90);
		expect(
			invalid({ protocol: "1.0", instructions: "x", idle_timeout_s: -1 }).type,
		).toBe("invalid_request");
	});

	it("answers 409 with the missing capabilities", () => {
		const e = invalid({
			protocol: "1.0",
			instructions: "x",
			require: ["delegation", "verbatim_speech", "made_up"],
		});
		expect([e.status, e.type]).toEqual([409, "capability_unavailable"]);
		expect(e.details).toEqual({ missing: ["verbatim_speech", "made_up"] });
		expect(valid({ require: ["input_mute", "proactive_speech"] }).ok).toBe(
			true,
		);
	});

	it("reports options the backend can't honour as warnings", () => {
		const { config, warnings } = valid({
			voice: "marin",
			delegation: { enabled: false },
		});
		expect(config.voice).toBeNull();
		expect(warnings.map((w) => w.field)).toEqual([
			"voice",
			"delegation.enabled",
		]);
	});

	it("bounds instructions and metadata", () => {
		expect(
			invalid({ protocol: "1.0", instructions: "x".repeat(32_001) }).type,
		).toBe("invalid_request");
		expect(invalid({ protocol: "1.0" }).type).toBe("invalid_request");
		expect(
			invalid({
				protocol: "1.0",
				instructions: "x",
				metadata: { blob: "y".repeat(5000) },
			}).type,
		).toBe("invalid_request");
		expect(
			invalid({
				protocol: "1.0",
				instructions: "x",
				metadata: { client_ref: 7 },
			}).type,
		).toBe("invalid_request");
	});

	it("rejects a body that is not an object", () => {
		expect(invalid(null).type).toBe("invalid_request");
		expect(invalid([1]).status).toBe(400);
	});
});
