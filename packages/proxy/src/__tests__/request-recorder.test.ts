import { describe, expect, it, spyOn } from "bun:test";
// The REAL async writer, not a stand-in: the shutdown test below turns on
// ordinary metadata-queue capacity rejection, which a fake `enqueue` switch
// cannot reproduce.
import { AsyncDbWriter } from "@clankermux/database";
import * as payloadFrame from "@clankermux/database/payload-frame";
import { envelopeFromPayloadFrame } from "@clankermux/database/payload-frame";
import { Logger } from "@clankermux/logger";
import type {
	CachePrefixCapture,
	ContextComposition,
	RequestResponse,
} from "@clankermux/types";
// correlation-tag.ts and voice-session-header.ts import nothing, so they
// cannot disturb the load order the comment below pins.
import { CORRELATION_TAG_HEADER } from "../correlation-tag";
// Import the recorder (and the re-exported NO_ACCOUNT_ID) before any standalone
// value-import of `@clankermux/types`: the recorder pulls @clankermux/core
// first, which is the load order that avoids the latent types↔core module-eval
// cycle (see request-recorder.ts).
import {
	NO_ACCOUNT_ID,
	type RecordMeta,
	RequestRecorder,
	type SlimUsageSummary,
} from "../request-recorder";
import { VOICE_SESSION_HEADER } from "../voice-session-header";

// ---------------------------------------------------------------------------
// Fakes — record-everything stand-ins for the injected collaborators so the
// recorder is exercised with zero real worker / DB / timers.
// ---------------------------------------------------------------------------

interface SaveRequestCall {
	id: string;
	method: string;
	path: string;
	accountUsed: string | null;
	accountId?: string | null;
	statusCode: number | null;
	success: boolean | null;
	errorMessage: string | null;
	responseTime: number;
	failoverAttempts: number;
	usage: unknown;
	apiKeyId: string | undefined;
	apiKeyName: string | undefined;
	project: string | null | undefined;
	billingType: string | undefined;
	comboName: string | null | undefined;
	reasoningEffort: string | null | undefined;
	requestedModel: string | null | undefined;
	projectAttributionSource: string | null | undefined;
	usageFinalizedAt: number | null | undefined;
	sessionKey: string | null | undefined;
	cachePrefixHashes: CachePrefixCapture | null | undefined;
	stopReason: string | null | undefined;
	refusalCategory: string | null | undefined;
	fallbackCreditClaimed: boolean | undefined;
	fallbackFromModel: string | null | undefined;
	correlationTag: string | null | undefined;
	voiceSessionId: string | null | undefined;
	usageSource: string | null | undefined;
	sdkBridgeLegId: string | null | undefined;
}

type EnqueuedKind =
	| "request"
	| "routing"
	| "headers"
	| "tool_calls"
	| "payload";

class FakeDbOps {
	saveRequestCalls: SaveRequestCall[] = [];
	saveRoutingCalls: Array<Record<string, unknown>> = [];
	saveToolCallsCalls: Array<{ requestId: string; stats: unknown[] }> = [];
	savePayloadCalls: Array<{ id: string; json: string }> = [];
	updateUsageCalls: Array<{
		id: string;
		usage: unknown;
		usageFinalizedAt?: number | null;
		response?: { stopReason?: string; refusalCategory?: string };
		usageSource?: string | null;
	}> = [];
	markUsageSourceCalls: Array<{ id: string; usageSource: string }> = [];
	pauseCalls: Array<{ accountId: string; reason: string }> = [];
	updateAccountUsageCalls: string[] = [];
	// Shared ordered log: pushed synchronously at invocation (before any await
	// suspends the enqueued job) so request→routing→payload ordering is exact.
	order: EnqueuedKind[];
	/** Make saveRequest reject — the request row does NOT commit. */
	failSaveRequest = false;
	/** Make the optional routing write reject; must not block the payload. */
	failRouting = false;
	/** Make encode-only reject — no stored form, so nothing may be published. */
	failEncode = false;

	constructor(order: EnqueuedKind[]) {
		this.order = order;
	}

	async saveRequest(data: {
		id: string;
		method: string;
		path: string;
		accountUsed: string | null;
		accountId?: string | null;
		statusCode: number | null;
		success: boolean | null;
		errorMessage: string | null;
		responseTime: number;
		failoverAttempts: number;
		usage?: unknown;
		apiKeyId?: string;
		apiKeyName?: string;
		project?: string | null;
		billingType?: string;
		comboName?: string | null;
		reasoningEffort?: string | null;
		contextComposition?: unknown;
		requestedModel?: string | null;
		projectAttributionSource: string | null;
		usageFinalizedAt?: number | null;
		sessionKey?: string | null;
		cachePrefixHashes?: CachePrefixCapture | null;
		stopReason?: string | null;
		refusalCategory?: string | null;
		fallbackCreditClaimed?: boolean;
		fallbackFromModel?: string | null;
		correlationTag?: string | null;
		voiceSessionId?: string | null;
		usageSource?: string | null;
		sdkBridgeLegId?: string | null;
	}): Promise<void> {
		this.order.push("request");
		if (this.failSaveRequest) throw new Error("saveRequest failed");
		this.saveRequestCalls.push({
			id: data.id,
			method: data.method,
			path: data.path,
			accountUsed: data.accountUsed,
			accountId: data.accountId,
			statusCode: data.statusCode,
			success: data.success,
			errorMessage: data.errorMessage,
			responseTime: data.responseTime,
			failoverAttempts: data.failoverAttempts,
			usage: data.usage,
			apiKeyId: data.apiKeyId,
			apiKeyName: data.apiKeyName,
			project: data.project,
			billingType: data.billingType,
			comboName: data.comboName,
			reasoningEffort: data.reasoningEffort,
			requestedModel: data.requestedModel,
			projectAttributionSource: data.projectAttributionSource,
			usageFinalizedAt: data.usageFinalizedAt,
			sessionKey: data.sessionKey,
			cachePrefixHashes: data.cachePrefixHashes,
			stopReason: data.stopReason,
			refusalCategory: data.refusalCategory,
			fallbackCreditClaimed: data.fallbackCreditClaimed,
			fallbackFromModel: data.fallbackFromModel,
			correlationTag: data.correlationTag,
			voiceSessionId: data.voiceSessionId,
			usageSource: data.usageSource,
			sdkBridgeLegId: data.sdkBridgeLegId,
		});
	}

	async saveRequestRouting(data: Record<string, unknown>): Promise<void> {
		this.order.push("routing");
		if (this.failRouting) throw new Error("saveRequestRouting failed");
		this.saveRoutingCalls.push(data);
	}

	saveHeadersCalls: Record<string, unknown>[] = [];

	async saveRequestHeaders(data: Record<string, unknown>): Promise<void> {
		this.order.push("headers");
		this.saveHeadersCalls.push(data);
	}

	async saveRequestToolCalls(
		requestId: string,
		stats: unknown[],
	): Promise<void> {
		this.order.push("tool_calls");
		this.saveToolCallsCalls.push({ requestId, stats });
	}

	encodeCalls: Uint8Array[] = [];

	/**
	 * Encode-only stand-in. Returns the frame unchanged so payload assertions
	 * can decode it, and records that it ran — the recorder must only reach
	 * this once `saveRequest` has succeeded.
	 */
	async encodePayloadForStorage(
		frame: Uint8Array<ArrayBuffer>,
	): Promise<Uint8Array<ArrayBuffer>> {
		this.encodeCalls.push(frame);
		if (this.failEncode) throw new Error("encode failed");
		return frame;
	}

	async updateRequestUsage(
		requestId: string,
		usage: unknown,
		usageFinalizedAt?: number | null,
		response?: { stopReason?: string; refusalCategory?: string },
		usageSource?: string | null,
	): Promise<void> {
		this.updateUsageCalls.push({
			id: requestId,
			usage,
			usageFinalizedAt,
			response,
			usageSource,
		});
	}

	async markRequestUsageSource(
		requestId: string,
		usageSource: string,
	): Promise<void> {
		this.markUsageSourceCalls.push({ id: requestId, usageSource });
	}

	async pauseAccount(accountId: string, reason: string): Promise<void> {
		this.pauseCalls.push({ accountId, reason });
	}

	async updateAccountUsage(accountId: string): Promise<void> {
		this.updateAccountUsageCalls.push(accountId);
	}
}

/**
 * Faithful model of AsyncDbWriter: jobs are FIFO-queued and drained in enqueue
 * order. Metadata jobs (request→routing) are enqueued strictly before their
 * payload job, so draining yields the true persistence order. Tests that only
 * inspect call counts can drain implicitly; order-sensitive ones drain
 * synchronously via `drain()`.
 */
/** Reservation token mirroring AsyncDbWriter's: release() is idempotent. */
class FakeReservation {
	settled = false;
	constructor(
		readonly reservedBytes: number,
		private readonly onSettle: () => void,
	) {}
	consume(): boolean {
		if (this.settled) return false;
		this.settled = true;
		this.onSettle();
		return true;
	}
	release(): void {
		this.consume();
	}
}

class FakeAsyncWriter {
	// Ordered log; populated by FakeDbOps + the payload publish at execution time.
	order: EnqueuedKind[];
	acceptMetadata = true;
	acceptPayload = true;
	/** Publication (not reservation) rejects — models a post-serialization reject. */
	rejectPublish = false;
	reserveCalls: number[] = [];
	recordedDrops: number[] = [];
	payloadEnqueues: Array<{ id: string; bytes: number }> = [];
	/** Reservations handed out, so tests can assert none leaked. */
	reservations: FakeReservation[] = [];
	/** Reservations still outstanding (never released, never published). */
	outstandingReservations = 0;
	published: Array<{
		id: string;
		payload: Uint8Array<ArrayBuffer>;
		timestamp: number;
		payloadBytes: number;
	}> = [];

	private queue: Array<() => void | Promise<void>> = [];
	private draining = false;

	constructor(order: EnqueuedKind[]) {
		this.order = order;
	}

	enqueue(job: () => void | Promise<void>): boolean {
		if (!this.acceptMetadata) {
			return false;
		}
		this.queue.push(job);
		return true;
	}

	/**
	 * Cap-exempt tail append. The real writer refuses it only once its own
	 * dispose has drained; `acceptMetadata` models the ORDINARY cap, which this
	 * path is exempt from, so it is deliberately not consulted here.
	 */
	enqueueShutdownBatch(job: () => void | Promise<void>): boolean {
		this.queue.push(job);
		return true;
	}

	/** Non-counting capacity probe; `acceptMetadata` is the modelled cap. */
	canAcceptMetadata(): boolean {
		return this.acceptMetadata;
	}

	canAcceptPayload(_bytes: number): boolean {
		return this.acceptPayload;
	}

	recordPayloadDrop(bytes: number): void {
		this.recordedDrops.push(bytes);
	}

	reservePayload(estimatedBytes: number): FakeReservation | null {
		this.reserveCalls.push(estimatedBytes);
		if (!this.acceptPayload) return null;
		this.outstandingReservations++;
		const reservation = new FakeReservation(estimatedBytes, () => {
			this.outstandingReservations--;
		});
		this.reservations.push(reservation);
		return reservation;
	}

	enqueuePayload(
		reservation: FakeReservation,
		entry: {
			requestId: string;
			payload: Uint8Array<ArrayBuffer>;
			timestamp: number;
			payloadBytes: number;
		},
	): boolean {
		if (!reservation.consume()) return false;
		if (this.rejectPublish) {
			this.recordedDrops.push(entry.payloadBytes);
			return false;
		}
		this.order.push("payload");
		this.payloadEnqueues.push({
			id: entry.requestId,
			bytes: entry.payloadBytes,
		});
		this.published.push({
			id: entry.requestId,
			payload: entry.payload,
			timestamp: entry.timestamp,
			payloadBytes: entry.payloadBytes,
		});
		// Mirror the real writer's savePayload bookkeeping for the assertions.
		this.savePayloadSink.push({
			id: entry.requestId,
			json: JSON.stringify(envelopeFromPayloadFrame(entry.payload)),
		});
		return true;
	}

	/** Set by the harness to the FakeDbOps array the assertions read. */
	savePayloadSink: Array<{ id: string; json: string }> = [];

	/**
	 * Drain the queue in strict FIFO order, fully awaiting each job. Jobs only
	 * enqueue (never auto-drain), so there is no re-entrancy race: callers drain
	 * explicitly via the harness `flush()`.
	 */
	async drain(): Promise<void> {
		if (this.draining) return;
		this.draining = true;
		try {
			while (this.queue.length > 0) {
				const job = this.queue.shift();
				if (job) await job();
			}
		} finally {
			this.draining = false;
		}
	}
}

// A controllable clock + timer harness so grace / sweep are deterministic.
class FakeTimers {
	current = 1_000_000;
	private seq = 1;
	private timers = new Map<number, { fireAt: number; cb: () => void }>();

	now = (): number => this.current;

	schedule = (cb: () => void, ms: number): number => {
		const id = this.seq++;
		this.timers.set(id, { fireAt: this.current + ms, cb });
		return id;
	};

	// `unknown`, matching the recorder's own `clearTimer` dependency: the id it
	// hands back is whatever `scheduleTimer` returned.
	clear = (id: unknown): void => {
		if (typeof id === "number") this.timers.delete(id);
	};

