import type {
	AttachInput,
	AttachResult,
	BackendHandlers,
	BackendSignal,
	CreateCallInput,
	CreateCallResult,
	VoiceBackend,
	VoiceUpstream,
} from "../backend";
import { FakeClock } from "../clock";
import type {
	ControllerSocket,
	VoiceAccountPicker,
	VoiceLog,
	VoiceSessionRecorder,
} from "../deps";
import { selectVoiceAccount, type VoiceCandidate } from "../eligibility";
import {
	GPT_LIVE_CAPABILITIES,
	GPT_LIVE_LIMITS,
	type SpeakMode,
	type VoiceEnvelope,
	type VoiceEventMap,
	type VoiceEventType,
	type VoiceSessionSnapshot,
} from "../protocol";
import { VoiceRegistry } from "../registry";
import type { ControllerAttachment } from "../session";

export const quietLog: VoiceLog = {
	debug() {},
	info() {},
	warn() {},
	error() {},
};

export type UpstreamOp =
	| { op: "session"; text: string; mode: SpeakMode }
	| { op: "delegation"; id: string; text: string; mode: SpeakMode }
	| { op: "mute"; muted: boolean }
	| { op: "close" };

export class FakeUpstream implements VoiceUpstream {
	readonly ops: UpstreamOp[] = [];
	disconnected = false;
	/** Answer requestClose with a client_request close carrying this usage. */
	autoCloseSeconds: number | null = 1;

	constructor(readonly handlers: BackendHandlers) {}

	signal(signal: BackendSignal): void {
		this.handlers.onSignal(signal);
	}

	appendSessionContext(text: string, mode: SpeakMode): void {
		this.ops.push({ op: "session", text, mode });
	}

	appendDelegationContext(id: string, text: string, mode: SpeakMode): void {
		this.ops.push({ op: "delegation", id, text, mode });
	}

	setInputMuted(muted: boolean): void {
		this.ops.push({ op: "mute", muted });
	}

	requestClose(): void {
		this.ops.push({ op: "close" });
		if (this.autoCloseSeconds !== null) {
			const totalSeconds = this.autoCloseSeconds;
			queueMicrotask(() =>
				this.handlers.onSignal({
					kind: "closed",
					reason: "client_request",
					rawReason: "client_request",
					totalSeconds,
				}),
			);
		}
	}

	disconnect(): void {
		this.disconnected = true;
	}
}

type CreateStep =
	| CreateCallResult
	| ((input: CreateCallInput) => CreateCallResult | Promise<CreateCallResult>);

type AttachStep = (
	input: AttachInput,
	handlers: BackendHandlers,
) => Promise<AttachResult>;

/** Resolves when `signal` aborts; for fakes that honour cancellation. */
export function whenAborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (!signal) return;
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

/** A promise plus its resolver, for holding an await open in a test. */
export function gate<T = void>(): {
	promise: Promise<T>;
	release(value: T): void;
} {
	let release: (value: T) => void = () => {};
	const promise = new Promise<T>((r) => {
		release = r;
	});
	return { promise, release };
}

export class FakeBackend implements VoiceBackend {
	readonly name = "gpt-live";
	readonly capabilities = GPT_LIVE_CAPABILITIES;
	readonly limits = GPT_LIVE_LIMITS;
	readonly calls: CreateCallInput[] = [];
	readonly attaches: AttachInput[] = [];
	readonly upstreams: FakeUpstream[] = [];
	readonly steps: CreateStep[] = [];
	readonly attachSteps: AttachStep[] = [];
	attachResult: AttachResult | null = null;
	private callN = 0;

	async createCall(input: CreateCallInput): Promise<CreateCallResult> {
		this.calls.push(input);
		const step = this.steps.shift();
		if (step) return typeof step === "function" ? step(input) : step;
		return {
			ok: true,
			answerSdp: "v=0\r\nanswer",
			callId: `rtc_${++this.callN}`,
		};
	}

	async attach(
		input: AttachInput,
		handlers: BackendHandlers,
	): Promise<AttachResult> {
		this.attaches.push(input);
		const step = this.attachSteps.shift();
		if (step) return step(input, handlers);
		if (this.attachResult) return this.attachResult;
		return this.newUpstream(handlers);
	}

	newUpstream(handlers: BackendHandlers): AttachResult {
		const upstream = new FakeUpstream(handlers);
		this.upstreams.push(upstream);
		return { ok: true, upstream };
	}

