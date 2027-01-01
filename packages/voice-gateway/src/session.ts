/**
 * One voice call: the control channel (sequence, replay, acks, attach and
 * grace), the upstream connection, delegations, the speak queue, the session
 * timers and the close procedure. Account choice and setup retries belong to
 * the registry.
 */

import { bounded } from "./abort";
import type {
	BackendCallIds,
	BackendSignal,
	VoiceBackend,
	VoiceUpstream,
} from "./backend";
import type { Clock, TimerHandle } from "./clock";
import {
	type CommandOutcome,
	DelegationManager,
	type DelegationNote,
} from "./delegations";
import type { ControllerSocket, VoiceLog } from "./deps";
import {
	DATA_POLICY,
	GATEWAY_BOUNDS,
	iso,
	parseControllerMessage,
	type RawCommand,
	type VoiceCloseReason,
	type VoiceEnvelope,
	type VoiceEventMap,
	type VoiceEventType,
	type VoiceLimits,
	type VoiceRole,
	type VoiceSessionConfig,
	type VoiceSessionSnapshot,
	type VoiceSessionStatus,
	type VoiceUsage,
	type VoiceWarning,
	WS_CLOSE,
} from "./protocol";
import { redactForLog } from "./redact";
import { ReplayBuffer } from "./replay-buffer";
import { type SpeakItem, SpeakQueue } from "./speak-queue";
import { TranscriptWindow } from "./transcript";

/** Envelopes kept for replay regardless of age: transcript deltas dominate. */
const REPLAY_MAX_EVENTS = 4_096;
/** The furthest ahead a reported usage-limit reset is believed (one week). */
const USAGE_LIMIT_RESET_MAX_S = 7 * 24 * 60 * 60;

export interface SessionDeps {
	clock: Clock;
	backend: VoiceBackend;
	log: VoiceLog;
	newId(prefix: string): string;
	/** The backend reported the session live. */
	onConnected(session: VoiceSession): void;
	/** `session.closed` was sent and every socket is closed. */
	onClosed(session: VoiceSession): void;
}

export interface SessionInit {
	id: string;
	apiKeyId: string;
	apiKeyName: string | null;
	accountId: string;
	accountName: string;
	config: VoiceSessionConfig;
	limits: VoiceLimits;
	warnings: VoiceWarning[];
	ids: BackendCallIds;
}

/**
 * How a join ended: the session holds the upstream connection (`live`), it
 * hung up a join that landed during its close (`disposed`), or it never got
 * a connection, so the call still has to be ended (`orphaned`).
 */
export type JoinOutcome = "live" | "disposed" | "orphaned";

/** What the server calls for each frame and close of one controller socket. */
export interface ControllerAttachment {
	message(text: string): void;
	closed(): void;
}

interface Controller {
	socket: ControllerSocket;
}

export class VoiceSession {
	readonly id: string;
	readonly apiKeyId: string;
	readonly apiKeyName: string | null;
	readonly config: VoiceSessionConfig;
	readonly limits: VoiceLimits;
	readonly warnings: VoiceWarning[];
	readonly ids: BackendCallIds;
	readonly createdAt: number;
	accountId: string;
	accountName: string;
	callId: string | null = null;
	status: VoiceSessionStatus = "created";
	/** The backend's model, once `started` named one. */
	model: string | null = null;
	startedAt: number | null = null;
	expiresAt: number | null = null;
	closedAt: number | null = null;
	closeReason: VoiceCloseReason | null = null;
	/** The reason `close()` was first called with, from that moment on. */
	closingReason: VoiceCloseReason | null = null;
	/** Epoch ms of the latest usage-limit reset the backend reported, or null. */
	usageLimitResetAt: number | null = null;

	private seq = 0;
	private readonly replay: ReplayBuffer;
	private controller: Controller | null = null;
	/** Every `client_event_id` of this session; cleared once it is closed. */
	private readonly seenClientIds = new Set<string>();
	private upstream: VoiceUpstream | null = null;
	private upstreamClosed = false;
	private join: Promise<JoinOutcome> | null = null;
	private readonly closing = new AbortController();
	private readonly transcripts = new TranscriptWindow();
	private readonly delegations: DelegationManager;
	private readonly speakQueue: SpeakQueue;
	private inputMuted = false;
	private usageSeconds: number | null = null;
	private lastUsageEmitAt: number | null = null;
	private lastUsageLimit: string | null = null;
	private closedEmitted = false;
	private deferred: Array<() => void> | null = null;
	private closePromise: Promise<void> | null = null;
	private finalUsageWaiter: (() => void) | null = null;
	private readonly timers = new Map<string, TimerHandle>();
	/** An assistant turn that ended, its events held until the next turn starts. */
	private heldTurn: {
		turnId: string;
		text: string;
		endMs: number;
		expiresAt: number;
	} | null = null;

