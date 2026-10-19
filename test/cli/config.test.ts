import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import * as path from "node:path";
import { UsageError, parseArgs, resolveOptions } from "../../src/cli/config";
import { StateStore, targetId } from "../../src/cli/state";

let vault: string;
const pluginDir = () => path.join(vault, ".obsidian/plugins/simple-s3-sync");
const data = {
	settings: {
		s3Endpoint: "https://s3.example/", s3Region: "ru-1", s3Bucket: "bkt", s3Prefix: "prompts",
		s3AccessKey: "AK", s3SecretKey: "SK", deviceName: "office", syncIntervalMinutes: 30,
		includePatterns: [], excludePatterns: [".obsidian/**", ".trash/**"], mergeStrategy: "3way-merge",
		tombstoneRetentionDays: 3,
	},
	localManifest: { manifest: { files: {} } },
};
beforeEach(() => {
	vault = mkdtempSync(path.join(tmpdir(), "cfg-"));
	mkdirSync(pluginDir(), { recursive: true });
	writeFileSync(path.join(pluginDir(), "data.json"), JSON.stringify(data));
});
afterEach(() => rmSync(vault, { recursive: true, force: true }));

describe("parseArgs", () => {
	it("needs a command and rejects unknown args", () => {
		expect(() => parseArgs([])).toThrow(UsageError);
		expect(() => parseArgs(["sync", "--nope"])).toThrow(UsageError);
		expect(parseArgs(["watch", "--interval=60"]).flags.interval).toBe("60");
	});
});

describe("resolveOptions", () => {
	it("reads the plugin data.json and uses a distinct device id", () => {
		const o = resolveOptions(["sync", "--vault", vault], {});
		expect(o.settings.s3Bucket).toBe("bkt");
		expect(o.settings.s3Endpoint).toBe("https://s3.example");
		expect(o.settings.s3Prefix).toBe("prompts");
		expect(o.settings.deviceName).toBe(`headless-${hostname()}`);
		expect(o.settings.deviceName).not.toBe("office");
		expect(o.intervalSec).toBe(1800);
		expect(o.applyDeletions).toBe(false);
		expect(o.statePath).toBe(path.join(pluginDir(), "headless-state.json"));
		expect(o.settings.excludePatterns).toEqual([".obsidian/**", ".trash/**"]);
	});
	it("flags beat env beat data.json", () => {
		const env = { S3SYNC_PREFIX: "from-env", S3SYNC_BUCKET: "env-bkt", S3SYNC_DEVICE: "dev-env" };
		const o = resolveOptions(["sync", "--vault", vault, "--prefix", "from-flag", "--apply-deletions"], env);
		expect(o.settings.s3Prefix).toBe("from-flag");
		expect(o.settings.s3Bucket).toBe("env-bkt");
		expect(o.settings.deviceName).toBe("dev-env");
		expect(o.applyDeletions).toBe(true);
	});
	it("secrets from env override data.json", () => {
		const o = resolveOptions(["sync", "--vault", vault], { S3SYNC_ACCESS_KEY: "X", S3SYNC_SECRET_KEY: "Y" });
		expect(o.settings.s3AccessKey).toBe("X");
		expect(o.settings.s3SecretKey).toBe("Y");
	});
	it("works without data.json when everything is given, errors listing missing keys (not values)", () => {
		rmSync(path.join(pluginDir(), "data.json"));
		expect(() => resolveOptions(["sync", "--vault", vault], {})).toThrow(/Missing S3 settings: endpoint, bucket, access key, secret key/);
		const o = resolveOptions(["sync", "--vault", vault], {
			S3SYNC_ENDPOINT: "https://e", S3SYNC_BUCKET: "b", S3SYNC_ACCESS_KEY: "a", S3SYNC_SECRET_KEY: "s",
		});
		expect(o.settings.s3Prefix).toBe("vault");
	});
	it("requires a vault and a sane interval", () => {
		expect(() => resolveOptions(["sync"], {})).toThrow(/--vault/);
		expect(() => resolveOptions(["watch", "--vault", vault, "--interval", "1"], {})).toThrow(/interval/);
	});
});

describe("StateStore", () => {
	it("round-trips the cached manifest and refuses another target", async () => {
		const file = path.join(pluginDir(), "headless-state.json");
		const t1 = targetId("e", "b", "p1");
		const s1 = new StateStore(file, t1, "dev");
		const empty = await s1.loadCachedManifest();
		expect(empty.files).toEqual({});
		await s1.save({ manifest: { ...empty, lastUpdated: 42 } });
		expect((await new StateStore(file, t1, "dev").loadCachedManifest()).lastUpdated).toBe(42);
		await expect(new StateStore(file, targetId("e", "b", "p2"), "dev").loadCachedManifest()).rejects.toThrow(/another S3 target/);
		await new StateStore(file, targetId("e", "b", "p2"), "dev").reset();
		expect((await new StateStore(file, targetId("e", "b", "p2"), "dev").loadCachedManifest()).files).toEqual({});
	});
	it("never touches the plugin's data.json", async () => {
		const before = readFileSync(path.join(pluginDir(), "data.json"), "utf8");
		const s = new StateStore(path.join(pluginDir(), "headless-state.json"), "t", "d");
		await s.save({ manifest: await s.loadCachedManifest() });
		expect(readFileSync(path.join(pluginDir(), "data.json"), "utf8")).toBe(before);
	});
});
