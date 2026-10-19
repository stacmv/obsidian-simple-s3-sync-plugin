// Headless sync state: cached manifest ("what this device last reconciled") plus the
// S3 target it belongs to. Stored in a file of its own next to the plugin's data.json,
// never inside data.json (see docs/headless-cli.md for the reasoning).
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { createEmptyManifest, type SyncManifest } from "../manifest";

export interface HeadlessState {
	version: 1;
	/** endpoint|bucket|prefix the cached manifest belongs to. */
	target: string;
	deviceName: string;
	localManifest?: { manifest: SyncManifest };
}

export const STATE_FILE = "headless-state.json";

export function defaultStatePath(vaultRoot: string): string {
	return path.join(vaultRoot, ".obsidian", "plugins", "simple-s3-sync", STATE_FILE);
}

export function targetId(endpoint: string, bucket: string, prefix: string): string {
	return `${endpoint}|${bucket}|${prefix}`;
}

export class StateStore {
	constructor(
		private readonly file: string,
		private readonly target: string,
		private readonly deviceName: string
	) {}

	private async read(): Promise<HeadlessState | null> {
		try {
			return JSON.parse(await fsp.readFile(this.file, "utf8")) as HeadlessState;
		} catch (e: any) {
			if (e?.code === "ENOENT") return null;
			throw new Error(`Cannot read state ${this.file}: ${e.message}`);
		}
	}

	/** Cached manifest, or an empty one on first run. Refuses a state of another S3 target. */
	async loadCachedManifest(): Promise<SyncManifest> {
		const st = await this.read();
		if (!st) return createEmptyManifest(this.deviceName);
		if (st.target !== this.target) {
			throw new Error(
				`State ${this.file} belongs to another S3 target (${st.target}); ` +
					`refusing to reuse it (phantom deletions). Re-run with --reset-state to start over.`
			);
		}
		return st.localManifest?.manifest ?? createEmptyManifest(this.deviceName);
	}

	async save(data: { manifest: SyncManifest }): Promise<void> {
		const st: HeadlessState = {
			version: 1,
			target: this.target,
			deviceName: this.deviceName,
			localManifest: data,
		};
		await fsp.mkdir(path.dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${process.pid}.tmp`;
		await fsp.writeFile(tmp, JSON.stringify(st), "utf8");
		await fsp.rename(tmp, this.file);
	}

	async reset(): Promise<void> {
		await fsp.rm(this.file, { force: true });
	}
}
