// One headless sync run: the same sequence as BackgroundSync (plan first, no lock on an
// empty plan, then runSync) but with an fs vault, a state file and optional deletions.
import { getRequestTimeoutMs, type S3SyncSettings } from "../settings";
import { createS3Client } from "../s3";
import { computeSyncPlan, type SyncPlan } from "../plan";
import { runSync, SyncCancelledError, type SyncResult } from "../sync";
import { FsVault } from "./fs-vault";
import { StateStore, targetId } from "./state";

export interface HeadlessRunOptions {
	vaultRoot: string;
	settings: S3SyncSettings;
	statePath: string;
	applyDeletions?: boolean;
	/** Plan only; nothing is written locally or to S3. */
	dryRun?: boolean;
	resetState?: boolean;
	signal?: AbortSignal;
	log?: (line: string) => void;
}

export interface HeadlessRunOutcome {
	result: SyncResult;
	plan: SyncPlan;
	cancelled: boolean;
}

export async function runHeadlessSync(opts: HeadlessRunOptions): Promise<HeadlessRunOutcome> {
	const { settings, signal } = opts;
	const log = opts.log ?? (() => undefined);
	const vault = new FsVault(opts.vaultRoot);
	const app = { vault } as any;
	const client = createS3Client(
		settings.s3Endpoint,
		settings.s3Region,
		settings.s3AccessKey,
		settings.s3SecretKey,
		{ requestTimeoutMs: getRequestTimeoutMs(settings) }
	);
	const state = new StateStore(
		opts.statePath,
		targetId(settings.s3Endpoint, settings.s3Bucket, settings.s3Prefix),
		settings.deviceName
	);
	if (opts.resetState) await state.reset();
	const cachedManifest = await state.loadCachedManifest();

	const plan = await computeSyncPlan(app, client, settings, cachedManifest, undefined, signal);
	const empty: SyncResult = { pulled: 0, pushed: 0, conflicts: 0, deferredDeletions: 0, errors: [] };
	if (opts.dryRun || plan.entries.length === 0) {
		return { result: empty, plan, cancelled: false };
	}
	try {
		const result = await runSync(
			app,
			client,
			settings,
			{ manifest: cachedManifest },
			(d) => state.save(d),
			(step, detail) => log(`step ${step}: ${detail}`),
			signal,
			plan.hashCache,
			plan.remoteManifest,
			{ applyDeletions: opts.applyDeletions === true }
		);
		return { result, plan, cancelled: false };
	} catch (e) {
		if (e instanceof SyncCancelledError) return { result: empty, plan, cancelled: true };
		throw e;
	}
}