	/** Advance time and fire any timers that come due. */
	advance(ms: number): void {
		this.current += ms;
		// Fire due timers (snapshot first; callbacks may schedule more).
		let fired = true;
		while (fired) {
			fired = false;
			for (const [id, t] of [...this.timers]) {
				if (t.fireAt <= this.current) {
					this.timers.delete(id);
					t.cb();
					fired = true;
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function makeArrayBuffer(text: string): ArrayBuffer {
	const u8 = new TextEncoder().encode(text);
	return u8.buffer.slice(
		u8.byteOffset,
		u8.byteOffset + u8.byteLength,
	) as ArrayBuffer;
}

function makeMeta(overrides: Partial<RecordMeta> = {}): RecordMeta {
	return {
		requestId: "req-1",
		method: "POST",
		path: "/v1/messages",
		accountId: "acct-1",
		accountName: "Account One",
		responseStatus: 200,
		responseHeaders: {},
		requestHeaders: { "content-type": "application/json" },
		isStream: false,
		providerName: "anthropic",
		requestedModel: "claude",
		accountBillingType: null,
		accountAutoPauseOnOverageEnabled: 0,
		authed: true,
		apiKeyId: null,
		apiKeyName: null,
		comboName: null,
		project: null,
		projectAttributionSource: null,
		reasoningEffort: null,
		routing: null,
		timestamp: 1_700_000_000_000,
		requestBody: makeArrayBuffer('{"model":"claude"}'),
		retryAttempt: 0,
		failoverAttempts: 0,
		...overrides,
	};
}

function makeSummary(
	overrides: Partial<SlimUsageSummary> = {},
): SlimUsageSummary {
	return {
		requestId: "req-1",
		usage: {
			model: "claude-opus-4-8",
			inputTokens: 100,
			outputTokens: 50,
			cacheReadInputTokens: 10,
			cacheCreationInputTokens: 5,
			totalTokens: 165,
			costUsd: 0.0123,
		},
		tokensPerSecond: 12.5,
		responseTimeMs: 1234,
		cacheCreationInputTokens: 5,
		...overrides,
	};
}

interface Harness {
	recorder: RequestRecorder;
	dbOps: FakeDbOps;
	writer: FakeAsyncWriter;
	emitted: RequestResponse[];
	timers: FakeTimers;
	storePayloads: { value: boolean };
	storeHeaders: { value: boolean };
	droppedMetadata: { count: number };
	/** Drain the writer's queue + microtasks so DB calls/order are observable. */
	flush: () => Promise<void>;
}

function makeHarness(
	configOverrides: Partial<
		ConstructorParameters<typeof RequestRecorder>[0]["config"]
	> = {},
): Harness {
	const order: EnqueuedKind[] = [];
	const dbOps = new FakeDbOps(order);
	const writer = new FakeAsyncWriter(order);
	// Payload rows are no longer written through dbOps — the writer publishes
	// them to the off-thread worker — so point the writer's sink at the same
	// array the payload assertions read.
	writer.savePayloadSink = dbOps.savePayloadCalls;
	const emitted: RequestResponse[] = [];
	const timers = new FakeTimers();
	const storePayloads = { value: true };
	const storeHeaders = { value: true };
	const droppedMetadata = { count: 0 };

	const recorder = new RequestRecorder({
		dbOps: dbOps as never,
		asyncWriter: writer as never,
		emitSummaryEvent: (r: RequestResponse) => emitted.push(r),
		getStorePayloads: () => storePayloads.value,
		getStoreHeaders: () => storeHeaders.value,
		now: timers.now,
		scheduleTimer: timers.schedule,
		clearTimer: timers.clear,
		onMetadataDrop: () => {
			droppedMetadata.count++;
		},
		config: {
			SUMMARY_GRACE_MS: 100,
			RECORD_MAX_AGE_MS: 10_000,
			PATCH_RECORD_TTL_MS: 5_000,
			MAX_RECORDS: 100,
			CAPTURE_BYTES_BUDGET: 1_000_000,
			MAX_REQUEST_BODY_BYTES: 4 * 1024 * 1024,
			MAX_RESPONSE_BODY_BYTES: 256 * 1024,
			...configOverrides,
		},
	});

	return {
		recorder,
		dbOps,
		writer,
		emitted,
		timers,
		storePayloads,
		storeHeaders,
		droppedMetadata,
		flush: async () => {
			// Drain the FIFO queue, then yield a couple of microtask turns so any
			// trailing awaited continuations settle before assertions.
			await writer.drain();
			await Promise.resolve();
			await Promise.resolve();
		},
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("RequestRecorder — normal terminal end", () => {
	it("releases the incoming body synchronously at persist time", async () => {
		const h = makeHarness();
		const meta = makeMeta();
		h.recorder.begin(meta);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");

		expect(meta.requestBody).toBeNull();
		await h.flush();
		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		const envelope = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			request: { body: string | null };
		};
		expect(
			JSON.parse(Buffer.from(envelope.request.body ?? "", "base64").toString()),
		).toEqual({ model: "claude" });
	});

	it("persists usage/cost/tokens into the row and emits a matching event", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode('{"ok":true}'),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		const row = h.dbOps.saveRequestCalls[0];
		expect(row.id).toBe("req-1");
		expect(row.success).toBe(true);
		const usage = row.usage as Record<string, unknown>;
		expect(usage.model).toBe("claude-opus-4-8");
		expect(usage.costUsd).toBe(0.0123);
		expect(usage.totalTokens).toBe(165);
		// promptTokens aggregates input + cacheRead + cacheCreation (worker shape).
		expect(usage.promptTokens).toBe(115);
		expect(usage.completionTokens).toBe(50);
		expect(usage.tokensPerSecond).toBe(12.5);

		expect(h.emitted.length).toBe(1);
		const ev = h.emitted[0];
		expect(ev.id).toBe("req-1");
		expect(ev.accountId).toBe("acct-1");
		expect(h.dbOps.saveRequestCalls[0].accountId).toBe("acct-1");
		expect(ev.model).toBe("claude-opus-4-8");
		expect(ev.costUsd).toBe(0.0123);
		expect(ev.totalTokens).toBe(165);
		expect(ev.outputTokens).toBe(50);
		expect(ev.success).toBe(true);
		expect(ev.billingType).toBe("plan");
	});

	it("carries tokensPerSecondApproximate into the row usage and the live event", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ tokensPerSecondApproximate: true }),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const usage = h.dbOps.saveRequestCalls[0].usage as Record<string, unknown>;
		expect(usage.tokensPerSecond).toBe(12.5);
		expect(usage.tokensPerSecondApproximate).toBe(true);

		expect(h.emitted[0].tokensPerSecond).toBe(12.5);
		expect(h.emitted[0].tokensPerSecondApproximate).toBe(true);
	});

	it("persists the 1-hour share of the cache writes", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		const summary = makeSummary();
		summary.usage.cacheCreation1hInputTokens = 3;
		h.recorder.attachUsageSummary("req-1", summary);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const usage = h.dbOps.saveRequestCalls[0].usage as Record<string, unknown>;
		expect(usage.cacheCreationInputTokens).toBe(5);
		expect(usage.cacheCreation1hInputTokens).toBe(3);
	});

	it("leaves tokensPerSecondApproximate unset on the event when the summary lacks it", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const usage = h.dbOps.saveRequestCalls[0].usage as Record<string, unknown>;
		expect(usage.tokensPerSecondApproximate).toBeUndefined();
		expect(h.emitted[0].tokensPerSecondApproximate).toBeUndefined();
	});

	it("marks the total as PROVIDER-basis when the provider reported the output", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ outputApproximate: false }),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.emitted[0].totalTokensBasis).toBe("provider");
	});

	it("states NO basis when the summary never said where the total came from", async () => {
		// `provider` is a claim about the upstream, and an absent flag is not
		// evidence for it. The collector always states one or the other, so a
		// summary without the flag came from somewhere that recorded nothing about
		// provenance — publishing "the provider reported this" on the strength of
		// a missing field is how a second producer would ship a false measurement
		// with nothing to catch it.
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.emitted[0].totalTokens).toBe(165);
		expect(h.emitted[0].totalTokensBasis).toBeUndefined();
	});

	it("marks the total as ESTIMATED when the output came from the char fallback", async () => {
		// The collector substitutes ceil(generatedChars / 4) whenever output usage
		// is missing or the stream ended uncleanly, and flags it. The flag stopped
		// at the recorder, so a routine interrupted response published a
		// precise-looking `totalTokens` with nothing saying it was inferred.
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ outputApproximate: true }),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.emitted[0].totalTokensBasis).toBe("estimated");
		// The total itself is unchanged: the widgets use it, and withholding it
		// would cost more than labelling it.
		expect(h.emitted[0].totalTokens).toBe(165);
	});

	it("states no basis when there is no total to characterize", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({
				usage: { model: "claude-opus-4-8" },
			}),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.emitted[0].totalTokens).toBeUndefined();
		expect(h.emitted[0].totalTokensBasis).toBeUndefined();
	});

	it("emits the cacheCreationInputTokens on the event for cache-body-store consumers", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.emitted[0].cacheCreationInputTokens).toBe(5);
	});
});

describe("RequestRecorder — billingType derivation", () => {
	it("classifies Devin subscription usage as plan", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ providerName: "devin" }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("plan");
	});
	it("classifies a MiMo Token Plan subscription as plan", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ providerName: "mimo" }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("plan");
	});

	it("marks overage when the overage-in-use header is true", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				responseHeaders: {
					"anthropic-ratelimit-unified-overage-in-use": "true",
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("overage");
	});

	it("marks plan when overage status is rejected", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				providerName: "openai-compatible",
				responseHeaders: {
					"anthropic-ratelimit-unified-overage-status": "rejected",
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("plan");
	});

	it("defaults plan providers to plan and others to api", async () => {
		const h1 = makeHarness();
		h1.recorder.begin(makeMeta({ providerName: "codex" }));
		h1.recorder.attachUsageSummary("req-1", makeSummary());
		h1.recorder.finishTransport("req-1", "success");
		await h1.flush();
		expect(h1.dbOps.saveRequestCalls[0].billingType).toBe("plan");

		const h2 = makeHarness();
		h2.recorder.begin(makeMeta({ providerName: "openai-compatible" }));
		h2.recorder.attachUsageSummary("req-1", makeSummary());
		h2.recorder.finishTransport("req-1", "success");
		await h2.flush();
		expect(h2.dbOps.saveRequestCalls[0].billingType).toBe("api");
	});

	it("classifies a SuperGrok subscription as plan while metered xAI stays api", async () => {
		const plan = makeHarness();
		plan.recorder.begin(makeMeta({ providerName: "grok-subscription" }));
		plan.recorder.attachUsageSummary("req-1", makeSummary());
		plan.recorder.finishTransport("req-1", "success");
		await plan.flush();
		expect(plan.dbOps.saveRequestCalls[0].billingType).toBe("plan");

		const api = makeHarness();
		api.recorder.begin(makeMeta({ providerName: "grok" }));
		api.recorder.attachUsageSummary("req-1", makeSummary());
		api.recorder.finishTransport("req-1", "success");
		await api.flush();
		expect(api.dbOps.saveRequestCalls[0].billingType).toBe("api");
	});

	it("honors an explicit account billing type override", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				providerName: "openai-compatible",
				accountBillingType: "plan",
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("plan");
	});

	it.each([
		"primary",
		"secondary",
	])("marks overage when codex credits exhaust the %s weekly slot", async (slot) => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				providerName: "codex",
				responseHeaders: {
					"x-codex-credits-has-credits": "true",
					"x-codex-credits-unlimited": "false",
					[`x-codex-${slot}-used-percent`]: "100",
					[`x-codex-${slot}-window-minutes`]: "10080",
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("overage");
	});

	it("keeps codex on plan when it has credits but is below the weekly limit", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				providerName: "codex",
				responseHeaders: {
					"x-codex-credits-has-credits": "true",
					"x-codex-credits-unlimited": "false",
					"x-codex-secondary-used-percent": "42",
					"x-codex-secondary-window-minutes": "10080",
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("plan");
	});

	it("does not apply the codex credits branch to non-codex providers", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				providerName: "anthropic",
				responseHeaders: {
					"x-codex-credits-has-credits": "true",
					"x-codex-credits-unlimited": "false",
					"x-codex-secondary-used-percent": "100",
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		// anthropic with no overage headers → plan provider default.
		expect(h.dbOps.saveRequestCalls[0].billingType).toBe("plan");
	});
});