	constructor(
		private readonly deps: SessionDeps,
		init: SessionInit,
	) {
		this.id = init.id;
		this.apiKeyId = init.apiKeyId;
		this.apiKeyName = init.apiKeyName;
		this.accountId = init.accountId;
		this.accountName = init.accountName;
		this.config = init.config;
		this.limits = init.limits;
		this.warnings = init.warnings;
		this.ids = init.ids;
		this.createdAt = deps.clock.now();
		this.replay = new ReplayBuffer({
			clock: deps.clock,
			windowMs: init.limits.replay_window_s * 1000,
			maxEvents: REPLAY_MAX_EVENTS,
		});
		this.delegations = new DelegationManager({
			clock: deps.clock,
			transcripts: this.transcripts,
			emit: (type, data) => this.emit(type, data),
			sendNote: (note) => this.delegationNote(note),
			ended: (delegationId) => this.speakQueue.dropProgress(delegationId),
			defaultDeadlineMs: init.config.delegation.defaultDeadlineMs,
			maxDeadlineMs: init.config.delegation.maxDeadlineMs,
			resultMaxChars: init.limits.delegation_result_max_chars,
			maxOpen: deps.backend.capabilities.max_open_delegations,
			newId: () => deps.newId("del"),
		});
		this.speakQueue = new SpeakQueue({
			clock: deps.clock,
			send: (item) => this.speak(item),
		});
		this.arm("setup", init.limits.setup_timeout_s * 1000, () => {
			if (this.status === "created" || this.status === "connecting") {
				void this.close("setup_timeout");
			}
		});
		// Before the first attach the controller is still on its way from the
		// create call, so even `controller_grace_s: 0` waits out setup.
		this.armGrace(
			Math.max(init.limits.controller_grace_s, init.limits.setup_timeout_s),
		);
	}

	get isClosing(): boolean {
		return this.closePromise !== null;
	}

	/** Aborts the moment the session starts closing; setup work in flight ends with it. */
	get closingSignal(): AbortSignal {
		return this.closing.signal;
	}

	get delegationCount(): number {
		return this.delegations.requestedCount;
	}

	// ---------------------------------------------------------------- setup

	/** The SDP offer arrived: the setup timer stops while the registry places the call. */
	beginSetup(): void {
		this.status = "connecting";
		this.disarm("setup");
	}

	/** Setup failed after the offer: the session ends. */
	setupFailed(): Promise<void> {
		return this.close("backend_error");
	}

	/**
	 * The backend answered the offer. The control connection is joined in the
	 * background; the session goes live on the backend's `started` signal, and
	 * ends with `setup_timeout` if that never comes. The returned join says
	 * whether the session took the call over: until it does, ending the call
	 * is the caller's job.
	 */
	callCreated(callId: string): Promise<JoinOutcome> {
		this.callId = callId;
		this.arm("setup", this.limits.setup_timeout_s * 1000, () => {
			if (this.status === "connecting") void this.close("setup_timeout");
		});
		const join = this.joinUpstream(callId);
		this.join = join;
		return join;
	}

	/**
	 * Owned by the session: a close aborts it and waits for it, so a join that
	 * lands late is hung up before the account is released. It never waits on
	 * `close()` itself.
	 */
	private async joinUpstream(callId: string): Promise<JoinOutcome> {
		const result = await this.deps.backend
			.attach(
				{
					accountId: this.accountId,
					callId,
					ids: this.ids,
					signal: this.closing.signal,
				},
				{
					onSignal: (signal) => this.onSignal(signal),
					onDisconnect: (info) => this.onUpstreamDisconnect(info),
				},
			)
			.catch((error: unknown) => ({
				ok: false as const,
				message: redactForLog(error),
			}));
		if (!result.ok) {
			if (!this.isClosing) {
				this.deps.log.warn(`voice ${this.id}: upstream join failed`, {
					message: redactForLog(result.message),
				});
				void this.close("backend_error");
			}
			return "orphaned";
		}
		if (this.isClosing) {
			result.upstream.requestClose();
			result.upstream.disconnect();
			return "disposed";
		}
		this.upstream = result.upstream;
		return "live";
	}

