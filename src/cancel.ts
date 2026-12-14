/**
 * Cancellation primitives, kept in their own module because both the sync
 * orchestration (sync.ts, plan.ts) and the request layer (s3.ts) need them.
 * sync.ts re-exports them for callers that historically imported them there.
 */
export class SyncCancelledError extends Error {
	constructor() {
		super("Sync cancelled");
		this.name = "SyncCancelledError";
	}
}

export function checkAborted(signal?: AbortSignal) {
	if (signal?.aborted) throw new SyncCancelledError();
}