describe("RequestRecorder — account side-effects fire in begin()", () => {
	it("auto-pauses on overage BEFORE any finishTransport", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				accountAutoPauseOnOverageEnabled: 1,
				responseHeaders: {
					"anthropic-ratelimit-unified-overage-in-use": "true",
				},
			}),
		);
		// No finishTransport yet — pause must already have been enqueued in begin().
		await h.flush();
		expect(h.dbOps.pauseCalls).toEqual([
			{ accountId: "acct-1", reason: "overage" },
		]);
	});

	it.each([
		"primary",
		"secondary",
	])("auto-pauses codex credits on the %s weekly slot BEFORE finishTransport", async (slot) => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				providerName: "codex",
				accountAutoPauseOnOverageEnabled: 1,
				responseHeaders: {
					"x-codex-credits-has-credits": "true",
					"x-codex-credits-unlimited": "false",
					[`x-codex-${slot}-used-percent`]: "100",
					[`x-codex-${slot}-window-minutes`]: "10080",
				},
			}),
		);
		await h.flush();
		expect(h.dbOps.pauseCalls).toEqual([
			{ accountId: "acct-1", reason: "overage" },
		]);
	});

	it("does not auto-pause when the flag is disabled", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				accountAutoPauseOnOverageEnabled: 0,
				responseHeaders: {
					"anthropic-ratelimit-unified-overage-in-use": "true",
				},
			}),
		);
		await h.flush();
		expect(h.dbOps.pauseCalls.length).toBe(0);
	});

	it("updates account usage for an authed request in begin()", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ authed: true, accountId: "acct-1" }));
		await h.flush();
		expect(h.dbOps.updateAccountUsageCalls).toEqual(["acct-1"]);
	});

	it("does not update account usage for an unauthed request", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ authed: false, accountId: NO_ACCOUNT_ID }));
		await h.flush();
		expect(h.dbOps.updateAccountUsageCalls.length).toBe(0);
	});
});

describe("RequestRecorder — FK-ordered persistence", () => {
	it("writes requests row BEFORE routing row BEFORE payload", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				routing: {
					strategy: "ordered",
					decision: "selected",
					affinityScope: null,
					affinityKeyHash: null,
					selectedAccountId: "acct-1",
					previousAccountId: null,
					candidatesCount: 2,
					failoverReason: null,
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.writer.order).toEqual([
			"request",
			"routing",
			"headers",
			"payload",
		]);
		expect(h.dbOps.saveRoutingCalls.length).toBe(1);
		expect(h.dbOps.saveRoutingCalls[0].requestId).toBe("req-1");
		expect(h.dbOps.saveRoutingCalls[0].failoverAttempts).toBe(0);
	});

	it("writes the request row even when there is no routing", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ routing: null }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.writer.order).toEqual(["request", "headers", "payload"]);
		expect(h.dbOps.saveRoutingCalls.length).toBe(0);
	});
});

describe("RequestRecorder — tool-call stats persistence", () => {
	const toolCallStats = [
		{
			toolName: "Bash",
			callCount: 3,
			errorCount: 1,
			errorSamples: ["command not found"],
		},
		{ toolName: "Read", callCount: 2, errorCount: 0, errorSamples: [] },
	];

	it("persists tool-call stats after the routing row, in the same metadata job", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				toolCallStats,
				routing: {
					strategy: "ordered",
					decision: "selected",
					affinityScope: null,
					affinityKeyHash: null,
					selectedAccountId: "acct-1",
					previousAccountId: null,
					candidatesCount: 2,
					failoverReason: null,
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.writer.order).toEqual([
			"request",
			"routing",
			"tool_calls",
			"headers",
			"payload",
		]);
		expect(h.dbOps.saveToolCallsCalls.length).toBe(1);
		expect(h.dbOps.saveToolCallsCalls[0].requestId).toBe("req-1");
		expect(h.dbOps.saveToolCallsCalls[0].stats).toEqual(toolCallStats);
	});

	it("persists tool-call stats even when there is no routing", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ toolCallStats, routing: null }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.writer.order).toEqual([
			"request",
			"tool_calls",
			"headers",
			"payload",
		]);
		expect(h.dbOps.saveToolCallsCalls.length).toBe(1);
	});

	it("does not call saveRequestToolCalls when toolCallStats is absent or null", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ toolCallStats: null }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveToolCallsCalls.length).toBe(0);
		expect(h.writer.order).toEqual(["request", "headers", "payload"]);
	});

	it("does not call saveRequestToolCalls for an empty stats array", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ toolCallStats: [] }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveToolCallsCalls.length).toBe(0);
	});
});

describe("RequestRecorder — payload drop under pressure", () => {
	it("keeps the metadata row, records the drop, enqueues no payload", async () => {
		const h = makeHarness();
		h.writer.acceptPayload = false;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.savePayloadCalls.length).toBe(0);
		expect(h.writer.payloadEnqueues.length).toBe(0);
		expect(h.writer.recordedDrops.length).toBe(1);
		// Drop recorded with the estimated byte count (positive).
		expect(h.writer.recordedDrops[0]).toBeGreaterThan(0);
		// Metadata still written: order is request only (no payload).
		expect(h.writer.order).toEqual(["request", "headers"]);
	});
});

describe("RequestRecorder — payload storage disabled", () => {
	it("writes metadata, captures no body, enqueues no payload", async () => {
		const h = makeHarness();
		h.storePayloads.value = false;
		h.recorder.begin(makeMeta());
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode("ignored"),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.savePayloadCalls.length).toBe(0);
		expect(h.writer.payloadEnqueues.length).toBe(0);
		// Disabled storage never even estimates a payload drop.
		expect(h.writer.recordedDrops.length).toBe(0);
	});

	// The whole reason header capture has its own switch: the long-range series
	// must not develop holes when payloads stop being stored.
	it("still stores the header sets", async () => {
		const h = makeHarness();
		h.storePayloads.value = false;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.savePayloadCalls.length).toBe(0);
		expect(h.dbOps.saveHeadersCalls.length).toBe(1);
		expect(h.dbOps.saveHeadersCalls[0]).toEqual({
			requestId: "req-1",
			requestHeaders: { "content-type": "application/json" },
			responseHeaders: {},
			createdAt: 1_700_000_000_000,
		});
	});
});

describe("RequestRecorder — header storage", () => {
	it("writes the header row only after the request row it points at", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveHeadersCalls.length).toBe(1);
		expect(h.dbOps.order.indexOf("headers")).toBeGreaterThan(
			h.dbOps.order.indexOf("request"),
		);
	});

	it("writes nothing when header storage is disabled", async () => {
		const h = makeHarness();
		h.storeHeaders.value = false;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveHeadersCalls.length).toBe(0);
	});
});

describe("RequestRecorder — capture byte budget", () => {
	it("marks bodyDiscarded once the budget is exceeded; pending never exceeds budget", async () => {
		// Budget only big enough for one ~600-byte body.
		const h = makeHarness({ CAPTURE_BYTES_BUDGET: 700 });
		const big = "x".repeat(600);

		h.recorder.begin(
			makeMeta({ requestId: "a", requestBody: makeArrayBuffer(big) }),
		);
		// First fits.
		expect(h.recorder.getCapturedBytesPending()).toBeGreaterThan(0);
		expect(h.recorder.getCapturedBytesPending()).toBeLessThanOrEqual(700);

		// Second exceeds → metadata-only.
		h.recorder.begin(
			makeMeta({ requestId: "b", requestBody: makeArrayBuffer(big) }),
		);
		// Pending stays bounded by budget.
		expect(h.recorder.getCapturedBytesPending()).toBeLessThanOrEqual(700);

		// The second request, when persisted, stores no payload (bodyDiscarded).
		h.recorder.attachUsageSummary("b", makeSummary({ requestId: "b" }));
		h.recorder.finishTransport("b", "success");
		await h.flush();
		const bRow = h.dbOps.saveRequestCalls.find((c) => c.id === "b");
		expect(bRow).toBeDefined();
		// No payload for the discarded one.
		expect(h.dbOps.savePayloadCalls.find((p) => p.id === "b")).toBeUndefined();
	});

	it("decrements capturedBytesPending exactly on persist (no drift, both paths)", async () => {
		const h = makeHarness({ CAPTURE_BYTES_BUDGET: 5000 });
		const body = "y".repeat(400);

		// Normal (captured) request.
		h.recorder.begin(
			makeMeta({ requestId: "n", requestBody: makeArrayBuffer(body) }),
		);
		const afterFirst = h.recorder.getCapturedBytesPending();
		expect(afterFirst).toBeGreaterThan(0);

		// Persist it → pending returns to zero.
		h.recorder.attachUsageSummary("n", makeSummary({ requestId: "n" }));
		h.recorder.finishTransport("n", "success");
		await h.flush();
		expect(h.recorder.getCapturedBytesPending()).toBe(0);

		// bodyDiscarded request: drive budget over, then persist; still no drift.
		const tiny = makeHarness({ CAPTURE_BYTES_BUDGET: 10 });
		tiny.recorder.begin(
			makeMeta({ requestId: "d", requestBody: makeArrayBuffer(body) }),
		);
		// Body discarded → pending should be 0 (nothing captured).
		expect(tiny.recorder.getCapturedBytesPending()).toBe(0);
		tiny.recorder.attachUsageSummary("d", makeSummary({ requestId: "d" }));
		tiny.recorder.finishTransport("d", "success");
		await tiny.flush();
		expect(tiny.recorder.getCapturedBytesPending()).toBe(0);
	});
});

describe("RequestRecorder — metadata-queue drop", () => {
	it("counts/logs a dropped request-row enqueue and never falsely marks persisted", async () => {
		const h = makeHarness();
		h.writer.acceptMetadata = false; // enqueue returns false
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		// The drop is observable via the injected hook.
		expect(h.droppedMetadata.count).toBe(1);

		// A fresh request must still be writable once the writer recovers.
		const h2 = makeHarness();
		h2.writer.acceptMetadata = true;
		h2.recorder.begin(makeMeta({ requestId: "req-2" }));
		h2.recorder.attachUsageSummary(
			"req-2",
			makeSummary({ requestId: "req-2" }),
		);
		h2.recorder.finishTransport("req-2", "success");
		await h2.flush();
		expect(h2.dbOps.saveRequestCalls.length).toBe(1);
		expect(h2.droppedMetadata.count).toBe(0);
	});
});

describe("RequestRecorder — terminal paths", () => {
	it("client disconnect persists partial response bytes and marks failed", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode("partial-data"),
		);
		// No usage summary (disconnect mid-stream); grace then waive via outcome.
		h.recorder.finishTransport("req-1", "disconnect");
		// Within grace, nothing yet.
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
		h.timers.advance(150); // past SUMMARY_GRACE_MS
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].success).toBe(false);
		// Partial response body persisted in the payload envelope.
		expect(h.dbOps.savePayloadCalls.length).toBe(1);
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json);
		const decoded = Buffer.from(env.response.body, "base64").toString("utf-8");
		expect(decoded).toBe("partial-data");
	});

	it("total timeout persists a failed row", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		h.recorder.finishTransport("req-1", "timeout");
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].success).toBe(false);
	});

	it("chunk timeout persists a failed row with the partial bytes captured so far", async () => {
		// A per-chunk (inactivity) timeout reaches the recorder as a `timeout`
		// transport outcome — same terminal handling as a total timeout, but any
		// bytes received before the stall are still persisted.
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode("first-chunk"),
		);
		h.recorder.finishTransport("req-1", "timeout");
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].success).toBe(false);
		expect(h.dbOps.savePayloadCalls.length).toBe(1);
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json);
		expect(Buffer.from(env.response.body, "base64").toString("utf-8")).toBe(
			"first-chunk",
		);
	});

	it("summary-grace timeout persists without usage and KEEPS a patch record", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		// No usage attached.
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
		h.timers.advance(150); // grace elapses
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		// Persisted without usage.
		expect(h.dbOps.saveRequestCalls[0].usage).toBeUndefined();
		// A late summary still patches → record kept.
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();
		expect(h.dbOps.updateUsageCalls.length).toBe(1);
	});
});

describe("RequestRecorder — markUsageUnavailable (finalize reject, B5)", () => {
	it("persists immediately usage-waived without waiting for grace", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		// Within grace, nothing persisted yet.
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
		// Finalize rejected → mark unavailable. Must persist NOW (no timer advance).
		h.recorder.markUsageUnavailable("req-1");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		// Persisted without usage (waived).
		expect(h.dbOps.saveRequestCalls[0].usage).toBeUndefined();
		// Waived records are dropped immediately (not kept for a patch), so a
		// later dispose can't lose them and the map stays bounded.
		expect(h.recorder.getRecordCount()).toBe(0);
	});

	it("is a no-op for an unknown or already-persisted request", async () => {
		const h = makeHarness();
		// Unknown id — must not throw or persist.
		expect(() => h.recorder.markUsageUnavailable("nope")).not.toThrow();
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);

		// Already persisted with usage — a late reject must not double-persist.
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		h.recorder.markUsageUnavailable("req-1");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
	});

	it("does not persist while transport is still open (invariant 5)", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		// Finalize reject before transport finished should not write a row.
		h.recorder.markUsageUnavailable("req-1");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
		// Once transport finishes, the waived flag means it persists right away.
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].usage).toBeUndefined();
	});
});

describe("RequestRecorder — late summary after grace persist", () => {
	it("patches usage via updateRequestUsage AND re-emits a dashboard event", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // persist without usage
		await h.flush();
		const emittedBefore = h.emitted.length;
		expect(emittedBefore).toBe(1);

		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();
		expect(h.dbOps.updateUsageCalls.length).toBe(1);
		expect(h.dbOps.updateUsageCalls[0].id).toBe("req-1");
		// Re-emitted with usage filled in.
		expect(h.emitted.length).toBe(2);
		expect(h.emitted[1].model).toBe("claude-opus-4-8");
		expect(h.emitted[1].costUsd).toBe(0.0123);
	});
});

describe("RequestRecorder — never finalize while transport open", () => {
	it("begin without finishTransport never writes a row until transport finishes", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
		// Even after the grace window — transport still open.
		h.timers.advance(1000);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
		// Once transport finishes, the grace timer elapses (SUMMARY_GRACE_MS=100)
		// and it persists usage-less (the inline finalize may never attach for a
		// partial stream).
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
	});
});