	// ------------------------------------------------------------ controller

	/**
	 * Attach a controller. A newer attach supersedes the older (4001). With
	 * `resumeFromSeq` the buffered events after it are replayed, or the socket
	 * is closed with 4010 when they are gone; otherwise the first event is
	 * `session.state`. A closed session replays its final `session.closed`.
	 */
	attach(
		socket: ControllerSocket,
		resumeFromSeq: number | null,
	): ControllerAttachment | null {
		const replay =
			resumeFromSeq === null ? null : this.replay.since(resumeFromSeq);
		if (resumeFromSeq !== null && replay === null) {
			socket.close(WS_CLOSE.resumeGap, "resume_gap");
			return null;
		}
		if (this.closedEmitted) {
			for (const text of replay ?? this.replay.since(this.seq - 1) ?? []) {
				safeSend(socket, text);
			}
			socket.close(WS_CLOSE.normal, "session closed");
			return null;
		}
		const previous = this.controller;
		const controller: Controller = { socket };
		this.controller = controller;
		if (previous) previous.socket.close(WS_CLOSE.superseded, "superseded");
		this.disarm("grace");
		if (replay) for (const text of replay) safeSend(socket, text);
		else this.emit("session.state", this.snapshot());
		return {
			message: (text) => {
				if (this.controller === controller) this.onControllerMessage(text);
			},
			closed: () => {
				if (this.controller !== controller) return;
				this.controller = null;
				if (!this.isClosing) this.armGrace();
			},
		};
	}

	private armGrace(seconds = this.limits.controller_grace_s): void {
		this.arm("grace", seconds * 1000, () => {
			if (!this.controller) void this.close("controller_lost");
		});
	}

	private onControllerMessage(text: string): void {
		this.activity();
		const parsed = parseControllerMessage(text);
		// Any usable id is consumed, also by a message rejected for its shape.
		const clientEventId = parsed.ok
			? parsed.command.client_event_id
			: parsed.clientEventId;
		if (clientEventId !== null) {
			if (this.seenClientIds.has(clientEventId)) {
				this.emit("ack", {
					client_event_id: clientEventId,
					status: "duplicate",
				});
				return;
			}
			// Past the budget an id could not be remembered, so a retransmission
			// would run again: only session.close still gets through.
			if (
				this.seenClientIds.size >= GATEWAY_BOUNDS.commandBudget &&
				!(parsed.ok && parsed.command.type === "session.close")
			) {
				this.ack(clientEventId, {
					ok: false,
					code: "command_budget_exhausted",
					message: `this session has used its ${GATEWAY_BOUNDS.commandBudget} commands; only session.close is accepted`,
				});
				return;
			}
			this.seenClientIds.add(clientEventId);
		}
		if (!parsed.ok) {
			this.ack(clientEventId, {
				ok: false,
				code: "invalid_request",
				message: parsed.message,
			});
			return;
		}
		const { command } = parsed;
		if (this.isClosing) {
			this.ack(command.client_event_id, {
				ok: false,
				code: "session_closed",
				message: "the session is closing",
			});
			return;
		}
		// Events a command causes (a delegation.closed) follow its ack.
		const caused: Array<() => void> = [];
		this.deferred = caused;
		let outcome: CommandOutcome;
		try {
			outcome = this.runCommand(command);
		} finally {
			this.deferred = null;
		}
		this.ack(command.client_event_id, outcome);
		for (const emit of caused) emit();
		if (outcome.ok && command.type === "session.close") {
			void this.close("controller_closed");
		}
	}

