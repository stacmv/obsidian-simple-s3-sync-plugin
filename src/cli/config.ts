// Settings resolution for the headless CLI.
// Priority: command-line flags > environment > <vault>/.obsidian/plugins/simple-s3-sync/data.json.
// Secrets are accepted from env or data.json only (never as flags: they would show up in `ps`).
import { readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { S3SyncSettings } from "../settings";
import { defaultStatePath } from "./state";

export type Command = "sync" | "watch" | "plan" | "help";

export interface CliOptions {
	command: Command;
	vault: string;
	settings: S3SyncSettings;
	statePath: string;
	applyDeletions: boolean;
	intervalSec: number;
	resetState: boolean;
	verbose: boolean;
}

export const HELP = `s3sync-cli - run the Simple S3 Sync core over a plain directory (no Obsidian)

Usage: s3sync-cli <sync|watch|plan> --vault DIR [options]

  sync     one sync run, exit code 0 = ok, 1 = errors, 2 = usage/config error
  watch    sync in a loop every --interval seconds (until SIGINT/SIGTERM)
  plan     show what a sync would do, change nothing

Options:
  --vault DIR            vault directory (env S3SYNC_VAULT)
  --prefix P --bucket B --endpoint URL --region R   override S3 settings
  --device NAME          device id (default: headless-<hostname>)
  --interval SEC         watch interval (default: syncIntervalMinutes of the vault, or 300)
  --apply-deletions      propagate deletions both ways (default: deferred, like plugin auto-sync)
  --state FILE           state file (default: <vault>/.obsidian/plugins/simple-s3-sync/headless-state.json)
  --reset-state          forget the cached manifest before syncing
  --verbose              log every S3 request

Env: S3SYNC_VAULT, S3SYNC_ENDPOINT, S3SYNC_BUCKET, S3SYNC_REGION, S3SYNC_PREFIX,
     S3SYNC_ACCESS_KEY, S3SYNC_SECRET_KEY, S3SYNC_DEVICE
Settings not given are read from the vault's own plugin data.json (secrets never printed).
`;

export class UsageError extends Error {}

const STRING_FLAGS: Record<string, string> = {
	"--vault": "vault",
	"--prefix": "prefix",
	"--bucket": "bucket",
	"--endpoint": "endpoint",
	"--region": "region",
	"--device": "device",
	"--interval": "interval",
	"--state": "state",
};
const BOOL_FLAGS: Record<string, string> = {
	"--apply-deletions": "applyDeletions",
	"--reset-state": "resetState",
	"--verbose": "verbose",
};

export function parseArgs(argv: string[]): { command: Command; flags: Record<string, string | boolean> } {
	const flags: Record<string, string | boolean> = {};
	let command: Command | null = null;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "-h" || a === "--help" || a === "help") return { command: "help", flags };
		if (a in STRING_FLAGS) {
			const v = argv[++i];
			if (v === undefined) throw new UsageError(`${a} needs a value`);
			flags[STRING_FLAGS[a]] = v;
		} else if (a.includes("=") && a.split("=")[0] in STRING_FLAGS) {
			const [k, ...rest] = a.split("=");
			flags[STRING_FLAGS[k]] = rest.join("=");
		} else if (a in BOOL_FLAGS) {
			flags[BOOL_FLAGS[a]] = true;
		} else if (!a.startsWith("-") && command === null && ["sync", "watch", "plan"].includes(a)) {
			command = a as Command;
		} else {
			throw new UsageError(`Unknown argument: ${a}`);
		}
	}
	if (!command) throw new UsageError("Command required: sync | watch | plan");
	return { command, flags };
}

function readPluginData(vault: string): Partial<S3SyncSettings> {
	const file = path.join(vault, ".obsidian", "plugins", "simple-s3-sync", "data.json");
	try {
		const data = JSON.parse(readFileSync(file, "utf8"));
		return (data?.settings ?? {}) as Partial<S3SyncSettings>;
	} catch (e: any) {
		if (e?.code === "ENOENT") return {};
		throw new UsageError(`Cannot parse ${file}: ${e.message}`);
	}
}

export function resolveOptions(
	argv: string[],
	env: Record<string, string | undefined> = process.env
): CliOptions {
	const { command, flags } = parseArgs(argv);
	if (command === "help") {
		return { command, vault: "", settings: {} as S3SyncSettings, statePath: "", applyDeletions: false, intervalSec: 0, resetState: false, verbose: false };
	}
	const vaultArg = (flags.vault as string | undefined) ?? env.S3SYNC_VAULT;
	if (!vaultArg) throw new UsageError("--vault (or S3SYNC_VAULT) is required");
	const vault = path.resolve(vaultArg);

	const data = readPluginData(vault);
	const pick = (flag: string, envName: string, fromData: string | undefined, fallback = ""): string =>
		((flags[flag] as string | undefined) ?? env[envName] ?? fromData ?? fallback).trim();

	const settings: S3SyncSettings = {
		s3Endpoint: pick("endpoint", "S3SYNC_ENDPOINT", data.s3Endpoint).replace(/\/+$/, ""),
		s3Region: pick("region", "S3SYNC_REGION", data.s3Region, "us-east-1"),
		s3Bucket: pick("bucket", "S3SYNC_BUCKET", data.s3Bucket),
		s3Prefix: pick("prefix", "S3SYNC_PREFIX", data.s3Prefix, "vault").replace(/^\/+|\/+$/g, ""),
		s3AccessKey: (env.S3SYNC_ACCESS_KEY ?? data.s3AccessKey ?? "").trim(),
		s3SecretKey: (env.S3SYNC_SECRET_KEY ?? data.s3SecretKey ?? "").trim(),
		// Never inherit the plugin's deviceName: the lock and conflict sidecars must tell the peers apart.
		deviceName: pick("device", "S3SYNC_DEVICE", undefined, `headless-${os.hostname()}`),
		syncIntervalMinutes: 0,
		includePatterns: data.includePatterns ?? [],
		excludePatterns: data.excludePatterns ?? [".obsidian/**", ".trash/**"],
		mergeStrategy: data.mergeStrategy ?? "3way-merge",
		tombstoneRetentionDays: data.tombstoneRetentionDays ?? 5,
		requestTimeoutSeconds: data.requestTimeoutSeconds ?? 15,
	};
	const missing = (
		[
			["endpoint", settings.s3Endpoint],
			["bucket", settings.s3Bucket],
			["access key", settings.s3AccessKey],
			["secret key", settings.s3SecretKey],
		] as const
	)
		.filter(([, v]) => !v)
		.map(([k]) => k);
	if (missing.length) throw new UsageError(`Missing S3 settings: ${missing.join(", ")}`);

	const intervalRaw = flags.interval as string | undefined;
	const intervalSec = intervalRaw !== undefined
		? Number(intervalRaw)
		: data.syncIntervalMinutes && data.syncIntervalMinutes > 0
			? data.syncIntervalMinutes * 60
			: 300;
	if (!Number.isFinite(intervalSec) || intervalSec < 5) throw new UsageError("--interval must be >= 5 seconds");

	return {
		command,
		vault,
		settings,
		statePath: path.resolve((flags.state as string | undefined) ?? defaultStatePath(vault)),
		applyDeletions: flags.applyDeletions === true,
		intervalSec,
		resetState: flags.resetState === true,
		verbose: flags.verbose === true,
	};
}