describe("RequestRecorder — sweep", () => {
	it("frees buffers on over-age active streams without persisting (no false fail)", async () => {
		const h = makeHarness({ RECORD_MAX_AGE_MS: 500 });
		h.recorder.begin(makeMeta({ isStream: true }));
		const before = h.recorder.getCapturedBytesPending();
		expect(before).toBeGreaterThan(0);

		h.timers.advance(600); // exceed age
		h.recorder.sweep();
		await h.flush();

		// Active stream: buffers freed, NOT persisted.
		expect(h.recorder.getCapturedBytesPending()).toBe(0);
		expect(h.dbOps.saveRequestCalls.length).toBe(0);

		// When it later finishes, it records normally (just no body).
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
	});

	it("finalizes finished-but-stuck records that exceed age", async () => {
		const h = makeHarness({ RECORD_MAX_AGE_MS: 500 });
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		// Stuck awaiting usage; do not let grace fire.
		h.timers.advance(600);
		h.recorder.sweep();
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].usage).toBeUndefined();
	});
});

describe("RequestRecorder — recordSynthetic", () => {
	it("writes an inspectable request/response payload, requested model, and event", async () => {
		const h = makeHarness();
		const responseBody = makeArrayBuffer(
			JSON.stringify({
				type: "error",
				error: { type: "overloaded_error", message: "Overloaded" },
			}),
		);
		h.recorder.recordSynthetic(
			makeMeta({
				requestId: "syn-1",
				accountId: null,
				authed: false,
				responseStatus: 529,
				requestedModel: "claude-haiku-4-5-20251001",
				synthetic: true,
				failureSource: "local_provider_cooldown",
			}),
			"error",
			"provider_overloaded",
			{ responseBody },
		);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		const row = h.dbOps.saveRequestCalls[0];
		expect(row.id).toBe("syn-1");
		expect(row.success).toBe(false);
		expect(row.usage).toBeUndefined();
		expect(row.requestedModel).toBe("claude-haiku-4-5-20251001");
		expect(h.dbOps.savePayloadCalls.length).toBe(1);
		const envelope = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			request: { body: string | null };
			response: { body: string | null };
			meta: Record<string, unknown>;
		};
		expect(
			JSON.parse(Buffer.from(envelope.request.body ?? "", "base64").toString()),
		).toEqual({ model: "claude" });
		expect(
			JSON.parse(
				Buffer.from(envelope.response.body ?? "", "base64").toString(),
			),
		).toMatchObject({ error: { type: "overloaded_error" } });
		expect(envelope.meta).toMatchObject({
			providerName: "anthropic",
			requestedModel: "claude-haiku-4-5-20251001",
			synthetic: true,
			failureSource: "local_provider_cooldown",
		});
		// Event emitted.
		expect(h.emitted.length).toBe(1);
		expect(h.emitted[0].id).toBe("syn-1");
		expect(h.emitted[0].statusCode).toBe(529);
		expect(h.emitted[0].errorMessage).toBe("provider_overloaded");
		expect(h.emitted[0].requestedModel).toBe("claude-haiku-4-5-20251001");
	});

	it("releases the incoming body once the envelope is serialized", async () => {
		const h = makeHarness();
		const meta = makeMeta({ requestId: "syn-release", responseStatus: 529 });
		h.recorder.recordSynthetic(meta, "error", "pool_exhausted", {
			responseBody: makeArrayBuffer('{"error":"exhausted"}'),
		});

		// Synthetic records never enter the live map, so nothing else can ever
		// release them: the queued job must not be holding the raw bodies.
		expect(meta.requestBody).toBeNull();
		await h.flush();
		const envelope = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			request: { body: string | null };
		};
		expect(
			JSON.parse(Buffer.from(envelope.request.body ?? "", "base64").toString()),
		).toEqual({ model: "claude" });
	});

	it("releases the incoming body when payload admission is refused", async () => {
		const h = makeHarness();
		h.writer.acceptPayload = false;
		const meta = makeMeta({ requestId: "syn-refused", responseStatus: 529 });
		h.recorder.recordSynthetic(meta, "error", "usage_throttled", {
			responseBody: makeArrayBuffer('{"error":"throttled"}'),
		});

		expect(meta.requestBody).toBeNull();
		await h.flush();
		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.dbOps.saveRequestCalls[0].errorMessage).toBe("usage_throttled");
		expect(h.dbOps.savePayloadCalls).toHaveLength(0);
	});

	it("keeps synthetic records metadata-only when payload storage is disabled", async () => {
		const h = makeHarness();
		h.storePayloads.value = false;
		h.recorder.recordSynthetic(
			makeMeta({ requestId: "syn-no-payload", responseStatus: 529 }),
			"error",
			"provider_overloaded",
			{ responseBody: makeArrayBuffer('{"error":"overloaded"}') },
		);
		await h.flush();
		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.dbOps.savePayloadCalls).toHaveLength(0);
	});

	it("writes routing for a synthetic row when routing is present", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			makeMeta({
				requestId: "syn-2",
				routing: {
					strategy: "ordered",
					decision: "exhausted",
					affinityScope: null,
					affinityKeyHash: null,
					selectedAccountId: null,
					previousAccountId: null,
					candidatesCount: 0,
					failoverReason: "pool_exhausted",
				},
			}),
			"error",
		);
		await h.flush();
		expect(h.writer.order).toEqual([
			"request",
			"routing",
			"headers",
			"payload",
		]);
	});
});

describe("RequestRecorder — recordClientClosedBeforeHead", () => {
	const clientClosedMeta = () =>
		makeMeta({
			requestId: "closed-1",
			accountId: "acct-codex",
			accountName: "Codex One",
			responseStatus: 499,
			providerName: "codex",
			requestedModel: "gpt-6-astra",
			failureSource: "client_closed_request",
			// The fake clock reads 1_000_000: a minute after arrival.
			timestamp: 940_000,
			failoverAttempts: 1,
		});

	it("writes a row with no outcome and no usage, so no model", async () => {
		const h = makeHarness();
		h.recorder.recordClientClosedBeforeHead(clientClosedMeta(), {
			responseBody: makeArrayBuffer('{"error":"closed"}'),
		});
		await h.flush();
		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		const row = h.dbOps.saveRequestCalls[0];
		expect(row).toMatchObject({
			id: "closed-1",
			accountUsed: "acct-codex",
			statusCode: 499,
			success: null,
			errorMessage: "client_closed_request",
			failoverAttempts: 1,
			requestedModel: "gpt-6-astra",
			usageSource: "none",
		});
		// The row's model comes only from usage, so it is stored NULL.
		expect(row.usage).toBeUndefined();
		// Arrival to departure: the wait the client gave up on.
		expect(row.responseTime).toBe(60_000);
		// The row is a real upstream attempt, not a local rejection.
		const envelope = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			meta: Record<string, unknown>;
		};
		expect(envelope.meta.success).toBe(false);
		expect(envelope.meta.synthetic).toBeUndefined();
		expect(envelope.meta.failureSource).toBe("client_closed_request");
	});

	it("keeps the live event's success a boolean", async () => {
		const h = makeHarness();
		h.recorder.recordClientClosedBeforeHead(clientClosedMeta());
		await h.flush();
		expect(h.emitted).toHaveLength(1);
		expect(h.emitted[0]).toMatchObject({
			id: "closed-1",
			success: false,
			statusCode: 499,
			errorMessage: "client_closed_request",
		});
		expect(h.emitted[0].model).toBeUndefined();
	});

	it("dates its routing row at the arrival", async () => {
		// Routing reads bound by created_at find the request row in the same
		// range because that row is stamped later, when it is written.
		const h = makeHarness();
		h.recorder.recordClientClosedBeforeHead({
			...clientClosedMeta(),
			routing: {
				strategy: "session",
				decision: "affinity_hit",
				affinityScope: "codex_thread",
				affinityKeyHash: "h-abort",
				selectedAccountId: "acct-codex",
				previousAccountId: null,
				candidatesCount: 2,
				failoverReason: null,
			},
		});
		await h.flush();
		expect(h.dbOps.saveRoutingCalls).toHaveLength(1);
		expect(h.dbOps.saveRoutingCalls[0]).toMatchObject({
			requestId: "closed-1",
			createdAt: 940_000,
		});
	});

	it("fires no account side effects", async () => {
		const h = makeHarness();
		h.recorder.recordClientClosedBeforeHead(clientClosedMeta());
		await h.flush();
		expect(h.dbOps.updateAccountUsageCalls).toEqual([]);
		expect(h.dbOps.pauseCalls).toEqual([]);
	});
});

describe("RequestRecorder — reasoningEffort threading", () => {
	it("persists meta.reasoningEffort into the row and the dashboard event", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ reasoningEffort: "thinking:4096" }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].reasoningEffort).toBe("thinking:4096");
		expect(h.emitted.length).toBe(1);
		expect(h.emitted[0].reasoningEffort).toBe("thinking:4096");
	});

	it("persists reasoningEffort for synthetic rows", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			makeMeta({
				requestId: "syn-re",
				responseStatus: 529,
				requestBody: null,
				reasoningEffort: "high",
			}),
			"error",
		);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].reasoningEffort).toBe("high");
		expect(h.emitted[0].reasoningEffort).toBe("high");
	});

	it("omits reasoningEffort from the event when null", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].reasoningEffort).toBeNull();
		expect(h.emitted[0].reasoningEffort).toBeUndefined();
	});
});

describe("RequestRecorder — attachmentChars threading", () => {
	function makeComposition(
		overrides: Partial<ContextComposition> = {},
	): ContextComposition {
		return {
			systemChars: 100,
			toolsChars: 0,
			toolCount: 0,
			messagesChars: 500,
			messageCount: 2,
			toolResultChars: 0,
			largestToolResultChars: 0,
			largestToolName: null,
			imageCount: 1,
			imagePayloadChars: 0,
			documentPayloadChars: 0,
			...overrides,
		};
	}

	it("sums image and document payload chars into the dashboard event", async () => {
		// The Requests page live-tails via SSE, so a chip fed only by the REST
		// list handler would be missing from every fresh row until a reload.
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				contextComposition: makeComposition({
					imagePayloadChars: 90_000,
					documentPayloadChars: 1_500,
				}),
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.emitted.length).toBe(1);
		expect(h.emitted[0].attachmentChars).toBe(91_500);
	});

	it("omits attachmentChars when the composition is absent or carries no attachments", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		h.recorder.begin(
			makeMeta({ requestId: "req-2", contextComposition: makeComposition() }),
		);
		h.recorder.attachUsageSummary("req-2", makeSummary({ requestId: "req-2" }));
		h.recorder.finishTransport("req-2", "success");
		await h.flush();

		expect(h.emitted.length).toBe(2);
		expect(h.emitted[0].attachmentChars).toBeUndefined();
		expect(h.emitted[1].attachmentChars).toBeUndefined();
	});
});

describe("RequestRecorder — projectAttributionSource threading", () => {
	it("persists the source into the row, the event and the payload envelope", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				project: "clankermux",
				projectAttributionSource: "session_inherited",
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].project).toBe("clankermux");
		expect(h.dbOps.saveRequestCalls[0].projectAttributionSource).toBe(
			"session_inherited",
		);
		expect(h.emitted[0].projectAttributionSource).toBe("session_inherited");
		expect(h.dbOps.savePayloadCalls.length).toBe(1);
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			meta: Record<string, unknown>;
		};
		expect(env.meta.projectAttributionSource).toBe("session_inherited");
	});

	it("records an ambiguous session even though its project is null", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				project: null,
				projectAttributionSource: "session_ambiguous",
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].project).toBeNull();
		expect(h.dbOps.saveRequestCalls[0].projectAttributionSource).toBe(
			"session_ambiguous",
		);
		expect(h.emitted[0].project).toBeUndefined();
		expect(h.emitted[0].projectAttributionSource).toBe("session_ambiguous");
	});

	it("persists the source for locally produced synthetic rows", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			makeMeta({
				requestId: "syn-proj",
				responseStatus: 529,
				project: "clankermux",
				projectAttributionSource: "codex_cwd",
			}),
			"error",
			"provider_overloaded",
		);
		await h.flush();

		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].projectAttributionSource).toBe(
			"codex_cwd",
		);
		expect(h.emitted[0].projectAttributionSource).toBe("codex_cwd");
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			meta: Record<string, unknown>;
		};
		expect(env.meta.projectAttributionSource).toBe("codex_cwd");
	});

	it("leaves the source absent when the request was never eligible", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ path: "/v1/responses" }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].projectAttributionSource).toBeNull();
		expect(h.emitted[0].projectAttributionSource).toBeUndefined();
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json) as {
			meta: Record<string, unknown>;
		};
		expect(env.meta.projectAttributionSource).toBeUndefined();
	});
});

