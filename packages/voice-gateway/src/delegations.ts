/**
 * The delegation lifecycle of contract section 9.1:
 *
 *   (held)? requested --(progress)*--> completed | cancelled | timed_out | session_lost
 *
 * Every `delegation.requested` is followed by exactly one `delegation.closed`.
 * The gateway owns the deadline and tells the model, silently, when a
 * delegation times out or is cancelled. Beyond `maxOpen` open delegations a
 * new one is held, unannounced, until a slot frees. Every deadline runs from
 * when the backend made the delegation, and one that ends while held gets
 * only its `delegation.closed`.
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

/** A `delegation.context.append` to the backend delegation item. */
export interface DelegationNote {
	delegationId: string;
	backendId: string;
	text: string;
	mode: SpeakMode;
	/** `notice` is the gateway's own timeout or cancellation note. */
	kind: "progress" | "result" | "notice";
}

export interface DelegationDeps {
	clock: Clock;
	transcripts: TranscriptWindow;
	emit<T extends "delegation.requested" | "delegation.closed">(
		type: T,
		data: VoiceEventMap[T],
	): void;
	sendNote(note: DelegationNote): void;
	/** The delegation reached its outcome; called before its `delegation.closed`. */
	ended(delegationId: string): void;
	defaultDeadlineMs: number;
	maxDeadlineMs: number;
	resultMaxChars: number;
	/** `capabilities.max_open_delegations`. */
	maxOpen: number;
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
	announced: boolean;
	/** For an immediate announce; a held one is judged when it is released. */
	transcriptComplete: boolean;
}

interface Arrival {
	backendId: string;
	task: string | null;
	turnId: string | null;
	/** When the backend made the delegation; its deadline runs from here. */
	madeAt: number;
}

interface Waiting extends Arrival {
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
	private held: Delegation[] = [];
	private requested = 0;
	private closing = false;

	constructor(private readonly deps: DelegationDeps) {}

	get requestedCount(): number {
		return this.requested;
	}

