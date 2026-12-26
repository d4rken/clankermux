/**
 * The delegation lifecycle of contract section 9.1:
 *
 *   requested --(progress)*--> completed | cancelled | timed_out | session_lost
 *
 * Every `delegation.requested` is followed by exactly one `delegation.closed`.
 * The gateway owns the deadline and tells the model, silently, when a
 * delegation times out or is cancelled.
 */
import type { Clock, TimerHandle } from "./clock";
import {
	type DelegationOutcome,
	GATEWAY_BOUNDS,
	iso,
	type OpenDelegationView,
	type SpeakMode,
	type VoiceCommandErrorCode,
	type VoiceEventMap,
} from "./protocol";
import type { TranscriptWindow } from "./transcript";

export type CommandOutcome =
	| { ok: true; deadlineAt?: number }
	| { ok: false; code: VoiceCommandErrorCode; message: string };

export interface DelegationDeps {
	clock: Clock;
	transcripts: TranscriptWindow;
	emit<T extends "delegation.requested" | "delegation.closed">(
		type: T,
		data: VoiceEventMap[T],
	): void;
	/** A `delegation.context.append` to the backend delegation item. */
	sendNote(backendId: string, text: string, mode: SpeakMode): void;
	defaultDeadlineMs: number;
	maxDeadlineMs: number;
	resultMaxChars: number;
	newId(): string;
}

interface Delegation {
	id: string;
	backendId: string;
	turnId: string | null;
	task: string | null;
	requestedAt: number;
	deadlineAt: number;
	timer: TimerHandle | null;
	outcome: DelegationOutcome | null;
}

interface Waiting {
	backendId: string;
	task: string | null;
	turnId: string | null;
	timer: TimerHandle;
}

const TIMEOUT_NOTE =
	"The delegated task did not finish in time and has failed. Do not wait for its result.";

function rejected(
	code: VoiceCommandErrorCode,
	message: string,
): CommandOutcome {
	return { ok: false, code, message };
}

function speakMode(value: unknown): SpeakMode | null {
	return value === "speak" || value === "silent" ? value : null;
}

export class DelegationManager {
	private readonly byId = new Map<string, Delegation>();
	private waiting: Waiting[] = [];
	private requested = 0;

	constructor(private readonly deps: DelegationDeps) {}

	get requestedCount(): number {
		return this.requested;
	}

	/**
	 * A delegation the backend created. It is announced once its user turn's
	 * transcript is final, or after 1.5 s with `transcript_complete: false`.
	 */
	onBackendDelegation(input: {
		backendId: string;
		task: string | null;
		turnId: string | null;
	}): void {
		if (input.turnId === null || this.deps.transcripts.isDone(input.turnId)) {
			this.announce(input, input.turnId !== null);
			return;
		}
		const entry: Waiting = {
			...input,
			timer: this.deps.clock.setTimeout(() => {
				this.waiting = this.waiting.filter((w) => w !== entry);
				this.announce(entry, false);
			}, GATEWAY_BOUNDS.transcriptWaitMs),
		};
		this.waiting.push(entry);
	}

	/** Releases delegations waiting for this turn's final transcript. */
	onTurnDone(turnId: string): void {
		const ready = this.waiting.filter((w) => w.turnId === turnId);
		if (ready.length === 0) return;
		this.waiting = this.waiting.filter((w) => w.turnId !== turnId);
		for (const entry of ready) {
			this.deps.clock.clearTimeout(entry.timer);
			this.announce(entry, true);
		}
	}

	progress(data: Record<string, unknown>): CommandOutcome {
		const found = this.open(data);
		if (!found.ok) return found.outcome;
		const { delegation } = found;
		const { text, extend_deadline_ms: extend } = data;
		if (text !== undefined && typeof text !== "string") {
			return rejected("invalid_request", "text must be a string");
		}
		const mode = speakMode(data.mode);
		if (text !== undefined && mode === null) {
			return rejected("invalid_request", 'mode must be "speak" or "silent"');
		}
		if (
			extend !== undefined &&
			(!Number.isInteger(extend) || (extend as number) < 1)
		) {
			return rejected(
				"invalid_request",
				"extend_deadline_ms must be a positive integer",
			);
		}
		if (text !== undefined && text.length > this.deps.resultMaxChars) {
			return rejected(
				"result_too_large",
				`text exceeds ${this.deps.resultMaxChars} characters`,
			);
		}
		if (text !== undefined && text.length > 0 && mode) {
			this.deps.sendNote(delegation.backendId, text, mode);
		}
		if (typeof extend === "number") {
			const cap = delegation.requestedAt + this.deps.maxDeadlineMs;
			delegation.deadlineAt = Math.min(delegation.deadlineAt + extend, cap);
			this.arm(delegation);
		}
		return { ok: true, deadlineAt: delegation.deadlineAt };
	}