describe("RequestRecorder — cache-measurement threading", () => {
	it("persists sessionKey and cachePrefixHashes from the meta", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				sessionKey: "anon:11111111-2222-3333-4444-555555555555",
				cachePrefixHashes: {
					v: 3,
					bp: ["aaaaaaaaaaaaaaaa"],
					n: 2,
					tail: ["bbbbbbbbbbbbbbbb", "cccccccccccccccc"],
				},
			}),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const call = h.dbOps.saveRequestCalls[0];
		expect(call.sessionKey).toBe("anon:11111111-2222-3333-4444-555555555555");
		expect(call.cachePrefixHashes).toEqual({
			v: 3,
			bp: ["aaaaaaaaaaaaaaaa"],
			n: 2,
			tail: ["bbbbbbbbbbbbbbbb", "cccccccccccccccc"],
		});
	});

	it("writes null when the meta omits both fields", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].sessionKey).toBeNull();
		expect(h.dbOps.saveRequestCalls[0].cachePrefixHashes).toBeNull();
	});
});

describe("RequestRecorder — dedupe", () => {
	it("persists at most once per requestId", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);

		// Re-finish / re-attach must not write a second row.
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
	});

	it("ignores chunks/usage for unknown request ids", async () => {
		const h = makeHarness();
		// No begin() — should be a no-op, not a throw.
		h.recorder.captureResponseChunk("ghost", new Uint8Array([1, 2, 3]));
		h.recorder.attachUsageSummary("ghost", makeSummary({ requestId: "ghost" }));
		h.recorder.finishTransport("ghost", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
	});
});

describe("RequestRecorder — payload envelope shape", () => {
	it("reproduces the worker JSON envelope byte-for-byte structure", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				requestId: "env-1",
				accountId: "acct-9",
				isStream: false,
				retryAttempt: 2,
				project: "myproj",
				requestHeaders: { "x-test": "1" },
				responseHeaders: { "content-type": "application/json" },
				responseStatus: 201,
				requestBody: makeArrayBuffer('{"hello":"world"}'),
			}),
		);
		h.recorder.captureResponseChunk(
			"env-1",
			new TextEncoder().encode('{"resp":1}'),
		);
		h.recorder.attachUsageSummary("env-1", makeSummary({ requestId: "env-1" }));
		h.recorder.finishTransport("env-1", "success");
		await h.flush();

		expect(h.dbOps.savePayloadCalls.length).toBe(1);
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json);
		// Top-level keys match worker.ts:874-892.
		expect(Object.keys(env).sort()).toEqual(["meta", "request", "response"]);
		expect(env.request.headers).toEqual({ "x-test": "1" });
		expect(Buffer.from(env.request.body, "base64").toString("utf-8")).toBe(
			'{"hello":"world"}',
		);
		expect(env.response.status).toBe(201);
		expect(env.response.headers).toEqual({
			"content-type": "application/json",
		});
		expect(Buffer.from(env.response.body, "base64").toString("utf-8")).toBe(
			'{"resp":1}',
		);
		expect(env.meta.accountId).toBe("acct-9");
		expect(env.meta.timestamp).toBe(1_700_000_000_000);
		expect(env.meta.success).toBe(true);
		expect(env.meta.isStream).toBe(false);
		expect(env.meta.retry).toBe(2);
		expect(env.meta.project).toBe("myproj");
	});

	it("uses NO_ACCOUNT_ID in the envelope meta when accountId is null", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({ requestId: "env-2", accountId: null, authed: false }),
		);
		h.recorder.attachUsageSummary("env-2", makeSummary({ requestId: "env-2" }));
		h.recorder.finishTransport("env-2", "success");
		await h.flush();
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json);
		expect(env.meta.accountId).toBe(NO_ACCOUNT_ID);
	});
});

describe("RequestRecorder — response body cap", () => {
	it("caps stored response body at MAX_RESPONSE_BODY_BYTES", async () => {
		const h = makeHarness({ MAX_RESPONSE_BODY_BYTES: 16 });
		h.recorder.begin(makeMeta({ isStream: true, requestBody: null }));
		// Two chunks totalling > 16 bytes.
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode("0123456789"),
		);
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode("ABCDEFGHIJ"),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		const env = JSON.parse(h.dbOps.savePayloadCalls[0].json);
		const decoded = Buffer.from(env.response.body, "base64");
		expect(decoded.length).toBe(16);
		expect(decoded.toString("utf-8")).toBe("0123456789ABCDEF");
	});
});

describe("RequestRecorder — patch TTL anchored to persistedAt (long streams)", () => {
	it("keeps the patch record alive past createdAt+TTL when it persists late, then patches", async () => {
		// PATCH_RECORD_TTL_MS=5000, SUMMARY_GRACE_MS=100. A long stream is begun
		// far in the past; it only finishes/persists much later. If the sweep
		// anchored the patch TTL to createdAt, the record would be dropped the
		// instant it persists — defeating a late summary. Anchoring to persistedAt
		// keeps it patchable.
		const h = makeHarness();
		// begin() stamps createdAt from the injected clock.
		h.recorder.begin(makeMeta());

		// Advance well past createdAt + PATCH_RECORD_TTL_MS (5000) — simulate a
		// 30-min-style stream. The record is still open (no transport), so it is
		// untouched by sweep's patch branch and not yet persisted.
		h.timers.advance(20_000);

		// Now the transport finishes; with no usage it persists via the grace
		// timeout. persistedAt is stamped at this (late) clock value.
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace elapses → persist without usage
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].usage).toBeUndefined();

		// Advance past createdAt + TTL (already long past) but WITHIN persistedAt +
		// TTL, then sweep. The patch record must survive (persistedAt anchor).
		h.timers.advance(2_000);
		h.recorder.sweep();
		await h.flush();
		expect(h.recorder.getRecordCount()).toBe(1);

		// A late summary still patches: updateRequestUsage + a re-emit.
		const emittedBefore = h.emitted.length;
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();
		expect(h.dbOps.updateUsageCalls.length).toBe(1);
		expect(h.dbOps.updateUsageCalls[0].id).toBe("req-1");
		expect(h.emitted.length).toBe(emittedBefore + 1);
		expect(h.emitted[h.emitted.length - 1].model).toBe("claude-opus-4-8");
	});

	it("drops the patch record once persistedAt+TTL elapses", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persist without usage, persistedAt stamped
		await h.flush();
		expect(h.recorder.getRecordCount()).toBe(1);

		// Advance past persistedAt + PATCH_RECORD_TTL_MS (5000) and sweep.
		h.timers.advance(6_000);
		h.recorder.sweep();
		expect(h.recorder.getRecordCount()).toBe(0);
	});
});

describe("RequestRecorder — record-cap eviction preserves live request rows", () => {
	it("never loses a still-streaming request's row when over MAX_RECORDS", async () => {
		const MAX = 5;
		const h = makeHarness({ MAX_RECORDS: MAX });
		const total = MAX + 4; // push well over the soft cap, all streaming

		for (let i = 0; i < total; i++) {
			h.recorder.begin(
				makeMeta({
					requestId: `s-${i}`,
					isStream: true,
					requestBody: makeArrayBuffer("x".repeat(50)),
				}),
			);
		}

		// Cap pressure must NOT have deleted any live record (else its row is lost).
		expect(h.recorder.getRecordCount()).toBe(total);
		// Buffers of the excess in-flight records were freed → no budget charge
		// remains for at least the evicted ones (pending stays bounded).
		expect(h.recorder.getCapturedBytesPending()).toBeLessThanOrEqual(1_000_000);

		// Each request still persists at its own finishTransport (row preserved).
		for (let i = 0; i < total; i++) {
			h.recorder.finishTransport(`s-${i}`, "success");
			h.timers.advance(150); // grace → persist without usage
		}
		await h.flush();

		for (let i = 0; i < total; i++) {
			expect(
				h.dbOps.saveRequestCalls.find((c) => c.id === `s-${i}`),
			).toBeDefined();
		}
		expect(h.dbOps.saveRequestCalls.length).toBe(total);
	});
});

describe("RequestRecorder — synthetic error reason", () => {
	it("threads the specific error reason into saveRequest's errorMessage", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			makeMeta({
				requestId: "syn-err",
				responseStatus: 529,
				requestBody: null,
			}),
			"error",
			"provider_overloaded",
		);
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].errorMessage).toBe(
			"provider_overloaded",
		);
	});

	it("falls back to a generic reason when none is supplied", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			makeMeta({ requestId: "syn-fb", responseStatus: 503, requestBody: null }),
			"error",
		);
		await h.flush();
		// No outcome-string for a generic "error" beyond "stream error"; either the
		// outcome-derived string or "synthetic" is acceptable, but never null.
		expect(h.dbOps.saveRequestCalls[0].errorMessage).toBeTruthy();
	});
});

describe("RequestRecorder — dashboard event carries the error message", () => {
	it("persists a parsed HTTP 200 SSE overload as an error with requested-model attribution", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				requestId: "req-midstream-overload",
				responseStatus: 200,
				isStream: true,
				requestedModel: "claude-haiku-4-5-20251001",
			}),
		);
		h.recorder.captureResponseChunk(
			"req-midstream-overload",
			new TextEncoder().encode(
				'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
			),
		);
		h.recorder.attachUsageSummary("req-midstream-overload", {
			requestId: "req-midstream-overload",
			usage: {},
		});
		h.recorder.finishTransport(
			"req-midstream-overload",
			"error",
			"overloaded_error",
		);
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0]).toMatchObject({
			success: false,
			errorMessage: "200 overloaded_error: Overloaded",
			requestedModel: "claude-haiku-4-5-20251001",
			usage: undefined,
		});
		expect(h.emitted[0]).toMatchObject({
			statusCode: 200,
			success: false,
			errorMessage: "200 overloaded_error: Overloaded",
			requestedModel: "claude-haiku-4-5-20251001",
		});
	});

	it("populates errorMessage on the emitted event for a disconnect terminal", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		h.recorder.finishTransport("req-1", "disconnect");
		h.timers.advance(150); // grace → persist (no usage)
		await h.flush();
		expect(h.emitted.length).toBe(1);
		expect(h.emitted[0].success).toBe(false);
		expect(h.emitted[0].errorMessage).toBe("client disconnected");
	});

	it("populates errorMessage on the emitted event for a stream error", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		h.recorder.finishTransport("req-1", "error");
		h.timers.advance(150);
		await h.flush();
		expect(h.emitted[0].errorMessage).toBe("stream error");
	});

	it("leaves errorMessage null on a successful terminal", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.emitted[0].errorMessage).toBeNull();
	});
});

describe("RequestRecorder — enriched upstream error message", () => {
	it("surfaces the captured upstream error in BOTH the DB row and the event", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true, responseStatus: 400 }));
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode(
				'{"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.130: thinking blocks cannot be modified"}}',
			),
		);
		h.recorder.finishTransport("req-1", "error");
		h.timers.advance(150); // grace → persist (no usage)
		await h.flush();

		const expected =
			"400 invalid_request_error: messages.3.content.130: thinking blocks cannot be modified";
		// Persisted DB row carries the enriched message.
		expect(h.dbOps.saveRequestCalls.length).toBe(1);
		expect(h.dbOps.saveRequestCalls[0].errorMessage).toBe(expected);
		// Live dashboard event carries the same enriched message.
		expect(h.emitted.length).toBe(1);
		expect(h.emitted[0].errorMessage).toBe(expected);
	});

	it("falls back to the generic label when no response body was captured", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true, responseStatus: 500 }));
		// No captureResponseChunk — nothing to parse.
		h.recorder.finishTransport("req-1", "error");
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].errorMessage).toBe("stream error");
		expect(h.emitted[0].errorMessage).toBe("stream error");
	});

	it("falls back to the generic label when the body has no recognizable error", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true, responseStatus: 502 }));
		h.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode("<html>502</html>"),
		);
		h.recorder.finishTransport("req-1", "error");
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].errorMessage).toBe("stream error");
		expect(h.emitted[0].errorMessage).toBe("stream error");
	});

	it("leaves disconnect/timeout labels unchanged even with a captured body", async () => {
		const hDisc = makeHarness();
		hDisc.recorder.begin(makeMeta({ isStream: true, responseStatus: 200 }));
		hDisc.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode('{"partial":"data"}'),
		);
		hDisc.recorder.finishTransport("req-1", "disconnect");
		hDisc.timers.advance(150);
		await hDisc.flush();
		expect(hDisc.dbOps.saveRequestCalls[0].errorMessage).toBe(
			"client disconnected",
		);
		expect(hDisc.emitted[0].errorMessage).toBe("client disconnected");

		const hTo = makeHarness();
		hTo.recorder.begin(makeMeta({ isStream: true, responseStatus: 200 }));
		hTo.recorder.captureResponseChunk(
			"req-1",
			new TextEncoder().encode('{"partial":"data"}'),
		);
		hTo.recorder.finishTransport("req-1", "timeout");
		hTo.timers.advance(150);
		await hTo.flush();
		expect(hTo.dbOps.saveRequestCalls[0].errorMessage).toBe(
			"request timed out",
		);
		expect(hTo.emitted[0].errorMessage).toBe("request timed out");
	});
});

describe("RequestRecorder — dispose", () => {
	it("clears internal timers and drops all records", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ isStream: true }));
		h.recorder.dispose();
		// After dispose a late finish is a no-op (record gone).
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls.length).toBe(0);
	});

	// A graceful shutdown disposes in REVERSE registration order and the
	// recorder registers after the async writer, so a settlement enqueued from
	// dispose() still drains. Clearing the map without one strands every
	// recoverable row at usage_source NULL permanently — the sweep that would
	// have settled them never runs again.
	it("settles the recoverable rows it is still holding", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usageSource).toBeNull();
		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);

		h.recorder.dispose();
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "req-1", usageSource: "none" },
		]);
	});
});