	/**
	 * A delegation the backend created. It is announced once its user turn's
	 * transcript is final, or after 1.5 s with `transcript_complete: false`;
	 * a deadline shorter than that wait times it out unannounced.
	 */
	onBackendDelegation(input: {
		backendId: string;
		task: string | null;
		turnId: string | null;
	}): void {
		if (this.closing) return;
		const arrival: Arrival = { ...input, madeAt: this.deps.clock.now() };
		if (input.turnId === null || this.deps.transcripts.isDone(input.turnId)) {
			this.admit(arrival, input.turnId !== null);
			return;
		}
		const entry: Waiting = {
			...arrival,
			timer: this.deps.clock.setTimeout(
				() => {
					this.waiting = this.waiting.filter((w) => w !== entry);
					this.admit(entry, false);
				},
				Math.min(GATEWAY_BOUNDS.transcriptWaitMs, this.deps.defaultDeadlineMs),
			),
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
			this.admit(entry, true);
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
			this.note(delegation, text, mode, "progress");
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
		this.note(found.delegation, note, mode, "result");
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
		this.note(
			found.delegation,
			`The delegated task was cancelled${why}. Do not wait for its result.`,
			"silent",
			"notice",
		);
		this.finish(found.delegation, "cancelled");
		return { ok: true };
	}

	/**
	 * The session is ending: every delegation still open, held ones included,
	 * closes with `session_lost`, and nothing held is announced any more. Ones
	 * still waiting for a transcript were never admitted and are dropped.
	 */
	closeAll(outcome: DelegationOutcome = "session_lost"): void {
		this.closing = true;
		for (const entry of this.waiting) this.deps.clock.clearTimeout(entry.timer);
		this.waiting = [];
		for (const delegation of this.byId.values()) {
			if (delegation.outcome === null) this.finish(delegation, outcome);
		}
	}

	openViews(): OpenDelegationView[] {
		return [...this.byId.values()]
			.filter((d) => d.announced && d.outcome === null)
			.map((d) => ({
				delegation_id: d.id,
				turn_id: d.turnId,
				task: d.task,
				deadline_at: iso(d.deadlineAt),
			}));
	}

	private admit(input: Arrival, transcriptComplete: boolean): void {
		const delegation: Delegation = {
			id: this.deps.newId(),
			backendId: input.backendId,
			turnId: input.turnId,
			task: input.task,
			requestedAt: input.madeAt,
			deadlineAt: input.madeAt + this.deps.defaultDeadlineMs,
			timer: null,
			outcome: null,
			announced: false,
			transcriptComplete,
		};
		this.byId.set(delegation.id, delegation);
		this.requested++;
		if (delegation.deadlineAt <= this.deps.clock.now()) {
			this.timeOut(delegation);
			return;
		}
		this.arm(delegation);
		this.held.push(delegation);
		this.releaseHeld();
	}

	private announce(delegation: Delegation): void {
		delegation.announced = true;
		const complete = delegation.transcriptComplete;
		const context = this.deps.transcripts.take(
			complete ? null : delegation.turnId,
		);
		this.deps.emit("delegation.requested", {
			delegation_id: delegation.id,
			turn_id: delegation.turnId,
			task: delegation.task,
			context,
			transcript_complete: complete,
			deadline_at: iso(delegation.deadlineAt),
		});
	}

	/**
	 * Announces held delegations while slots are free. One whose deadline has
	 * already passed, which its own timer may not have noticed yet, times out
	 * instead, unannounced.
	 */
	private releaseHeld(): void {
		while (
			!this.closing &&
			this.held.length > 0 &&
			this.openCount() < Math.max(1, this.deps.maxOpen)
		) {
			const next = this.held.shift() as Delegation;
			if (next.deadlineAt <= this.deps.clock.now()) {
				this.timeOut(next);
				continue;
			}
			if (next.turnId !== null && !next.transcriptComplete) {
				next.transcriptComplete = this.deps.transcripts.isDone(next.turnId);
			}
			this.announce(next);
		}
	}

	private openCount(): number {
		let open = 0;
		for (const d of this.byId.values()) {
			if (d.announced && d.outcome === null) open++;
		}
		return open;
	}

	private note(
		delegation: Delegation,
		text: string,
		mode: SpeakMode,
		kind: DelegationNote["kind"],
	): void {
		this.deps.sendNote({
			delegationId: delegation.id,
			backendId: delegation.backendId,
			text,
			mode,
			kind,
		});
	}

	private arm(delegation: Delegation): void {
		if (delegation.timer) this.deps.clock.clearTimeout(delegation.timer);
		delegation.timer = this.deps.clock.setTimeout(() => {
			delegation.timer = null;
			this.timeOut(delegation);
		}, delegation.deadlineAt - this.deps.clock.now());
	}

	private timeOut(delegation: Delegation): void {
		if (delegation.outcome !== null) return;
		this.note(delegation, TIMEOUT_NOTE, "silent", "notice");
		this.finish(delegation, "timed_out");
	}

	private finish(delegation: Delegation, outcome: DelegationOutcome): void {
		if (delegation.outcome !== null) return;
		delegation.outcome = outcome;
		if (delegation.timer) this.deps.clock.clearTimeout(delegation.timer);
		delegation.timer = null;
		this.held = this.held.filter((d) => d !== delegation);
		this.deps.ended(delegation.id);
		this.deps.emit("delegation.closed", {
			delegation_id: delegation.id,
			outcome,
		});
		this.releaseHeld();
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
		if (!delegation || (!delegation.announced && delegation.outcome === null)) {
			return {
				ok: false,
				outcome: rejected("unknown_delegation", `no delegation ${id}`),
			};
		}
		// Past its deadline it times out here, before its timer gets to run.
		if (delegation.deadlineAt <= this.deps.clock.now()) {
			this.timeOut(delegation);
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
