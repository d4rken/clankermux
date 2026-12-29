/**
 * A loopback stand-in for GPT-Live: `POST /backend-api/codex/realtime/calls`
 * and the `/v1/live/:id` control socket. It records what the gateway sends
 * and plays scripted frameless events back. Never reaches the internet.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";

export interface MockCallRequest {
	search: string;
	headers: Headers;
	body: { sdp: string; session: Record<string, unknown> };
	token: string;
}

export interface MockJoin {
	callId: string;
	headers: Headers;
}

type SocketData = { callId: string };

export function fixtureEvents(name: string): unknown[] {
	return readFileSync(join(import.meta.dir, "fixtures", name), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

export function jwt(chatgptAccountId: string, nonce = ""): string {
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none" })}.${encode({
		"https://api.openai.com/auth": { chatgpt_account_id: chatgptAccountId },
		nonce,
	})}.sig`;
}

export const QUOTA_HEADERS = {
	"x-codex-plan-type": "pro",
	"x-codex-primary-used-percent": "12",
	"x-codex-secondary-used-percent": "3",
};

export class MockGptLive {
	readonly calls: MockCallRequest[] = [];
	readonly joins: MockJoin[] = [];
	/** Every text frame the gateway sent, parsed, by call id. */
	readonly received = new Map<string, unknown[]>();
	/** Per-token call-create answer; unlisted tokens get 201. */
	readonly callStatus = new Map<string, 401 | 403 | 500>();
	/** Per-token call-create response, ahead of `callStatus`; `rtc_test_n` is the n-th call. */
	readonly callReply = new Map<string, (n: number) => Response>();
	/** Every upgrade request, refused ones included, in order. */
	readonly joinAttempts: MockJoin[] = [];
	/** Upgrades still to refuse with 404, per call id. */
	readonly join404 = new Map<string, number>();
	/** Upgrades still to refuse with 401, per call id; checked before 404s. */
	readonly join401 = new Map<string, number>();
	/** The next upgrade of a call id waits for this before it is answered. */
	readonly joinHold = new Map<string, Promise<void>>();
	/** Added to every answered call-create, after the quota headers. */
	answerHeaders: Record<string, string> = {};
	/** Usage reported in the session.closed that answers session.close. */
	closeUsageMs: number | null = 61_500;
	private readonly sockets = new Map<string, ServerWebSocket<SocketData>>();
	private readonly server: Server<SocketData>;
	private callN = 0;

	constructor() {
		this.server = Bun.serve<SocketData>({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (req, server) => this.handle(req, server),
			websocket: {
				open: (ws) => {
					this.sockets.set(ws.data.callId, ws);
				},
				message: (ws, message) => {
					if (typeof message !== "string") return;
					const parsed = JSON.parse(message) as { type?: string };
					const list = this.received.get(ws.data.callId) ?? [];
					list.push(parsed);
					this.received.set(ws.data.callId, list);
					if (parsed.type === "session.close" && this.closeUsageMs !== null) {
						ws.send(
							JSON.stringify({
								type: "session.closed",
								reason: "client_request",
								usage: {
									audio_duration_ms: this.closeUsageMs,
									backend_model_usage: [],
								},
							}),
						);
						// GPT-Live drops the socket without a close frame (1006).
						ws.terminate();
					}
				},
				close: (ws) => {
					this.sockets.delete(ws.data.callId);
				},
			},
		});
	}

	get callsBaseUrl(): string {
		return `http://127.0.0.1:${this.server.port}/backend-api/codex`;
	}

	get sidebandBaseUrl(): string {
		return `ws://127.0.0.1:${this.server.port}/v1/live`;
	}

	connected(callId: string): boolean {
		return this.sockets.has(callId);
	}

	sent(callId: string): unknown[] {
		return this.received.get(callId) ?? [];
	}

	play(callId: string, events: readonly unknown[]): void {
		const ws = this.sockets.get(callId);
		if (!ws) throw new Error(`no socket for ${callId}`);
		for (const event of events) ws.send(JSON.stringify(event));
	}

	drop(callId: string): void {
		this.sockets.get(callId)?.terminate();
	}

	stop(): void {
		this.server.stop(true);
	}

	private async handle(
		req: Request,
		server: Server<SocketData>,
	): Promise<Response | undefined> {
		const url = new URL(req.url);
		if (url.pathname.startsWith("/v1/live/")) {
			const callId = decodeURIComponent(url.pathname.slice("/v1/live/".length));
			this.joinAttempts.push({ callId, headers: req.headers });
			const unauthorized = this.join401.get(callId) ?? 0;
			if (unauthorized > 0) {
				this.join401.set(callId, unauthorized - 1);
				return new Response("unauthorized", { status: 401 });
			}
			const refusals = this.join404.get(callId) ?? 0;
			if (refusals > 0) {
				this.join404.set(callId, refusals - 1);
				return new Response("not found", { status: 404 });
			}
			const hold = this.joinHold.get(callId);
			if (hold) {
				this.joinHold.delete(callId);
				await hold;
			}
			this.joins.push({ callId, headers: req.headers });
			if (server.upgrade(req, { data: { callId } })) return undefined;
			return new Response("upgrade failed", { status: 400 });
		}
		if (
			req.method === "POST" &&
			url.pathname === "/backend-api/codex/realtime/calls"
		) {
			const token = (req.headers.get("authorization") ?? "").replace(
				/^Bearer /,
				"",
			);
			this.calls.push({
				search: url.search,
				headers: req.headers,
				body: (await req.json()) as MockCallRequest["body"],
				token,
			});
			const reply = this.callReply.get(token);
			if (reply) return reply(++this.callN);
			const status = this.callStatus.get(token);
			if (status === 403) {
				return new Response("Voice session access denied", {
					status: 403,
					headers: QUOTA_HEADERS,
				});
			}
			if (status === 401) {
				return Response.json(
					{ error: { code: "token_expired" } },
					{ status: 401 },
				);
			}
			if (status === 500) return new Response("upstream sad", { status: 500 });
			const n = ++this.callN;
			const callId = n === 1 ? "rtc_test" : `rtc_test_${n}`;
			return new Response("v=0\r\nanswer-sdp\r\n", {
				status: 201,
				headers: {
					"content-type": "application/sdp",
					location: `/v1/realtime/calls/${callId}`,
					...QUOTA_HEADERS,
					...this.answerHeaders,
				},
			});
		}
		return new Response("no such route", { status: 404 });
	}
}

/** Polls with real timers until `predicate` holds. */
export async function waitFor(
	predicate: () => boolean,
	what = "condition",
	timeoutMs = 3_000,
): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}