	result(data: Record<string, unknown>): CommandOutcome {
		const found = this.open(data);
		if (!found.ok) return found.outcome;
		const { status, text } = data;
		if (status !== "ok" && status !== "error") {
			return rejected("invalid_request", 'status must be "ok" or "error"');
		}
		if (typeof text !== "string") {
			return rejected("invalid_request", "text must be a string");
		}
		const mode = speakMode(data.mode);
		if (mode === null) {
			return rejected("invalid_request", 'mode must be "speak" or "silent"');
		}
		if (text.length > this.deps.resultMaxChars) {
			return rejected(
				"result_too_large",
				`text exceeds ${this.deps.resultMaxChars} characters; summarise it`,
			);
		}
		const note =
			status === "error" ? `The delegated task failed: ${text}` : text;
		this.deps.sendNote(found.delegation.backendId, note, mode);
		this.finish(found.delegation, "completed");
		return { ok: true };
	}

	cancel(data: Record<string, unknown>): CommandOutcome {
		const found = this.open(data);
		if (!found.ok) return found.outcome;
		const { reason } = data;
		if (reason !== undefined && typeof reason !== "string") {
			return rejected("invalid_request", "reason must be a string");
		}
		const why = reason ? ` (${reason.slice(0, 200)})` : "";
		this.deps.sendNote(
			found.delegation.backendId,
			`The delegated task was cancelled${why}. Do not wait for its result.`,
			"silent",
		);
		this.finish(found.delegation, "cancelled");
		return { ok: true };
	}

	/**
	 * The session is ending: every announced delegation still open closes with
	 * `session_lost`; ones still waiting for a transcript were never announced
	 * and are dropped.
	 */
	closeAll(outcome: DelegationOutcome = "session_lost"): void {
		for (const entry of this.waiting) this.deps.clock.clearTimeout(entry.timer);
		this.waiting = [];
		for (const delegation of this.byId.values()) {
			if (delegation.outcome === null) this.finish(delegation, outcome);
		}
	}

	openViews(): OpenDelegationView[] {
		return [...this.byId.values()]
			.filter((d) => d.outcome === null)
			.map((d) => ({
				delegation_id: d.id,
				turn_id: d.turnId,
				task: d.task,
				deadline_at: iso(d.deadlineAt),
			}));
	}

	private announce(
		input: { backendId: string; task: string | null; turnId: string | null },
		transcriptComplete: boolean,
	): void {
		const now = this.deps.clock.now();
		const delegation: Delegation = {
			id: this.deps.newId(),
			backendId: input.backendId,
			turnId: input.turnId,
			task: input.task,
			requestedAt: now,
			deadlineAt: now + this.deps.defaultDeadlineMs,
			timer: null,
			outcome: null,
		};
		this.byId.set(delegation.id, delegation);
		this.requested++;
		const context = this.deps.transcripts.take(
			transcriptComplete ? null : input.turnId,
		);
		this.deps.emit("delegation.requested", {
			delegation_id: delegation.id,
			turn_id: delegation.turnId,
			task: delegation.task,
			context,
			transcript_complete: transcriptComplete,
			deadline_at: iso(delegation.deadlineAt),
		});
		this.arm(delegation);
	}

	private arm(delegation: Delegation): void {
		if (delegation.timer) this.deps.clock.clearTimeout(delegation.timer);
		delegation.timer = this.deps.clock.setTimeout(() => {
			delegation.timer = null;
			if (delegation.outcome !== null) return;
			this.deps.sendNote(delegation.backendId, TIMEOUT_NOTE, "silent");
			this.finish(delegation, "timed_out");
		}, delegation.deadlineAt - this.deps.clock.now());
	}

	private finish(delegation: Delegation, outcome: DelegationOutcome): void {
		if (delegation.outcome !== null) return;
		delegation.outcome = outcome;
		if (delegation.timer) this.deps.clock.clearTimeout(delegation.timer);
		delegation.timer = null;
		this.deps.emit("delegation.closed", {
			delegation_id: delegation.id,
			outcome,
		});
	}

	private open(
		data: Record<string, unknown>,
	):
		| { ok: true; delegation: Delegation }
		| { ok: false; outcome: CommandOutcome } {
		const id = data.delegation_id;
		if (typeof id !== "string") {
			return {
				ok: false,
				outcome: rejected("invalid_request", "delegation_id must be a string"),
			};
		}
		const delegation = this.byId.get(id);
		if (!delegation) {
			return {
				ok: false,
				outcome: rejected("unknown_delegation", `no delegation ${id}`),
			};
		}
		if (delegation.outcome !== null) {
			return {
				ok: false,
				outcome: rejected(
					"delegation_closed",
					`delegation ${id} is already ${delegation.outcome}`,
				),
			};
		}
		return { ok: true, delegation };
	}
}
