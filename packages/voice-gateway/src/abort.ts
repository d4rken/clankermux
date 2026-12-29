/** Cancellation of setup work: every await a setup makes ends when its signal aborts. */
import type { Clock } from "./clock";

export const ABORTED: unique symbol = Symbol("aborted");
export type Aborted = typeof ABORTED;

/**
 * `promise`'s outcome, or `ABORTED` as soon as `signal` aborts. The promise
 * itself keeps running; a rejection after the abort is swallowed.
 */
export function untilAborted<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T | Aborted> {
	if (!signal) return promise;
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.resolve(ABORTED);
	}
	return new Promise<T | Aborted>((resolve, reject) => {
		const onAbort = () => resolve(ABORTED);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Waits `ms` on `clock`; false when `signal` aborted first. */
export function sleep(
	clock: Clock,
	ms: number,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise<boolean>((resolve) => {
		const onAbort = () => {
			clock.clearTimeout(timer);
			resolve(false);
		};
		const timer = clock.setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Settles with `promise` or after `ms` on `clock`, whichever is first; never rejects. */
export async function bounded(
	clock: Clock,
	promise: Promise<unknown>,
	ms: number,
): Promise<"done" | "timeout"> {
	let timer: ReturnType<Clock["setTimeout"]> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = clock.setTimeout(() => resolve("timeout"), ms);
	});
	try {
		return await Promise.race([
			promise.then(
				() => "done" as const,
				() => "done" as const,
			),
			timeout,
		]);
	} finally {
		if (timer) clock.clearTimeout(timer);
	}
}
