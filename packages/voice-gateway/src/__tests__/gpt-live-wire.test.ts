import { describe, expect, it } from "bun:test";
import {
	callCreateBody,
	callCreateUrl,
	callIdFromLocation,
	errorEvidence,
	GPT_LIVE_CALLS_BASE_URL,
	GPT_LIVE_SIDEBAND_BASE_URL,
	sidebandUrl,
	upstreamFailure,
} from "../backends/gpt-live/wire";
import type { VoiceSessionConfig } from "../protocol";

const config: VoiceSessionConfig = {
	instructions: "You are a voice.",
	initialItems: [],
	voice: null,
	delegation: {
		ackFiller: null,
		defaultDeadlineMs: 10_000,
		maxDeadlineMs: 30_000,
	},
	metadata: null,
	clientRef: null,
};

describe("GPT-Live wire", () => {
	it("targets the Codex realtime endpoints", () => {
		expect(callCreateUrl(GPT_LIVE_CALLS_BASE_URL)).toBe(
			"https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas",
		);
		expect(sidebandUrl(GPT_LIVE_SIDEBAND_BASE_URL, "rtc_u32_abc")).toBe(
			"wss://api.openai.com/v1/live/rtc_u32_abc",
		);
		expect(callCreateUrl("http://127.0.0.1:9/backend-api/codex/")).toBe(
			"http://127.0.0.1:9/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas",
		);
	});

	it("builds Codex's call-create body with sorted session keys", () => {
		const body = callCreateBody("v=0\r\n", config);
		expect(JSON.stringify(body)).toBe(
			'{"sdp":"v=0\\r\\n","session":{"delegation":{"type":"client"},"instructions":"You are a voice."}}',
		);
	});

	it("adds ack_filler and initial_items in Codex's message shape", () => {
		const body = callCreateBody("v=0", {
			...config,
			initialItems: [
				{ role: "user", text: "My dog is Bruno." },
				{ role: "assistant", text: "Got it." },
			],
			delegation: { ...config.delegation, ackFiller: false },
		});
		expect(body.session).toEqual({
			delegation: { type: "client", ack_filler: false },
			initial_items: [
				{
					content: [{ text: "My dog is Bruno.", type: "input_text" }],
					role: "user",
					type: "message",
				},
				{
					content: [{ text: "Got it.", type: "output_text" }],
					role: "assistant",
					type: "message",
				},
			],
			instructions: "You are a voice.",
		});
		expect(Object.keys(body.session)).toEqual([
			"delegation",
			"initial_items",
			"instructions",
		]);
	});

	it("reads the call id from Location", () => {
		expect(callIdFromLocation("/v1/realtime/calls/rtc_u32_EwNEMp3o")).toBe(
			"rtc_u32_EwNEMp3o",
		);
		expect(callIdFromLocation("/v1/realtime/calls/rtc_test?x=1")).toBe(
			"rtc_test",
		);
		expect(
			callIdFromLocation(
				"https://api.openai.com/v1/realtime/calls/0f8fad5b-d9cb-469f-a165-70867728950e",
			),
		).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
		expect(callIdFromLocation("/v1/realtime/calls/rtc_")).toBeNull();
		expect(callIdFromLocation(null)).toBeNull();
	});

	it("summarises an upstream refusal", () => {
		expect(upstreamFailure("Voice session access denied")).toEqual({
			code: null,
			message: "Voice session access denied",
		});
		expect(upstreamFailure('{"detail":"Voice session access denied"}')).toEqual(
			{ code: null, message: "Voice session access denied" },
		);
		expect(
			upstreamFailure(
				'{"error":{"code":"usage_not_included","message":"Upgrade to use voice."}}',
			),
		).toEqual({ code: "usage_not_included", message: "Upgrade to use voice." });
		expect(upstreamFailure('{"detail":{"code":"x","message":"y"}}')).toEqual({
			code: "x",
			message: "y",
		});
		expect(upstreamFailure("").message).toBe("no body");
		expect(upstreamFailure("x".repeat(500)).message).toHaveLength(200);
	});

	it("takes quota evidence only from a nested error object of a JSON body", () => {
		const json = "application/json; charset=utf-8";
		expect(
			errorEvidence('{"error":{"code":"usage_not_included"}}', json),
		).toEqual({ code: "usage_not_included", type: null });
		expect(
			errorEvidence(
				'{"type":"error","error":{"type":"usage_not_included","message":"x"}}',
				json,
			),
		).toEqual({ code: null, type: "usage_not_included" });
		for (const body of [
			'{"code":"usage_not_included"}',
			'{"type":"usage_not_included"}',
			'{"detail":{"code":"usage_not_included"}}',
			'{"error":"usage_not_included"}',
			'{"error":{"message":"no code"}}',
			"usage_not_included",
		]) {
			expect(errorEvidence(body, json)).toBeNull();
		}
		expect(
			errorEvidence('{"error":{"code":"usage_not_included"}}', "text/plain"),
		).toBeNull();
		expect(
			errorEvidence('{"error":{"code":"usage_not_included"}}', null),
		).toBeNull();
	});
});
