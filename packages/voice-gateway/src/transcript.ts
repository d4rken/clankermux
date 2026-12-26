/**
 * The session's in-memory transcript: turn roles and completion, and the
 * window of final segments a delegation carries as `context` (contract 9.1.5).
 * Nothing here is persisted.
 */
import {
	GATEWAY_BOUNDS,
	type TranscriptSegment,
	type VoiceRole,
} from "./protocol";

interface Turn {
	role: VoiceRole;
	text: string;
	done: boolean;
}

/** Turns remembered for role lookups; older finished ones are forgotten. */
const MAX_TRACKED_TURNS = 128;

export class TranscriptWindow {
	private readonly turns = new Map<string, Turn>();
	private window: TranscriptSegment[] = [];

	started(turnId: string, role: VoiceRole, text: string): void {
		this.turns.set(turnId, { role, text, done: false });
		this.forgetOldTurns();
	}

	/** The turn's role, or null for a turn never started. */
	delta(turnId: string, text: string): VoiceRole | null {
		const turn = this.turns.get(turnId);
		if (!turn) return null;
		turn.text += text;
		return turn.role;
	}

	done(turnId: string, role: VoiceRole, text: string): void {
		this.turns.set(turnId, { role, text, done: true });
		this.window.push({ role, turn_id: turnId, text });
		if (this.window.length > GATEWAY_BOUNDS.contextMaxSegments) {
			this.window.shift();
		}
		this.forgetOldTurns();
	}

	isDone(turnId: string): boolean {
		return this.turns.get(turnId)?.done === true;
	}

	openUserTurns(): number {
		let open = 0;
		for (const turn of this.turns.values()) {
			if (turn.role === "user" && !turn.done) open++;
		}
		return open;
	}

	/**
	 * The segments since the last call, newest last, at most 8 segments or
	 * 2000 characters with the oldest dropped first. `partialTurnId` adds that
	 * turn's text so far when it is still open. Resets the window.
	 */
	take(partialTurnId?: string | null): TranscriptSegment[] {
		const segments = [...this.window];
		this.window = [];
		const partial = partialTurnId ? this.turns.get(partialTurnId) : undefined;
		if (partialTurnId && partial && !partial.done && partial.text.length > 0) {
			segments.push({
				role: partial.role,
				turn_id: partialTurnId,
				text: partial.text,
			});
		}
		const { contextMaxSegments: maxSegments, contextMaxChars: maxChars } =
			GATEWAY_BOUNDS;
		let chars = segments.reduce((sum, s) => sum + s.text.length, 0);
		while (
			segments.length > 1 &&
			(segments.length > maxSegments || chars > maxChars)
		) {
			chars -= segments.shift()?.text.length ?? 0;
		}
		const [only] = segments;
		if (segments.length === 1 && only && only.text.length > maxChars) {
			segments[0] = { ...only, text: only.text.slice(-maxChars) };
		}
		return segments;
	}

	private forgetOldTurns(): void {
		if (this.turns.size <= MAX_TRACKED_TURNS) return;
		for (const [id, turn] of this.turns) {
			if (this.turns.size <= MAX_TRACKED_TURNS) break;
			if (turn.done) this.turns.delete(id);
		}
	}
}
