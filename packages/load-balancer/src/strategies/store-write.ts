import type { Logger } from "@clankermux/logger";

/**
 * Runs a store write that synchronous select() cannot await. The in-memory
 * account is already updated, so a failed write costs only its persistence and
 * is logged instead of reaching the process as an unhandled rejection.
 */
export function detachStoreWrite(
	write: () => void | Promise<void>,
	log: Logger,
	action: string,
): void {
	const onError = (error: unknown) =>
		log.warn(`Failed to persist ${action}`, error);
	try {
		const result = write();
		if (result instanceof Promise) result.catch(onError);
	} catch (error) {
		onError(error);
	}
}