	private runCommand(command: RawCommand): CommandOutcome {
		const { data } = command;
		const caps = this.deps.backend.capabilities;
		switch (command.type) {
			case "session.keepalive":
			case "session.close":
				return { ok: true };
			case "speech.say":
				return unsupported("verbatim_speech");
			case "response.cancel":
				return unsupported("response_cancel");
			case "session.update":
				return unsupported("mutable_instructions");
			case "delegation.progress":
			case "delegation.result":
			case "delegation.cancel": {
				const live = this.requireUpstream();
				if (live) return live;
				if (command.type === "delegation.progress") {
					return this.delegations.progress(data);
				}
				if (command.type === "delegation.result") {
					return this.delegations.result(data);
				}
				return this.delegations.cancel(data);
			}
			case "input.mute":
			case "input.unmute": {
				if (!caps.input_mute) return unsupported("input_mute");
				const live = this.requireUpstream();
				if (live) return live;
				this.upstream?.setInputMuted(command.type === "input.mute");
				return { ok: true };
			}
			case "context.append":
				return this.contextAppend(data);
			default:
				return {
					ok: false,
					code: "unknown_command",
					message: `unknown command type ${command.type}`,
				};
		}
	}

	private contextAppend(data: Record<string, unknown>): CommandOutcome {
		const { text, mode } = data;
		if (typeof text !== "string" || text.length === 0) {
			return {
				ok: false,
				code: "invalid_request",
				message: "text must be a non-empty string",
			};
		}
		if (mode !== "speak" && mode !== "silent") {
			return {
				ok: false,
				code: "invalid_request",
				message: 'mode must be "speak" or "silent"',
			};
		}
		const max = this.limits.context_append_max_chars;
		if (text.length > max) {
			return {
				ok: false,
				code: "context_too_large",
				message: `text exceeds ${max} characters`,
			};
		}
		if (
			mode === "speak" &&
			this.deps.backend.capabilities.proactive_speech === "none"
		) {
			return unsupported("proactive_speech");
		}
		const live = this.requireUpstream();
		if (live) return live;
		if (mode === "speak") this.speakQueue.enqueue({ kind: "context", text });
		else this.upstream?.appendSessionContext(text, "silent");
		return { ok: true };
	}

	/** Spoken progress and results wait in the speak queue; every other note goes at once. */
	private delegationNote(note: DelegationNote): void {
		if (note.mode === "speak" && note.kind !== "notice") {
			this.speakQueue.enqueue({
				kind: note.kind,
				delegationId: note.delegationId,
				backendId: note.backendId,
				text: note.text,
			});
			return;
		}
		this.upstream?.appendDelegationContext(
			note.backendId,
			note.text,
			note.mode,
		);
	}

	private speak(item: SpeakItem): void {
		if (item.kind === "context") {
			this.upstream?.appendSessionContext(item.text, "speak");
		} else {
			this.upstream?.appendDelegationContext(
				item.backendId,
				item.text,
				"speak",
			);
		}
	}

	private requireUpstream(): CommandOutcome | null {
		return this.status === "live" && this.upstream
			? null
			: {
					ok: false,
					code: "not_connected",
					message: "the call is not live yet",
				};
	}

	private ack(clientEventId: string | null, outcome: CommandOutcome): void {
		this.emit("ack", {
			client_event_id: clientEventId,
			status: outcome.ok ? "accepted" : "rejected",
			...(outcome.ok
				? outcome.deadlineAt === undefined
					? {}
					: { deadline_at: iso(outcome.deadlineAt) }
				: { error: { code: outcome.code, message: outcome.message } }),
		});
	}

	// -------------------------------------------------------------- upstream