describe("RequestRecorder — payload ordering and reservation", () => {
	it("publishes the payload only after the request row committed", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		// Same job, strict order: the request row is written first, the payload
		// is published afterwards — never the other way round.
		expect(h.writer.order).toEqual(["request", "headers", "payload"]);
		expect(h.writer.published).toHaveLength(1);
		expect(h.writer.outstandingReservations).toBe(0);
	});

	it("reserves capacity BEFORE the metadata job is enqueued", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		// Nothing has drained yet, but the reservation is already taken.
		expect(h.writer.reserveCalls).toHaveLength(1);
		expect(h.writer.outstandingReservations).toBe(1);
		await h.flush();
		expect(h.writer.outstandingReservations).toBe(0);
	});

	it("reserves the exact frame size, large headers included", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({ requestHeaders: { "x-large": "語".repeat(20_000) } }),
		);
		h.recorder.captureResponseChunk("req-1", new TextEncoder().encode("resp"));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.writer.reserveCalls[0]).toBeGreaterThan(60_000);
		expect(h.writer.published[0]?.payloadBytes).toBe(h.writer.reserveCalls[0]);
		expect(h.writer.outstandingReservations).toBe(0);
	});

	it("builds no frame and counts a drop when the reservation is refused", async () => {
		const build = spyOn(payloadFrame, "buildPayloadFrame");
		try {
			// Control: an admitted request goes through the spy, so a zero count
			// below means the frame was skipped, not that the spy missed it.
			const admitted = makeHarness();
			admitted.recorder.begin(makeMeta());
			admitted.recorder.attachUsageSummary("req-1", makeSummary());
			admitted.recorder.finishTransport("req-1", "success");
			await admitted.flush();
			expect(build).toHaveBeenCalledTimes(1);
			build.mockClear();

			const h = makeHarness();
			h.writer.acceptPayload = false;
			h.recorder.begin(makeMeta());
			h.recorder.attachUsageSummary("req-1", makeSummary());
			h.recorder.finishTransport("req-1", "success");
			await h.flush();

			expect(build).not.toHaveBeenCalled();
			expect(h.writer.recordedDrops).toEqual(h.writer.reserveCalls);
			expect(h.writer.published).toHaveLength(0);
			expect(h.writer.outstandingReservations).toBe(0);
		} finally {
			build.mockRestore();
		}
	});

	it("saves the request row and counts a drop when the skeleton cannot be serialized", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				requestHeaders: { "x-test-bigint": 1n } as unknown as Record<
					string,
					string
				>,
			}),
		);
		h.recorder.captureResponseChunk("req-1", new TextEncoder().encode("resp"));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.writer.reserveCalls).toHaveLength(0);
		// The default meta's request body plus the 4-byte response.
		expect(h.writer.recordedDrops).toEqual([
			Buffer.byteLength('{"model":"claude"}') + 4,
		]);
		expect(h.writer.published).toHaveLength(0);
		expect(h.writer.outstandingReservations).toBe(0);
	});

	it("releases the reservation and counts a drop when framing throws", async () => {
		const build = spyOn(payloadFrame, "buildPayloadFrame").mockImplementation(
			() => {
				throw new Error("frame failed");
			},
		);
		try {
			const h = makeHarness();
			h.recorder.begin(makeMeta());
			h.recorder.attachUsageSummary("req-1", makeSummary());
			h.recorder.finishTransport("req-1", "success");
			await h.flush();

			expect(build).toHaveBeenCalledTimes(1);
			expect(h.writer.reserveCalls).toHaveLength(1);
			expect(h.writer.recordedDrops).toEqual(h.writer.reserveCalls);
			expect(h.dbOps.saveRequestCalls).toHaveLength(1);
			expect(h.writer.published).toHaveLength(0);
			expect(h.writer.outstandingReservations).toBe(0);
		} finally {
			build.mockRestore();
		}
	});

	it("publishes nothing and releases the reservation when saveRequest fails", async () => {
		const h = makeHarness();
		h.dbOps.failSaveRequest = true;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls).toHaveLength(0);
		expect(h.writer.published).toHaveLength(0);
		expect(h.dbOps.encodeCalls).toHaveLength(0);
		// Reservation released exactly once, and the drop is counted.
		expect(h.writer.outstandingReservations).toBe(0);
		expect(h.writer.recordedDrops).toHaveLength(1);
	});

	it("still publishes when only the optional routing write fails", async () => {
		const h = makeHarness();
		h.dbOps.failRouting = true;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.writer.published).toHaveLength(1);
		expect(h.writer.outstandingReservations).toBe(0);
	});

	it("releases the reservation when encoding fails", async () => {
		const h = makeHarness();
		h.dbOps.failEncode = true;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.writer.published).toHaveLength(0);
		expect(h.writer.outstandingReservations).toBe(0);
		expect(h.writer.recordedDrops).toHaveLength(1);
	});

	it("releases the reservation when the metadata enqueue is rejected", async () => {
		const h = makeHarness();
		h.writer.acceptMetadata = false;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.droppedMetadata.count).toBe(1);
		expect(h.writer.published).toHaveLength(0);
		expect(h.writer.outstandingReservations).toBe(0);
		expect(h.writer.recordedDrops).toHaveLength(1);
	});

	it("consumes the reservation exactly once when publication is rejected", async () => {
		const h = makeHarness();
		h.writer.rejectPublish = true;
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.writer.published).toHaveLength(0);
		expect(h.writer.outstandingReservations).toBe(0);
		// The publish path counted the drop; the recorder must not double-count.
		expect(h.writer.recordedDrops).toHaveLength(1);
		// Releasing an already-consumed reservation is a no-op.
		const reservation = h.writer.reservations[0];
		reservation.release();
		expect(h.writer.outstandingReservations).toBe(0);
	});

	it("under a metadata backlog no payload can precede its request row", async () => {
		const h = makeHarness();
		for (let i = 0; i < 5; i++) {
			const id = `req-${i}`;
			h.recorder.begin(makeMeta({ requestId: id }));
			h.recorder.attachUsageSummary(id, makeSummary({ requestId: id }));
			h.recorder.finishTransport(id, "success");
		}
		await h.flush();

		// Every "payload" entry is preceded by its own "request" entry: the pair
		// lives in ONE queued job, so a backlog cannot reorder them.
		const order = h.writer.order;
		expect(order.filter((k) => k === "payload")).toHaveLength(5);
		for (let i = 0; i < order.length; i++) {
			if (order[i] !== "payload") continue;
			expect(order.slice(0, i).filter((k) => k === "request").length).toBe(
				order.slice(0, i).filter((k) => k === "payload").length + 1,
			);
		}
	});
});

describe("RequestRecorder — usage_finalized_at", () => {
	it("stamps the recorder's clock when a usable summary arrives", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		const stampedAt = h.timers.current;
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBe(stampedAt);
	});

	it("uses the injected clock, not the wall clock", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.timers.advance(37);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		// The FakeTimers clock starts at 1_000_000 — a Date.now() stamp would be
		// thirteen digits and could never equal this.
		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBe(1_000_037);
	});

	it("keeps the FIRST stamp when a second usable summary arrives", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.timers.advance(500);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBe(1_000_000);
	});

	it("is null when usage was waived", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.recorder.markUsageUnavailable("req-1");
		await h.flush();

		expect(h.dbOps.saveRequestCalls).toHaveLength(1);
		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBeNull();
	});

	it("is null when the summary carried no model or reported cost", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		// This summary carries neither a model nor a reported charge, so it is
		// dropped; no token vector became known and no stamp is justified.
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({
				usage: {
					model: undefined as unknown as string,
					inputTokens: 100,
					outputTokens: 50,
					cacheReadInputTokens: 10,
					cacheCreationInputTokens: 5,
					totalTokens: 165,
					costUsd: 0.0123,
				},
			}),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usage).toBeUndefined();
		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBeNull();
	});

	it("carries the stamp on a LATE patch, so the persisted NULL is filled in", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		// Grace elapses with no usage → the row persists without a stamp.
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBeNull();

		const lateAt = h.timers.current;
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();

		expect(h.dbOps.updateUsageCalls).toHaveLength(1);
		expect(h.dbOps.updateUsageCalls[0].usageFinalizedAt).toBe(lateAt);
	});
});

describe("RequestRecorder — refusal and fallback-credit marks", () => {
	it("writes all four columns on the pre-persistence path", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				fallbackCreditClaimed: true,
				fallbackFromModel: "claude-fable-5-1",
			}),
		);
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ stopReason: "refusal", refusalCategory: "cyber" }),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const call = h.dbOps.saveRequestCalls[0];
		expect(call.stopReason).toBe("refusal");
		expect(call.refusalCategory).toBe("cyber");
		expect(call.fallbackCreditClaimed).toBe(true);
		expect(call.fallbackFromModel).toBe("claude-fable-5-1");
	});

	it("leaves the response columns unset when the provider reported no stop reason", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const call = h.dbOps.saveRequestCalls[0];
		expect(call.stopReason).toBeUndefined();
		expect(call.refusalCategory).toBeUndefined();
	});

	it("carries the stop reason on a LATE patch of an already-persisted row", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ fallbackCreditClaimed: true }));
		h.recorder.finishTransport("req-1", "success");
		// Grace elapses with no usage → the row persists with NULL stop columns.
		h.timers.advance(150);
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].stopReason).toBeUndefined();
		expect(h.dbOps.saveRequestCalls[0].fallbackCreditClaimed).toBe(true);

		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ stopReason: "refusal", refusalCategory: "unknown" }),
		);
		await h.flush();

		expect(h.dbOps.updateUsageCalls).toHaveLength(1);
		expect(h.dbOps.updateUsageCalls[0].response).toEqual({
			stopReason: "refusal",
			refusalCategory: "unknown",
		});
	});

	it("carries all four marks on the live summary event", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({
				fallbackCreditClaimed: true,
				fallbackFromModel: "claude-fable-5-1",
			}),
		);
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ stopReason: "refusal", refusalCategory: "cyber" }),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const event = h.emitted.at(-1);
		expect(event?.stopReason).toBe("refusal");
		expect(event?.refusalCategory).toBe("cyber");
		expect(event?.fallbackCreditClaimed).toBe(true);
		expect(event?.fallbackFromModel).toBe("claude-fable-5-1");
	});
});

describe("RequestRecorder — SDK bridge inner calls", () => {
	it("names the turn on the live summary event, so the row can link to it", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta({ sdkBridgeTurnId: "turn-1" }));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.emitted).not.toHaveLength(0);
		expect(h.emitted.at(-1)?.sdkBridgeTurnId).toBe("turn-1");

		const plain = makeHarness();
		plain.recorder.begin(makeMeta());
		plain.recorder.attachUsageSummary("req-1", makeSummary());
		plain.recorder.finishTransport("req-1", "success");
		await plain.flush();
		expect(plain.emitted).not.toHaveLength(0);
		expect(plain.emitted.at(-1)?.sdkBridgeTurnId).toBeUndefined();
	});

	it("persists the leg the call was admitted under, and no leg for any other row", async () => {
		const h = makeHarness();
		h.recorder.begin(
			makeMeta({ sdkBridgeTurnId: "turn-1", sdkBridgeLegId: "leg-1" }),
		);
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(
			h.dbOps.saveRequestCalls.map((c) => c.sdkBridgeLegId),
		).not.toHaveLength(0);
		for (const call of h.dbOps.saveRequestCalls)
			expect(call.sdkBridgeLegId).toBe("leg-1");

		const plain = makeHarness();
		plain.recorder.begin(makeMeta());
		plain.recorder.attachUsageSummary("req-1", makeSummary());
		plain.recorder.finishTransport("req-1", "success");
		await plain.flush();
		for (const call of plain.dbOps.saveRequestCalls)
			expect(call.sdkBridgeLegId ?? null).toBeNull();
	});
});

describe("RequestRecorder — cost provenance", () => {
	it("persists and emits a reported zero without a model or a token-observation timestamp", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({
				usage: {
					costUsd: 0,
					estimatedCostUsd: 0.02,
					costSource: "reported",
					costIsByok: false,
				},
			}),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usage).toMatchObject({
			costUsd: 0,
			estimatedCostUsd: 0.02,
			costSource: "reported",
			costIsByok: false,
		});
		expect(h.dbOps.saveRequestCalls[0].usageFinalizedAt).toBeNull();
		expect(h.emitted.at(-1)).toMatchObject({
			costUsd: 0,
			estimatedCostUsd: 0.02,
			costSource: "reported",
			costIsByok: false,
		});
	});
});

describe("RequestRecorder gateway hints", () => {
	for (const failed of [false, true]) {
		it(`persists and emits hints with payload storage disabled (failed=${failed})`, async () => {
			const h = makeHarness();
			h.storePayloads.value = false;
			const saved = spyOn(h.dbOps, "saveRequest");
			h.recorder.begin(
				makeMeta({
					responseStatus: failed ? 429 : 200,
					requestHeaders: {
						"x-claude-code-request-class": "primary",
						"x-claude-code-agent-type": "explore",
						"x-claude-code-prev-tool-durations": "[42]",
						"x-claude-code-compaction": "false",
						"x-claude-code-context-compacted": "true",
						"x-claude-code-prompt-id": "prm_0a1b2c",
					},
				}),
			);
			h.recorder.attachUsageSummary("req-1", makeSummary());
			h.recorder.finishTransport("req-1", failed ? "error" : "success");
			await h.flush();
			const expected = {
				gatewayHintRequestClass: "primary",
				gatewayHintAgentType: "explore",
				gatewayHintPrevToolDurations: "[42]",
				gatewayHintCompaction: "false",
				gatewayHintContextCompacted: "true",
				gatewayHintPromptId: "prm_0a1b2c",
			};
			expect(saved.mock.calls[0]?.[0]).toMatchObject(expected);
			expect(h.emitted[0]).toMatchObject(expected);
			expect(h.dbOps.savePayloadCalls).toHaveLength(0);
			h.recorder.dispose();
		});
	}
});