	get upstream(): FakeUpstream {
		const last = this.upstreams.at(-1);
		if (!last) throw new Error("no upstream attached");
		return last;
	}
}

export class FakeSocket implements ControllerSocket {
	readonly frames: string[] = [];
	closed: { code: number; reason: string } | null = null;

	send(text: string): void {
		if (this.closed) throw new Error("socket closed");
		this.frames.push(text);
	}

	close(code: number, reason: string): void {
		this.closed ??= { code, reason };
	}

	get events(): VoiceEnvelope[] {
		return this.frames.map((f) => JSON.parse(f) as VoiceEnvelope);
	}

	of<T extends VoiceEventType>(type: T): VoiceEventMap[T][] {
		return this.events
			.filter((e) => e.type === type)
			.map((e) => e.data as VoiceEventMap[T]);
	}

	types(): string[] {
		return this.events.map((e) => e.type);
	}
}

export function candidates(...ids: string[]): VoiceCandidate[] {
	return ids.map((accountId, i) => ({
		accountId,
		accountName: `acct-${accountId}`,
		provider: "codex",
		voiceEnabled: true,
		available: true,
		ceilingHeld: false,
		weeklyUsedPct: 10 + i,
	}));
}

export function poolPicker(pool: VoiceCandidate[]): VoiceAccountPicker {
	return {
		pick: (ctx) =>
			selectVoiceAccount(pool, {
				exclude: ctx.exclude,
				preferAccountId: ctx.preferAccountId,
			}),
	};
}

export interface RecorderLog {
	created: unknown[];
	connected: unknown[];
	closed: unknown[];
}

export function recordingRecorder(): VoiceSessionRecorder & {
	log: RecorderLog;
} {
	const log: RecorderLog = { created: [], connected: [], closed: [] };
	return {
		log,
		created: (row) => log.created.push(row),
		connected: (...args) => log.connected.push(args),
		closed: (...args) => log.closed.push(args),
	};
}

/** Lets pending promise callbacks run; never advances the fake clock. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

export const BASE_URL = "https://gw.test/wire/voice/v1";

export function createBody(extra: Record<string, unknown> = {}) {
	return { protocol: "1.0", instructions: "You are a voice.", ...extra };
}

export interface Harness {
	clock: FakeClock;
	backend: FakeBackend;
	registry: VoiceRegistry;
	recorder: ReturnType<typeof recordingRecorder>;
}

export function harness(pool = candidates("a", "b")): Harness {
	const clock = new FakeClock();
	const backend = new FakeBackend();
	const recorder = recordingRecorder();
	const registry = new VoiceRegistry({
		backend,
		picker: poolPicker(pool),
		recorder,
		clock,
		log: quietLog,
	});
	return { clock, backend, registry, recorder };
}

export interface LiveSession extends Harness {
	id: string;
	socket: FakeSocket;
	attachment: ControllerAttachment;
	upstream: FakeUpstream;
	send(type: string, data?: Record<string, unknown>, id?: string): void;
	snapshot(): VoiceSessionSnapshot;
}

let clientIds = 0;

/** create, attach, offer, upstream started: a session in `live`. */
export async function liveSession(
	h: Harness = harness(),
	body: Record<string, unknown> = {},
	backendExpiresInMs = 7_200_000,
): Promise<LiveSession> {
	const created = await h.registry.createSession({
		apiKeyId: "key-1",
		apiKeyName: "cnc",
		body: createBody(body),
		baseUrl: BASE_URL,
	});
	if (!created.ok) throw new Error(created.error.message);
	const id = created.value.session_id;
	const socket = new FakeSocket();
	const attachment = h.registry.attachController(id, "key-1", socket, null);
	if (!attachment) throw new Error("attach failed");
	const answer = await h.registry.offer(
		id,
		{ kind: "api_key", apiKeyId: "key-1" },
		"v=0\r\noffer",
	);
	if (!answer.ok) throw new Error(answer.error.message);
	await settle();
	const upstream = h.backend.upstream;
	upstream.signal({
		kind: "started",
		expiresAt: h.clock.now() + backendExpiresInMs,
		model: null,
	});
	return {
		...h,
		id,
		socket,
		attachment,
		upstream,
		send(type, data = {}, cid = `c_${++clientIds}`) {
			attachment.message(JSON.stringify({ type, client_event_id: cid, data }));
		},
		snapshot() {
			const result = h.registry.getSnapshot(id, "key-1");
			if (!result.ok) throw new Error(result.error.message);
			return result.value;
		},
	};
}