	private onSignal(signal: BackendSignal): void {
		if (this.closedEmitted) return;
		this.settleHeldTurn(signal);
		switch (signal.kind) {
			case "started":
				this.onStarted(signal.expiresAt, signal.model);
				return;
			case "turn.started":
				this.activity();
				this.transcripts.started(signal.turnId, signal.role, signal.text);
				if (signal.text.length > 0) {
					this.emit("transcript.delta", {
						role: signal.role,
						turn_id: signal.turnId,
						segment_id: signal.turnId,
						text: signal.text,
					});
				}
				if (signal.role === "user") {
					this.speakQueue.userTurnStarted(signal.turnId);
				}
				return;
			case "turn.delta": {
				this.activity();
				const role = this.transcripts.delta(signal.turnId, signal.text);
				if (role) {
					this.emit("transcript.delta", {
						role,
						turn_id: signal.turnId,
						segment_id: signal.turnId,
						text: signal.text,
					});
				}
				if (role === "user" && !this.transcripts.isDone(signal.turnId)) {
					this.speakQueue.userSpeaking(signal.turnId);
				}
				return;
			}
			case "turn.done":
				this.activity();
				this.transcripts.done(signal.turnId, signal.role, signal.text);
				if (
					signal.role === "assistant" &&
					signal.endMs !== null &&
					!this.isClosing
				) {
					this.heldTurn = {
						turnId: signal.turnId,
						text: signal.text,
						endMs: signal.endMs,
						expiresAt: this.deps.clock.now() + GATEWAY_BOUNDS.bargeInWaitMs,
					};
					this.arm("barge_in", GATEWAY_BOUNDS.bargeInWaitMs, () =>
						this.releaseHeldTurn(false),
					);
				} else {
					this.emitTurnDone(signal.turnId, signal.role, signal.text, false);
				}
				this.delegations.onTurnDone(signal.turnId);
				if (signal.role === "user") this.speakQueue.userTurnDone(signal.turnId);
				return;
			case "transcript.activity":
				this.activity();
				return;
			case "delegation":
				if (this.isClosing) return;
				this.activity();
				this.delegations.onBackendDelegation(signal);
				return;
			case "usage":
				this.onUsage(signal.totalSeconds, signal.usageLimit);
				return;
			case "input.muted":
				this.inputMuted = signal.muted;
				return;
			case "closed":
				this.onUpstreamClosed(signal);
				return;
			case "error":
				this.emit("error", {
					code: "backend_error",
					message: signal.code
						? `${signal.code}: ${signal.message}`
						: signal.message,
					fatal: false,
				});
				return;
		}
	}

	/**
	 * GPT-Live flags no interruption. On a barge-in it ends the assistant turn
	 * where its speech stopped, on the audio timeline the user's turn shares,
	 * and sends that turn.done just before the user's turn.created
	 * (`__tests__/fixtures/gpt-live-run3.jsonl`):
	 *
	 *   assistant turn.done  end_ms 25000
	 *   user turn.created    start_ms 24800   -> interrupted
	 *
	 * The next turn to start within the wait decides a held turn. Usage,
	 * activity and mute reports leave it held; any other signal, or one that
	 * arrives after the wait even though the timer has not run yet, releases
	 * it first, uninterrupted.
	 */
	private settleHeldTurn(signal: BackendSignal): void {
		const held = this.heldTurn;
		if (!held) return;
		if (this.deps.clock.now() >= held.expiresAt) {
			this.releaseHeldTurn(false);
			return;
		}
		switch (signal.kind) {
			case "transcript.activity":
			case "usage":
			case "input.muted":
				return;
			case "turn.started":
				this.releaseHeldTurn(
					signal.role === "user" &&
						signal.startMs !== null &&
						signal.startMs < held.endMs,
				);
				return;
			default:
				this.releaseHeldTurn(false);
		}
	}

	private releaseHeldTurn(interrupted: boolean): void {
		const held = this.heldTurn;
		if (!held) return;
		this.heldTurn = null;
		this.disarm("barge_in");
		this.emitTurnDone(held.turnId, "assistant", held.text, interrupted);
	}

	private emitTurnDone(
		turnId: string,
		role: VoiceRole,
		text: string,
		interrupted: boolean,
	): void {
		this.emit("transcript.done", {
			role,
			turn_id: turnId,
			segment_id: turnId,
			text,
			heard: "unknown",
		});
		this.emit("turn.done", { turn_id: turnId, role, text, interrupted });
	}

	private onStarted(
		backendExpiresAt: number | null,
		model: string | null,
	): void {
		if (this.status !== "connecting") return;
		const now = this.deps.clock.now();
		this.status = "live";
		this.startedAt = now;
		this.model = model;
		this.disarm("setup");
		const durationEnd = now + this.limits.max_duration_s * 1000;
		const backendFirst =
			backendExpiresAt !== null && backendExpiresAt < durationEnd;
		const end = backendFirst ? backendExpiresAt : durationEnd;
		this.expiresAt = end;
		const reason: "backend_expired" | "max_duration" = backendFirst
			? "backend_expired"
			: "max_duration";
		this.emit("session.started", {
			backend: this.deps.backend.name,
			model,
			capabilities: { ...this.deps.backend.capabilities },
			limits: { ...this.limits },
			data_policy: { ...DATA_POLICY },
			voice: this.config.voice,
			started_at: iso(now),
			expires_at: iso(end),
		});
		this.deps.onConnected(this);
		const lead = GATEWAY_BOUNDS.expiringLeadS * 1000;
		this.arm("expiring", end - lead - now, () => {
			this.emit("session.expiring", {
				time_left_s: Math.max(
					0,
					Math.round((end - this.deps.clock.now()) / 1000),
				),
				reason,
			});
		});
		this.arm("end", end - now, () => void this.close(reason));
		this.armIdle();
	}