it("keeps gateway hints on the late-usage summary", async () => {
	const h = makeHarness();
	h.storePayloads.value = false;
	h.recorder.begin(
		makeMeta({ requestHeaders: { "x-claude-code-agent-type": "explore" } }),
	);
	h.recorder.finishTransport("req-1", "success");
	h.timers.advance(101);
	await h.flush();
	expect(h.emitted[0]?.gatewayHintAgentType).toBe("explore");
	h.recorder.attachUsageSummary("req-1", makeSummary());
	await h.flush();
	expect(h.emitted).toHaveLength(2);
	expect(h.emitted[1]?.gatewayHintAgentType).toBe("explore");
	h.recorder.dispose();
});

it("emits gateway hints for a synthetic rejection without payload storage", async () => {
	const h = makeHarness();
	h.storePayloads.value = false;
	const saved = spyOn(h.dbOps, "saveRequest");
	h.recorder.recordSynthetic(
		makeMeta({
			responseStatus: 503,
			requestHeaders: { "x-claude-code-compaction": "false" },
		}),
		"error",
		"pool exhausted",
	);
	await h.flush();
	expect(saved.mock.calls[0]?.[0]).toMatchObject({
		gatewayHintCompaction: "false",
	});
	expect(h.emitted[0]?.gatewayHintCompaction).toBe("false");
	expect(h.dbOps.savePayloadCalls).toHaveLength(0);
	h.recorder.dispose();
});

describe("RequestRecorder — correlation_tag", () => {
	const MAX_TAG = "a".repeat(128);

	function metaWithTag(tag: string): RecordMeta {
		return makeMeta({
			requestHeaders: {
				"content-type": "application/json",
				[CORRELATION_TAG_HEADER]: tag,
			},
		});
	}

	it("round-trips a 128-byte all-printable tag into the row", async () => {
		const h = makeHarness();
		h.recorder.begin(metaWithTag(MAX_TAG));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].correlationTag).toBe(MAX_TAG);
	});

	it("stores NULL when the request carried no tag", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].correlationTag).toBeNull();
	});

	// Each of these has an obvious repair available, and a repaired tag would
	// come back matched to some other request. The row must carry NULL — and the
	// request itself must be entirely unaffected, because a metadata header may
	// never cost a paid model call.
	const REJECTED: Array<[string, string]> = [
		["a 129-byte tag", `${MAX_TAG}a`],
		["a tag containing TAB", "run\t42"],
		["a tag containing DEL", "run\x7f42"],
		["an empty tag", ""],
	];
	for (const [label, tag] of REJECTED) {
		it(`stores NULL for ${label} and still records the request`, async () => {
			const h = makeHarness();
			h.recorder.begin(metaWithTag(tag));
			h.recorder.attachUsageSummary("req-1", makeSummary());
			h.recorder.finishTransport("req-1", "success");
			await h.flush();

			expect(h.dbOps.saveRequestCalls).toHaveLength(1);
			const call = h.dbOps.saveRequestCalls[0];
			expect(call.correlationTag).toBeNull();
			// The rest of the row is exactly what an untagged request writes.
			expect(call.id).toBe("req-1");
			expect(call.success).toBe(true);
			expect(call.usage).toMatchObject({ model: "claude-opus-4-8" });
			expect(h.dbOps.savePayloadCalls).toHaveLength(1);
			expect(h.emitted).toHaveLength(1);
		});
	}

	it("stores the tag on a synthetic terminal", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			metaWithTag("run-42"),
			"error",
			"pool_exhausted",
		);
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].correlationTag).toBe("run-42");
	});
});

describe("RequestRecorder — voice_session_id", () => {
	function metaWithVoiceSession(value: string): RecordMeta {
		return makeMeta({
			requestHeaders: {
				"content-type": "application/json",
				[VOICE_SESSION_HEADER]: value,
			},
		});
	}

	it("stores a valid voice session id on the row", async () => {
		const h = makeHarness();
		h.recorder.begin(metaWithVoiceSession("vs_0123456789abcdefghjkmnpqrs"));
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].voiceSessionId).toBe(
			"vs_0123456789abcdefghjkmnpqrs",
		);
	});

	it("stores NULL without the header, and for an invalid one", async () => {
		for (const meta of [makeMeta(), metaWithVoiceSession("not-a-session")]) {
			const h = makeHarness();
			h.recorder.begin(meta);
			h.recorder.attachUsageSummary("req-1", makeSummary());
			h.recorder.finishTransport("req-1", "success");
			await h.flush();

			expect(h.dbOps.saveRequestCalls).toHaveLength(1);
			expect(h.dbOps.saveRequestCalls[0].voiceSessionId).toBeNull();
		}
	});

	it("stores it on a synthetic terminal", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(
			metaWithVoiceSession("vs_abc"),
			"error",
			"pool_exhausted",
		);
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].voiceSessionId).toBe("vs_abc");
	});
});

describe("RequestRecorder — usage_source", () => {
	it("writes 'provider' for a cleanly-ended stream", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ outputApproximate: false }),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usageSource).toBe("provider");
	});

	// The stamp and the token vector are ONE fact about the row, so they have to
	// be captured together. `usage` and the derived `usageSource` are read
	// before the enqueue and `usageFinalizedAt` inside the queued job, so a
	// summary landing in that gap commits a row with no tokens, a NULL
	// usage_source, and a non-NULL usage_finalized_at — which the client
	// contract reads as finalized with an 'approximate' source for a row that
	// has nothing to be approximate about.
	it("never stamps usage_finalized_at on the row it persists with NO usage", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace elapses → the no-usage row is ENQUEUED

		// The summary arrives while the write is still queued. That gap is the
		// writer's backlog, so it is as wide as the queue is deep.
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();

		const initial = h.dbOps.saveRequestCalls[0];
		expect(initial.usage).toBeUndefined();
		expect(initial.usageSource).toBeNull();
		expect(initial.usageFinalizedAt ?? null).toBeNull();

		// The other direction of the same rule, so the fix cannot be "never
		// stamp": when the vector IS in hand at persist time, the stamp captured
		// alongside it still rides the initial row.
		const withUsage = makeHarness();
		withUsage.recorder.begin(makeMeta());
		withUsage.recorder.attachUsageSummary("req-1", makeSummary());
		withUsage.recorder.finishTransport("req-1", "success");
		await withUsage.flush();

		const complete = withUsage.dbOps.saveRequestCalls[0];
		expect(complete.usage).toBeDefined();
		expect(complete.usageSource).toBe("provider");
		expect(complete.usageFinalizedAt).toBe(1_000_000);
	});

	it("writes 'approximate' when the stream did not end cleanly", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ outputApproximate: true }),
		);
		h.recorder.finishTransport("req-1", "error", "stream error");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usageSource).toBe("approximate");
	});

	// The case a naive implementation gets wrong: the SUMMARY is present, so a
	// derivation keyed on `record.usage` would say 'provider' — but
	// toRequestUsage drops a summary carrying neither a model nor a reported
	// charge, so the row is persisted with no token vector at all.
	it("writes 'none' for a summary with no model and no reported charge", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({
				usage: {
					model: undefined as unknown as string,
					inputTokens: 100,
					outputTokens: 50,
					totalTokens: 150,
					costUsd: 0.5,
					costSource: "estimated",
				},
				outputApproximate: false,
			}),
		);
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		const call = h.dbOps.saveRequestCalls[0];
		expect(call.usage).toBeUndefined();
		expect(call.usageSource).toBe("none");
	});

	it("writes 'none' when usage was waived", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.recorder.markUsageUnavailable("req-1");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usageSource).toBe("none");
	});

	it("writes 'none' on a synthetic terminal", async () => {
		const h = makeHarness();
		h.recorder.recordSynthetic(makeMeta(), "error", "pool_exhausted");
		await h.flush();

		expect(h.dbOps.saveRequestCalls[0].usageSource).toBe("none");
	});

	it("writes NULL when grace elapsed, and a late patch fills it in", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace elapses → persist without usage
		await h.flush();
		// NULL is the one recoverable state: a patch can still settle it.
		expect(h.dbOps.saveRequestCalls[0].usageSource).toBeNull();

		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ outputApproximate: false }),
		);
		await h.flush();

		expect(h.dbOps.updateUsageCalls).toHaveLength(1);
		expect(h.dbOps.updateUsageCalls[0].usageSource).toBe("provider");
	});

	it("settles a late patch that yields no token vector at 'none'", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150);
		await h.flush();

		// The patch window closes with this call, so "not finished yet" is no
		// longer true even though no vector arrived.
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ usage: { inputTokens: 1, outputTokens: 2 } }),
		);
		await h.flush();

		expect(h.dbOps.updateUsageCalls[0].usage).toBeUndefined();
		expect(h.dbOps.updateUsageCalls[0].usageSource).toBe("none");
	});

	it("writes 'none' when the patch-record TTL expires with no usage", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();
		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);

		h.timers.advance(5_000); // PATCH_RECORD_TTL_MS
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "req-1", usageSource: "none" },
		]);
	});

	// `AsyncWriter.enqueue` returns false and DROPS the job once the metadata
	// queue is at its cap. The in-memory record is the only thing that can retry
	// the settlement, so destroying it on a rejected enqueue leaves the row at
	// usage_source NULL — reading "not finished yet" — for good.
	it("keeps the record when the settlement enqueue is REJECTED, and settles it on a later retry", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usageSource).toBeNull();

		// The metadata queue is saturated exactly when the patch window shuts.
		h.writer.acceptMetadata = false;
		h.timers.advance(5_000); // PATCH_RECORD_TTL_MS
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);
		expect(h.recorder.getRecordCount()).toBe(1);

		// The backlog clears; the next sweep still has something to settle.
		h.writer.acceptMetadata = true;
		h.recorder.sweep();
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "req-1", usageSource: "none" },
		]);
		expect(h.recorder.getRecordCount()).toBe(0);
	});

	it("writes 'none' when the SWEEP drops the patch record first", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150);
		await h.flush();

		// Move the clock WITHOUT firing timers, so the sweep reaches the record
		// before its own patch timer does — the other of the two expiry paths.
		h.timers.current += 6_000;
		h.recorder.sweep();
		await h.flush();

		expect(h.recorder.getRecordCount()).toBe(0);
		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "req-1", usageSource: "none" },
		]);
	});

	it("does NOT write on the TTL drop when usage already arrived", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150);
		await h.flush();

		// The patch lands, then dropRecord runs from patchUsage — the same drop
		// the TTL would have done, but usage is in, so 'none' would be a lie.
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.timers.advance(10_000);
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);
	});

	it("does NOT write on the TTL drop for a row that persisted WITH usage", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.attachUsageSummary("req-1", makeSummary());
		h.recorder.finishTransport("req-1", "success");
		await h.flush();

		h.timers.advance(10_000);
		h.recorder.sweep();
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);
	});

	it("writes 'none' when the RECORD CAP evicts the patch record first", async () => {
		const h = makeHarness({ MAX_RECORDS: 1 });
		h.recorder.begin(makeMeta({ requestId: "cap-0" }));
		h.recorder.finishTransport("cap-0", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usageSource).toBeNull();
		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);

		// A new request pushes the map over MAX_RECORDS; the retained patch record
		// is the persisted one, so cap pressure evicts it well before its TTL.
		h.recorder.begin(makeMeta({ requestId: "cap-1" }));
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "cap-0", usageSource: "none" },
		]);
	});

	it("does NOT write under cap pressure for a row that persisted WITH usage", async () => {
		const h = makeHarness({ MAX_RECORDS: 2 });
		// Usage arrived before the transport ended, so this row is persisted
		// complete and keeps no patch record.
		h.recorder.begin(makeMeta({ requestId: "cap-usage" }));
		h.recorder.attachUsageSummary(
			"cap-usage",
			makeSummary({ requestId: "cap-usage" }),
		);
		h.recorder.finishTransport("cap-usage", "success");
		// This one has no usage, so it lingers for a late patch.
		h.recorder.begin(makeMeta({ requestId: "cap-null" }));
		h.recorder.finishTransport("cap-null", "success");
		h.timers.advance(150);
		await h.flush();

		// Drive the map over the cap.
		h.recorder.begin(makeMeta({ requestId: "cap-2" }));
		h.recorder.begin(makeMeta({ requestId: "cap-3" }));
		await h.flush();

		// Only the recoverable row is settled; the complete one is never touched,
		// which the write-once column alone could not distinguish from a spurious
		// call that lost the race.
		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "cap-null", usageSource: "none" },
		]);
		expect(
			h.dbOps.saveRequestCalls.find((c) => c.id === "cap-usage")?.usageSource,
		).toBe("provider");
	});
});

