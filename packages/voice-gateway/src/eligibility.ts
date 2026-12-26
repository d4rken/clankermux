/**
 * Voice account selection over candidates the server describes. The server
 * owns the facts (availability, usage ceilings, the key's pin); this only
 * filters and ranks them.
 */
import type { VoiceAccountPickResult } from "./deps";

export interface VoiceCandidate {
	accountId: string;
	accountName: string;
	provider: string;
	voiceEnabled: boolean;
	/** Not paused, not rate-limited: the server's own availability test. */
	available: boolean;
	/** Held at a configured usage ceiling. */
	ceilingHeld: boolean;
	/** Weekly utilisation in percent, or null when unknown. */
	weeklyUsedPct: number | null;
}

export interface VoiceSelectionOptions {
	/** Accounts on a live call, in voice cooldown, or already tried. */
	exclude: ReadonlySet<string>;
	/** The account the same key used last, kept for successor sessions. */
	preferAccountId?: string;
	/** The key's account pin: only this account may serve it. */
	pinnedAccountId?: string | null;
}

/** Suggested `retry_after_s` when every voice account is busy. */
export const NO_CAPACITY_RETRY_AFTER_S = 60;

export function selectVoiceAccount(
	candidates: readonly VoiceCandidate[],
	options: VoiceSelectionOptions,
): VoiceAccountPickResult {
	const pool = candidates.filter(
		(c) =>
			c.provider === "codex" &&
			c.voiceEnabled &&
			(!options.pinnedAccountId || c.accountId === options.pinnedAccountId),
	);
	if (pool.length === 0) return { error: "no_voice_accounts" };
	const usable = pool.filter(
		(c) => c.available && !c.ceilingHeld && !options.exclude.has(c.accountId),
	);
	if (usable.length === 0) {
		return { error: "no_capacity", retryAfterS: NO_CAPACITY_RETRY_AFTER_S };
	}
	const preferred = usable.find((c) => c.accountId === options.preferAccountId);
	const [best] = preferred
		? [preferred]
		: [...usable].sort(
				(a, b) =>
					(a.weeklyUsedPct ?? Number.POSITIVE_INFINITY) -
						(b.weeklyUsedPct ?? Number.POSITIVE_INFINITY) ||
					a.accountName.localeCompare(b.accountName),
			);
	if (!best)
		return { error: "no_capacity", retryAfterS: NO_CAPACITY_RETRY_AFTER_S };
	return { accountId: best.accountId, accountName: best.accountName };
}