	private onUsage(
		totalSeconds: number,
		limit: { status: string | null; resetSeconds: number | null } | null,
	): void {
		this.usageSeconds = totalSeconds;
		if (limit) {
			const reset = limit.resetSeconds;
			// Stored as an instant now: the same reset_seconds read at the close
			// would be stale by however long the call ran on.
			if (
				reset !== null &&
				Number.isFinite(reset) &&
				reset > 0 &&
				reset <= USAGE_LIMIT_RESET_MAX_S
			) {
				this.usageLimitResetAt = this.deps.clock.now() + reset * 1000;
			}
			const key = JSON.stringify(limit);
			if (key !== this.lastUsageLimit) {
				this.lastUsageLimit = key;
				this.emit("warning", {
					code: "usage_limit",
					message: "the backend reports a usage limit on this account",
					status: limit.status,
					reset_seconds: limit.resetSeconds,
				});
			}
		}
		const now = this.deps.clock.now();
		const interval = GATEWAY_BOUNDS.usageMinIntervalMs;
		if (
			this.lastUsageEmitAt === null ||
			now - this.lastUsageEmitAt >= interval
		) {
			this.emitUsage();
		} else if (!this.timers.has("usage")) {
			this.arm("usage", this.lastUsageEmitAt + interval - now, () =>
				this.emitUsage(),
			);
		}
	}

	private emitUsage(): void {
		this.disarm("usage");
		if (this.isClosing) return;
		this.lastUsageEmitAt = this.deps.clock.now();
		this.emit("usage", this.usage());
	}

	private onUpstreamClosed(
		signal: Extract<BackendSignal, { kind: "closed" }>,
	): void {
		this.upstreamClosed = true;
		if (signal.totalSeconds !== null) this.usageSeconds = signal.totalSeconds;
		if (this.isClosing) {
			this.finalUsageWaiter?.();
			return;
		}
		const reason: VoiceCloseReason =
			signal.reason === "expired"
				? "backend_expired"
				: signal.reason === "quota"
					? "quota_exhausted"
					: signal.reason === "preempted"
						? "account_preempted"
						: "backend_error";
		if (signal.reason !== "client_request") {
			this.deps.log.info(`voice ${this.id}: backend closed the call`, {
				reason: signal.rawReason,
			});
		}
		void this.close(reason);
	}

	private onUpstreamDisconnect(info: { code: number; reason: string }): void {
		this.upstream = null;
		if (this.isClosing) {
			this.finalUsageWaiter?.();
			return;
		}
		if (this.upstreamClosed) return;
		this.deps.log.warn(
			`voice ${this.id}: upstream dropped without session.closed`,
			info,
		);
		void this.close("backend_error");
	}

	// ---------------------------------------------------------------- timers

	private arm(name: string, ms: number, fn: () => void): void {
		this.disarm(name);
		this.timers.set(
			name,
			this.deps.clock.setTimeout(() => {
				this.timers.delete(name);
				fn();
			}, ms),
		);
	}

	private disarm(name: string): void {
		const handle = this.timers.get(name);
		if (handle) this.deps.clock.clearTimeout(handle);
		this.timers.delete(name);
	}

	private armIdle(): void {
		const idle = this.limits.idle_timeout_s;
		if (idle <= 0 || this.status !== "live") return;
		this.arm("idle", idle * 1000, () => void this.close("idle_timeout"));
	}

	/** Transcript events, delegation events and controller commands reset the idle timer. */
	private activity(): void {
		if (this.timers.has("idle")) this.armIdle();
	}

	// ----------------------------------------------------------------- close