/**
 * Test-only reach-in at a record the recorder is holding. The record map is
 * private and there is no accessor for a single record; `private` is erased at
 * runtime, so this reads the very object the recorder holds without widening
 * the production API for a test.
 */
function peekRecord(
	recorder: RequestRecorder,
	requestId: string,
): { settlementPending: boolean; meta: RecordMeta } | undefined {
	const map = (
		recorder as unknown as {
			records: Map<string, { settlementPending: boolean; meta: RecordMeta }>;
		}
	).records;
	return map.get(requestId);
}

describe("RequestRecorder — settlement retention", () => {
	it("settles usage_source on dispose even when the metadata queue is SATURATED", async () => {
		// Graceful shutdown is the one path with no later sweep to retry from:
		// dispose() clears the timers and the whole record map. If the settlement
		// is refused there, the row stays usage_source NULL — reading "not
		// finished yet" — for good, after an ORDERLY restart.
		//
		// The queue is filled with real jobs through the real AsyncDbWriter
		// because ordinary capacity rejection is exactly what has to be survived;
		// a stubbed `enqueue` would prove nothing about it.
		const writer = new AsyncDbWriter();
		const dbOps = new FakeDbOps([]);
		const timers = new FakeTimers();
		const recorder = new RequestRecorder({
			dbOps: dbOps as never,
			asyncWriter: writer as never,
			emitSummaryEvent: () => {},
			getStorePayloads: () => false,
			getStoreHeaders: () => false,
			now: timers.now,
			scheduleTimer: timers.schedule,
			clearTimer: timers.clear,
			config: { SUMMARY_GRACE_MS: 100, PATCH_RECORD_TTL_MS: 5_000 },
		});
		// Holds the writer's drain tick open, so the queue filled below cannot
		// empty itself out from under the assertions.
		let releaseBlocker!: () => void;
		const blocked = new Promise<void>((resolve) => {
			releaseBlocker = resolve;
		});

		try {
			recorder.begin(makeMeta());
			recorder.finishTransport("req-1", "success");
			timers.advance(150); // grace → persisted with usage_source NULL

			// The real writer drains on its own; wait for the row to land.
			for (let i = 0; i < 50 && dbOps.saveRequestCalls.length === 0; i++) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			}
			expect(dbOps.saveRequestCalls).toHaveLength(1);
			expect(dbOps.saveRequestCalls[0].usageSource).toBeNull();

			// Saturate for real. One job holds the drain tick open, then the queue
			// is filled until `enqueue` genuinely refuses at METADATA_QUEUE_CAP.
			expect(writer.enqueue(() => blocked)).toBe(true);
			let filled = 0;
			while (filled < 10_000 && writer.enqueue(() => {})) filled++;
			expect(writer.enqueue(() => {})).toBe(false);

			// Shutdown. The recorder disposes BEFORE the writer (LifecycleManager
			// disposes in reverse registration order), so whatever it enqueues is
			// still in the FIFO when the writer drains it below.
			recorder.dispose();

			releaseBlocker();
			await writer.dispose();

			expect(dbOps.markUsageSourceCalls).toEqual([
				{ id: "req-1", usageSource: "none" },
			]);
		} finally {
			releaseBlocker();
			await writer.dispose();
		}
	});

	it("keeps the retry owner when a LATE summary arrives after a REFUSED settlement", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usageSource).toBeNull();

		// The patch window shuts while the metadata queue is saturated: the
		// settlement is refused, so the record is held for ONE reason — it is the
		// only thing that can retry the write. The window itself stays shut.
		h.writer.acceptMetadata = false;
		h.timers.advance(5_000); // PATCH_RECORD_TTL_MS
		await h.flush();
		expect(h.dbOps.markUsageSourceCalls).toHaveLength(0);
		expect(h.recorder.getRecordCount()).toBe(1);

		// A summary lands after that window closed, with the queue still full. It
		// has no window to patch into and must not consume the retry owner: doing
		// so leaves the row at usage_source NULL with nothing left to settle it.
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();
		expect(h.recorder.getRecordCount()).toBe(1);

		// The backlog clears; the retained record still has a row to settle.
		h.writer.acceptMetadata = true;
		h.recorder.sweep();
		await h.flush();

		expect(h.dbOps.markUsageSourceCalls).toEqual([
			{ id: "req-1", usageSource: "none" },
		]);
		expect(h.recorder.getRecordCount()).toBe(0);
	});

	it("stops pinning the request body on a record retained for a settlement retry", async () => {
		const h = makeHarness();
		const meta = makeMeta();
		h.recorder.begin(meta);
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();

		h.writer.acceptMetadata = false;
		h.timers.advance(5_000); // PATCH_RECORD_TTL_MS → settlement REFUSED
		await h.flush();

		const retained = peekRecord(h.recorder, "req-1");
		expect(retained).toBeDefined();
		expect(retained?.settlementPending).toBe(true);
		// `releaseBuffers` clears reqBytes and the response chunks, but the body
		// copy in `meta` is a separate allocation outside the
		// capturedBytesPending accounting. Retention now outlives both the TTL
		// and cap eviction, so a retained record must not keep it alive.
		//
		// Do NOT add an assertion that the caller's own `meta` still holds its
		// body. The recorder OWNS the metadata object from `begin` onward and
		// `releaseCapturedBodies` nulls the body in place — see "releases the
		// incoming body synchronously at persist time". Swapping in a private
		// copy instead would leave the buffer reachable from the caller, which
		// is the leak that ownership rule exists to close.
		expect(retained?.meta.requestBody).toBeNull();
	});
});

describe("RequestRecorder — refused token patch (F10)", () => {
	// `patchUsage` enqueues the token-carrying update and DISCARDS the boolean,
	// then drops the record unconditionally. Under metadata-queue saturation the
	// patch is refused and the record — the only thing that could retry it — is
	// destroyed, so the row keeps NULL tokens, a NULL stamp and a NULL
	// usage_source, and the published API reads `finalized: false` for good.
	it("keeps the record when the token patch enqueue is REFUSED", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();
		expect(h.dbOps.saveRequestCalls[0].usageSource).toBeNull();

		// The queue saturates, then the real token vector arrives. The patch is
		// the only carrier of those tokens.
		h.writer.acceptMetadata = false;
		h.recorder.attachUsageSummary("req-1", makeSummary());
		await h.flush();

		// The write did not land — that part is the queue's prerogative.
		expect(h.dbOps.updateUsageCalls).toHaveLength(0);
		// ...but the record must survive it, exactly as the settlement path does.
		expect(h.recorder.getRecordCount()).toBe(1);
		const retained = peekRecord(h.recorder, "req-1");
		expect(retained?.settlementPending).toBe(true);
		// Retention now outlives the TTL, so the retained record must be small.
		expect(retained?.meta.requestBody).toBeNull();
	});

	it("lands the REAL token vector on a later retry and never settles it to 'none'", async () => {
		const h = makeHarness();
		h.recorder.begin(makeMeta());
		h.recorder.finishTransport("req-1", "success");
		h.timers.advance(150); // grace → persisted with usage_source NULL
		await h.flush();

		h.writer.acceptMetadata = false;
		h.recorder.attachUsageSummary(
			"req-1",
			makeSummary({ outputApproximate: false }),
		);
		await h.flush();
		expect(h.dbOps.updateUsageCalls).toHaveLength(0);

		// Admission recovers; the sweep is what retries.
		h.writer.acceptMetadata = true;
		h.recorder.sweep();
		await h.flush();

		const patches = h.dbOps.updateUsageCalls.filter((c) => c.id === "req-1");
		expect(patches).toHaveLength(1);
		const usage = patches[0].usage as Record<string, unknown>;
		expect(usage.totalTokens).toBe(165);
		expect(usage.promptTokens).toBe(115);
		expect(usage.completionTokens).toBe(50);
		expect(patches[0].usageSource).toBe("provider");

		// 'none' would be a FALSE statement — the tokens are known — and the
		// write-once column would make the lie permanent.
		expect(
			h.dbOps.markUsageSourceCalls.filter((c) => c.id === "req-1"),
		).toHaveLength(0);
		expect(h.recorder.getRecordCount()).toBe(0);
	});
});

describe("RequestRecorder — retained-record amplification (F11)", () => {
	// (a) The refusal branch counts, fires onMetadataDrop and logs on EVERY
	// refused retry, not just on the transition into the refused state. One
	// saturated backlog therefore inflates the health metric and the log once
	// per sweep for as long as it lasts.
	it("counts and logs a refused settlement ONCE, not on every retry", async () => {
		const warned = spyOn(Logger.prototype, "warn");
		try {
			const h = makeHarness();
			h.recorder.begin(makeMeta());
			h.recorder.finishTransport("req-1", "success");
			h.timers.advance(150); // grace → persisted with usage_source NULL
			await h.flush();

			h.writer.acceptMetadata = false;
			h.timers.advance(5_000); // PATCH_RECORD_TTL_MS → settlement REFUSED
			await h.flush();
			expect(h.recorder.getMetadataDropped()).toBe(1);
			expect(h.droppedMetadata.count).toBe(1);
			expect(countSettlementWarnings(warned, "req-1")).toBe(1);

			// The backlog persists and the sweep retries. A retry refused again is
			// the SAME drop.
			for (let i = 0; i < 3; i++) {
				h.recorder.sweep();
				await h.flush();
			}
			expect(h.recorder.getRecordCount()).toBe(1);

			expect(h.recorder.getMetadataDropped()).toBe(1);
			expect(h.droppedMetadata.count).toBe(1);
			expect(countSettlementWarnings(warned, "req-1")).toBe(1);
		} finally {
			warned.mockRestore();
		}
	});

	// (b) `enforceRecordCap` runs from begin() on every request. Retained records
	// are the oldest entries, so the loop walks all of them first, retrying and
	// logging each: N retained means N drops counted per INCOMING request.
	it("does not re-count every retained record on each incoming request", async () => {
		const h = makeHarness({ MAX_RECORDS: 3 });
		for (const id of ["hold-0", "hold-1", "hold-2"]) {
			h.recorder.begin(makeMeta({ requestId: id }));
			h.recorder.finishTransport(id, "success");
		}
		h.timers.advance(150); // grace → all three persisted with usage_source NULL
		await h.flush();

		h.writer.acceptMetadata = false;
		h.timers.advance(5_000); // PATCH_RECORD_TTL_MS → three REFUSED settlements
		await h.flush();
		expect(h.recorder.getMetadataDropped()).toBe(3);
		expect(h.droppedMetadata.count).toBe(3);

		// One more request arrives while the backlog is still saturated.
		h.recorder.begin(makeMeta({ requestId: "probe" }));
		await h.flush();

		expect(h.recorder.getMetadataDropped()).toBe(3);
		expect(h.droppedMetadata.count).toBe(3);
	});

	// (c) In that same loop a refused record `continue`s WITHOUT incrementing
	// `removed`, so the walk carries on past it into younger, live records and
	// takes the `transport === null` branch on them — releasing the buffers and
	// setting bodyDiscarded, which suppresses the payload entirely. A record
	// held for a settlement retry thereby destroys an in-flight request's
	// captured payload.
	it("does not evict a LIVE request's payload capture to make room past a retained record", async () => {
		const h = makeHarness({ MAX_RECORDS: 2 });

		// Oldest entry: persisted with usage_source NULL, settlement REFUSED, so
		// it is retained as that row's only retry owner.
		h.recorder.begin(makeMeta({ requestId: "held" }));
		h.recorder.finishTransport("held", "success");
		h.timers.advance(150);
		await h.flush();
		h.writer.acceptMetadata = false;
		h.timers.advance(5_000); // PATCH_RECORD_TTL_MS → settlement REFUSED
		await h.flush();
		expect(peekRecord(h.recorder, "held")?.settlementPending).toBe(true);

		// A live, still-streaming request with a captured body.
		h.recorder.begin(
			makeMeta({
				requestId: "live",
				isStream: true,
				requestBody: makeArrayBuffer('{"live":"request"}'),
			}),
		);
		// One more begin() pushes the map over MAX_RECORDS while the queue is
		// still saturated, so the retained record cannot be evicted to satisfy it.
		h.recorder.begin(makeMeta({ requestId: "next", isStream: true }));

		// The backlog clears and the live request finishes normally.
		h.writer.acceptMetadata = true;
		h.recorder.captureResponseChunk(
			"live",
			new TextEncoder().encode('{"resp":1}'),
		);
		h.recorder.attachUsageSummary("live", makeSummary({ requestId: "live" }));
		h.recorder.finishTransport("live", "success");
		await h.flush();

		const payload = h.dbOps.savePayloadCalls.find((c) => c.id === "live");
		expect(payload).toBeDefined();
		const env = JSON.parse(payload?.json ?? "{}");
		expect(Buffer.from(env.request.body, "base64").toString("utf-8")).toBe(
			'{"live":"request"}',
		);
	});
});

/**
 * Count the settlement-refusal warnings the recorder emitted for one request.
 * `log` is module-private, so the spy sits on the prototype and the message is
 * filtered rather than the instance.
 */
function countSettlementWarnings(
	warned: { mock: { calls: unknown[][] } },
	requestId: string,
): number {
	return warned.mock.calls.filter((call) =>
		String(call[0]).includes(
			`Usage-source settlement dropped for ${requestId}`,
		),
	).length;
}
