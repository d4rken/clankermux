import { describe, expect, it } from "bun:test";
import {
	FakeSocket,
	harness,
	liveSession,
} from "../../../../packages/voice-gateway/src/__tests__/helpers";
import { controllerSocket, readOfferBody } from "../voice-gateway-wiring";

/** A Bun socket stand-in whose `send` answers from `results`, then 1 (sent). */
class FakeWs {
	readonly sent: string[] = [];
	closed: { code?: number; reason?: string } | null = null;
	constructor(readonly results: number[] = []) {}

	send(text: string | Bun.BufferSource): number {
		const result = this.results.shift() ?? 1;
		if (result !== 0) this.sent.push(String(text));
		return result;
	}

	close(code?: number, reason?: string): void {
		this.closed ??= { code, reason };
	}
}

function seqs(frames: string[]): number[] {
	return frames.map((f) => (JSON.parse(f) as { seq: number }).seq);
}

describe("the controller socket adapter", () => {
	it("closes 1011 on a dropped frame and sends nothing after it", () => {
		const ws = new FakeWs([1, 0, 1]);
		const socket = controllerSocket(ws);
		socket.send("a");
		socket.send("b");
		socket.send("c");
		expect(ws.sent).toEqual(["a"]);
		expect(ws.closed).toEqual({ code: 1011, reason: "send dropped" });
	});

	it("keeps sending through backpressure", () => {
		const ws = new FakeWs([-1, -1]);
		const socket = controllerSocket(ws);
		socket.send("a");
		socket.send("b");
		socket.send("c");
		expect(ws.sent).toEqual(["a", "b", "c"]);
		expect(ws.closed).toBeNull();
	});

	it("a frame dropped live is replayed on resume", async () => {
		const s = await liveSession(harness());
		const ws = new FakeWs();
		const att = s.registry.attachController(
			s.id,
			"key-1",
			controllerSocket(ws),
			s.snapshot().last_seq,
		);
		expect(att).not.toBeNull();
		const last = s.snapshot().last_seq;
		// The next frame is dropped.
		ws.results.push(0);
		for (const id of ["k1", "k2"]) {
			att?.message(
				JSON.stringify({
					type: "session.keepalive",
					client_event_id: id,
					data: {},
				}),
			);
		}
		expect(ws.closed).toEqual({ code: 1011, reason: "send dropped" });
		expect(ws.sent).toEqual([]);
		att?.closed();
		const resumed = new FakeSocket();
		s.registry.attachController(s.id, "key-1", resumed, last);
		expect(seqs(resumed.frames)).toEqual([last + 1, last + 2]);
	});

	it("a frame dropped during a replay stops the replay there", async () => {
		const s = await liveSession(harness());
		s.send("session.keepalive", {}, "k1");
		s.send("session.keepalive", {}, "k2");
		const last = s.snapshot().last_seq;
		const ws = new FakeWs([1, 0]);
		s.registry.attachController(s.id, "key-1", controllerSocket(ws), last - 3);
		expect(seqs(ws.sent)).toEqual([last - 2]);
		expect(ws.closed?.code).toBe(1011);
	});
});

function streamOf(chunks: Uint8Array[], pulls: { n: number }) {
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls.n++;
			const next = chunks.shift();
			if (next) controller.enqueue(next);
			else controller.close();
		},
	});
}

describe("readOfferBody", () => {
	it("reads an offer within the cap", async () => {
		const req = new Request("http://x/", { method: "POST", body: "v=0\r\n" });
		expect(await readOfferBody(req)).toEqual({ ok: true, sdp: "v=0\r\n" });
	});

	it("refuses a declared Content-Length over the cap without reading", async () => {
		const pulls = { n: 0 };
		const chunks = Array.from({ length: 5 }, () => new Uint8Array(10));
		const req = new Request("http://x/", {
			method: "POST",
			headers: { "content-length": "70000" },
			body: streamOf(chunks, pulls),
			duplex: "half",
		} as RequestInit);
		const body = await readOfferBody(req);
		expect(!body.ok && [body.error.status, body.error.type]).toEqual([
			413,
			"payload_too_large",
		]);
		// The stream's own start may pull once; nothing reads past that.
		expect(pulls.n).toBeLessThanOrEqual(1);
		expect(req.bodyUsed).toBe(false);
	});

	it("stops a chunked body at the cap and cancels the rest", async () => {
		const pulls = { n: 0 };
		const chunks = Array.from({ length: 40 }, () => new Uint8Array(4_096));
		const req = new Request("http://x/", {
			method: "POST",
			body: streamOf(chunks, pulls),
			duplex: "half",
		} as RequestInit);
		const body = await readOfferBody(req);
		expect(!body.ok && body.error.status).toBe(413);
		// 64 KiB is 16 chunks; the 17th crosses the cap and nothing more is read.
		expect(pulls.n).toBeLessThanOrEqual(18);
		expect(chunks.length).toBeGreaterThan(20);
	});
});