	/**
	 * End the session. Idempotent: every call returns the same promise. Open
	 * delegations close `session_lost` at once; a pending join is cancelled
	 * and awaited; the backend is asked to close and given up to 5 s for its
	 * final usage; `session.closed` is the last event; then the controller
	 * socket closes with 1000.
	 */
	close(reason: VoiceCloseReason): Promise<void> {
		if (!this.closePromise) {
			this.closingReason = reason;
			this.closePromise = this.runClose(reason);
		}
		return this.closePromise;
	}

	private async runClose(reason: VoiceCloseReason): Promise<void> {
		this.releaseHeldTurn(false);
		this.status = "closing";
		for (const name of [...this.timers.keys()]) this.disarm(name);
		this.speakQueue.clear();
		this.delegations.closeAll();
		this.closing.abort();
		if (this.join) {
			await bounded(
				this.deps.clock,
				this.join,
				GATEWAY_BOUNDS.finalUsageWaitMs,
			);
		}
		const upstream = this.upstream;
		if (upstream && !this.upstreamClosed) {
			await new Promise<void>((resolve) => {
				const timer = this.deps.clock.setTimeout(
					() => this.finalUsageWaiter?.(),
					GATEWAY_BOUNDS.finalUsageWaitMs,
				);
				this.finalUsageWaiter = () => {
					this.finalUsageWaiter = null;
					this.deps.clock.clearTimeout(timer);
					resolve();
				};
				upstream.requestClose();
			});
		}
		const now = this.deps.clock.now();
		this.status = "closed";
		this.closedAt = now;
		this.closeReason = reason;
		this.emit("session.closed", {
			reason,
			usage: this.usage(),
			closed_at: iso(now),
		});
		this.closedEmitted = true;
		const controller = this.controller;
		this.controller = null;
		controller?.socket.close(WS_CLOSE.normal, "session closed");
		this.upstream?.disconnect();
		this.upstream = null;
		this.seenClientIds.clear();
		this.deps.onClosed(this);
	}

	// -------------------------------------------------------------- snapshot

	usage(): VoiceUsage {
		if (this.usageSeconds !== null) {
			return { seconds: { total: this.usageSeconds }, measured: "backend" };
		}
		const end = this.closedAt ?? this.deps.clock.now();
		const total = this.startedAt === null ? 0 : (end - this.startedAt) / 1000;
		return { seconds: { total }, measured: "wall_clock" };
	}

	snapshot(): VoiceSessionSnapshot {
		return {
			session_id: this.id,
			status: this.status,
			backend: this.deps.backend.name,
			model: this.model,
			created_at: iso(this.createdAt),
			started_at: this.startedAt === null ? null : iso(this.startedAt),
			expires_at: this.expiresAt === null ? null : iso(this.expiresAt),
			closed_at: this.closedAt === null ? null : iso(this.closedAt),
			close_reason: this.closeReason,
			capabilities: { ...this.deps.backend.capabilities },
			limits: { ...this.limits },
			data_policy: { ...DATA_POLICY },
			warnings: this.warnings,
			usage: this.usage(),
			open_delegations: this.delegations.openViews(),
			input_muted: this.inputMuted,
			controller_attached: this.controller !== null,
			last_seq: this.seq,
			metadata: this.config.metadata,
		};
	}

	// ------------------------------------------------------------------ emit

	private emit<T extends VoiceEventType>(
		type: T,
		data: VoiceEventMap[T],
	): void {
		if (this.closedEmitted) return;
		if (this.deferred) {
			this.deferred.push(() => this.emit(type, data));
			return;
		}
		const now = this.deps.clock.now();
		const envelope: VoiceEnvelope<T> = {
			type,
			event_id: this.deps.newId("ev"),
			seq: ++this.seq,
			session_id: this.id,
			ts: iso(now),
			data,
		};
		const text = JSON.stringify(envelope);
		this.replay.push(envelope.seq, text);
		if (this.controller) safeSend(this.controller.socket, text);
		if (type.startsWith("delegation.")) this.activity();
	}
}

function unsupported(capability: string): CommandOutcome {
	return {
		ok: false,
		code: "capability_unavailable",
		message: `the backend lacks ${capability}`,
	};
}

function safeSend(socket: ControllerSocket, text: string): void {
	try {
		socket.send(text);
	} catch {
		// A dead socket is noticed by its close callback; the event stays buffered.
	}
}
