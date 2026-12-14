// End-to-end: the headless runner (fs vault + shim + the plugin's sync core) against REAL S3,
// restricted to the throw-away prefix headless-test/<timestamp>/ which is deleted afterwards.
// Skipped when no credentials are available. Credentials come from S3SYNC_* env or the machine's
// managed profile file (S3_CONFIG, default /home/stac/dev/.config/s3/s3.json); never printed.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHeadlessSync } from "../../src/cli/headless";
import { setNoticeHandler } from "../../src/cli/shim-obsidian";
import type { S3SyncSettings } from "../../src/settings";
import type { SyncManifest } from "../../src/manifest";

interface Creds { endpoint: string; bucket: string; region: string; access: string; secret: string }

function loadCreds(): Creds | null {
	const e = process.env;
	if (e.S3SYNC_ENDPOINT && e.S3SYNC_BUCKET && e.S3SYNC_ACCESS_KEY && e.S3SYNC_SECRET_KEY) {
		return { endpoint: e.S3SYNC_ENDPOINT, bucket: e.S3SYNC_BUCKET, region: e.S3SYNC_REGION ?? "us-east-1", access: e.S3SYNC_ACCESS_KEY, secret: e.S3SYNC_SECRET_KEY };
	}
	try {
		const cfg = JSON.parse(readFileSync(e.S3_CONFIG || "/home/stac/dev/.config/s3/s3.json", "utf8"));
		const p = cfg.profiles[e.S3_PROFILE || cfg.default_profile];
		return { endpoint: p.endpoint, bucket: p.bucket, region: p.region, access: p.access_key, secret: p.secret_key };
	} catch {
		return null;
	}
}

const creds = loadCreds();
const RUN = `headless-test/${new Date().toISOString().replace(/[:.]/g, "-")}`;
// Hard guard: this file may only ever touch keys under headless-test/<run>/.
if (!/^headless-test\/[A-Za-z0-9._-]+$/.test(RUN)) throw new Error(`bad test prefix ${RUN}`);

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const notices: string[] = [];
setNoticeHandler((m) => notices.push(m));

function settings(device: string, extra: Partial<S3SyncSettings> = {}): S3SyncSettings {
	return {
		s3Endpoint: creds!.endpoint, s3Region: creds!.region, s3Bucket: creds!.bucket, s3Prefix: RUN,
		s3AccessKey: creds!.access, s3SecretKey: creds!.secret, deviceName: device, syncIntervalMinutes: 0,
		includePatterns: [], excludePatterns: [".obsidian/**", ".trash/**"], mergeStrategy: "3way-merge",
		tombstoneRetentionDays: 5, requestTimeoutSeconds: 15, ...extra,
	};
}

class Device {
	readonly dir = mkdtempSync(path.join(tmpdir(), "hl-e2e-"));
	constructor(readonly name: string, private extra: Partial<S3SyncSettings> = {}) {}
	p(rel: string) { return path.join(this.dir, rel); }
	write(rel: string, content: string | Buffer) {
		mkdirSync(path.dirname(this.p(rel)), { recursive: true });
		writeFileSync(this.p(rel), content);
		const t = new Date(Date.now() + (this.tick += 3000)); // distinct, increasing mtime
		utimesSync(this.p(rel), t, t);
	}
	tick = 0;
	read(rel: string) { return readFileSync(this.p(rel), "utf8"); }
	exists(rel: string) { return existsSync(this.p(rel)); }
	sync(opts: { applyDeletions?: boolean; dryRun?: boolean } = {}) {
		return runHeadlessSync({
			vaultRoot: this.dir,
			settings: settings(this.name, this.extra),
			statePath: path.join(this.dir, ".obsidian/plugins/simple-s3-sync/headless-state.json"),
			...opts,
		});
	}
	/** Visible (non-hidden) files -> sha256, for dir-equality checks. */
	tree(): Record<string, string> {
		const out: Record<string, string> = {};
		const walk = (rel: string) => {
			for (const ent of readdirSync(this.p(rel), { withFileTypes: true })) {
				if (ent.name.startsWith(".")) continue;
				const r = rel ? `${rel}/${ent.name}` : ent.name;
				if (ent.isDirectory()) walk(r);
				else out[r] = sha(readFileSync(this.p(r)));
			}
		};
		walk("");
		return out;
	}
}

const admin = creds
	? new S3Client({ endpoint: creds.endpoint, region: creds.region, forcePathStyle: true, credentials: { accessKeyId: creds.access, secretAccessKey: creds.secret } })
	: (null as unknown as S3Client);

async function listKeys(): Promise<string[]> {
	const keys: string[] = [];
	let token: string | undefined;
	do {
		const r = await admin.send(new ListObjectsV2Command({ Bucket: creds!.bucket, Prefix: `${RUN}/`, ContinuationToken: token }));
		keys.push(...(r.Contents ?? []).map((o) => o.Key as string));
		token = r.NextContinuationToken;
	} while (token);
	return keys;
}
async function remoteManifest(): Promise<SyncManifest> {
	const r = await admin.send(new GetObjectCommand({ Bucket: creds!.bucket, Key: `${RUN}/.sync-manifest.json` }));
	return JSON.parse(await r.Body!.transformToString()) as SyncManifest;
}

const devices: Device[] = [];
const dev = (name: string, extra?: Partial<S3SyncSettings>) => { const d = new Device(name, extra); devices.push(d); return d; };

afterAll(async () => {
	for (const d of devices) rmSync(d.dir, { recursive: true, force: true });
	if (!creds) return;
	for (;;) {
		const keys = await listKeys();
		if (keys.length === 0) break;
		await admin.send(new DeleteObjectsCommand({ Bucket: creds.bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
	}
});

const BASE = ["line one", "line two", "line three", "line four", "line five", ""].join("\n");

describe.skipIf(!creds)("headless sync e2e (real S3, prefix headless-test/<run>)", () => {
	const A = () => devices[0];
	const B = () => devices[1];
	const EXCL = { excludePatterns: [".obsidian/**", ".trash/**", "skip/**"] };
	beforeAll(() => {
		console.debug = () => undefined;
		dev("headless-A", EXCL);
		dev("headless-B", EXCL);
	});

	it("pushes a vault from device A (hidden/excluded files stay local)", async () => {
		A().write("note.md", BASE);
		A().write("sub/dir/Заметка с пробелами.md", "# привет\n");
		A().write("img.bin", Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]));
		A().write(".obsidian/app.json", "{}");
		A().write(".trash/gone.md", "trash");
		A().write("skip/me.md", "excluded");
		const dry = await A().sync({ dryRun: true });
		expect(dry.plan.entries.map((e) => e.path).sort()).toEqual(["img.bin", "note.md", "sub/dir/Заметка с пробелами.md"]);
		expect(await listKeys()).toEqual([]); // dry run wrote nothing
		const r = await A().sync();
		expect(r.result.errors).toEqual([]);
		expect(r.result.pushed).toBe(3);
	});

	it("remote layout and manifest are in the plugin's format", async () => {
		const keys = (await listKeys()).map((k) => k.slice(RUN.length + 1));
		expect(keys).toContain(".sync-manifest.json");
		expect(keys).toContain("note.md");
		expect(keys).toContain("img.bin");
		expect(keys).not.toContain("skip/me.md");
		expect(keys).not.toContain(".sync-lock.json"); // lock released
		expect(keys.some((k) => k.startsWith(".sync-ancestors/"))).toBe(true);
		const m = await remoteManifest();
		expect(m.schemaVersion).toBe(1);
		expect(m.lastUpdatedBy).toBe("headless-A");
		expect(Object.keys(m.files).sort()).toEqual(["img.bin", "note.md", "sub/dir/Заметка с пробелами.md"]);
		expect(m.files["note.md"].sha256).toBe(sha(BASE));
		expect(m.files["note.md"].deleted).toBeFalsy();
		const r = await admin.send(new GetObjectCommand({ Bucket: creds!.bucket, Key: `${RUN}/img.bin` }));
		expect(Buffer.from(await r.Body!.transformToByteArray())).toEqual(Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]));
	});

	it("an immediate second sync is a no-op (no lock written, nothing planned)", async () => {
		const r = await A().sync();
		expect(r.plan.entries).toEqual([]);
	});

	it("a fresh second device pulls everything identically", async () => {
		const r = await B().sync();
		expect(r.result.errors).toEqual([]);
		expect(r.result.pulled).toBe(3);
		const ta = A().tree();
		delete ta["skip/me.md"];
		expect(B().tree()).toEqual(ta);
		expect((await B().sync()).plan.entries).toEqual([]);
	});

	it("edits in different regions on both sides are 3-way merged and converge", async () => {
		A().write("note.md", BASE.replace("line one", "line ONE (A)"));
		B().write("note.md", BASE.replace("line five", "line FIVE (B)"));
		expect((await A().sync()).result.errors).toEqual([]);
		const rb = await B().sync();
		expect(rb.result.errors).toEqual([]);
		expect(rb.result.conflicts).toBeGreaterThanOrEqual(1);
		const merged = B().read("note.md");
		expect(merged).toContain("line ONE (A)");
		expect(merged).toContain("line FIVE (B)");
		expect(readdirSync(B().dir).filter((f) => f.includes(".conflict-"))).toEqual([]);
		expect((await A().sync()).result.errors).toEqual([]);
		expect(A().read("note.md")).toBe(merged);
		expect((await B().sync()).plan.entries).toEqual([]);
	});

	it("overlapping edits give a conflict sidecar, remote wins as main file", async () => {
		A().write("note.md", A().read("note.md").replace("line three", "three from A"));
		B().write("note.md", B().read("note.md").replace("line three", "three from B"));
		await A().sync();
		const rb = await B().sync();
		expect(rb.result.conflicts).toBeGreaterThanOrEqual(1);
		const sidecars = readdirSync(B().dir).filter((f) => /^note\.conflict-headless-B-.*\.md$/.test(f));
		expect(sidecars).toHaveLength(1);
		expect(B().read(sidecars[0])).toContain("three from B");
		expect(B().read("note.md")).toContain("three from A");
		expect(notices.some((n) => n.startsWith("Conflict: note.md"))).toBe(true);
		// the sidecar is a normal synced file: it reaches A, and both converge
		await B().sync();
		await A().sync();
		await B().sync();
		const ta = A().tree();
		delete ta["skip/me.md"];
		expect(B().tree()).toEqual(ta);
		expect(A().exists(sidecars[0])).toBe(true);
	});

	it("binary files edited on both sides are kept both", async () => {
		A().write("img.bin", Buffer.from([9, 9, 9]));
		B().write("img.bin", Buffer.from([7, 7, 7]));
		await A().sync();
		const rb = await B().sync();
		expect(rb.result.conflicts).toBeGreaterThanOrEqual(1);
		expect(readdirSync(B().dir).some((f) => /^img\.conflict-headless-B-.*\.bin$/.test(f))).toBe(true);
		expect(readFileSync(B().p("img.bin"))).toEqual(Buffer.from([9, 9, 9]));
	});

	it("deletions are deferred by default and applied (tombstone + .trash) with applyDeletions", async () => {
		await A().sync(); await B().sync(); await A().sync();
		unlinkSync(A().p("sub/dir/Заметка с пробелами.md"));
		const r1 = await A().sync();
		expect(r1.result.deferredDeletions).toBeGreaterThanOrEqual(1);
		expect((await remoteManifest()).files["sub/dir/Заметка с пробелами.md"].deleted).toBeFalsy();

		const r2 = await A().sync({ applyDeletions: true });
		expect(r2.result.errors).toEqual([]);
		const entry = (await remoteManifest()).files["sub/dir/Заметка с пробелами.md"];
		expect(entry.deleted).toBe(true);

		const rb = await B().sync(); // default: deferred, file stays
		expect(rb.result.deferredDeletions).toBeGreaterThanOrEqual(1);
		expect(B().exists("sub/dir/Заметка с пробелами.md")).toBe(true);
		const rb2 = await B().sync({ applyDeletions: true });
		expect(rb2.result.errors).toEqual([]);
		expect(B().exists("sub/dir/Заметка с пробелами.md")).toBe(false);
		expect(B().exists(".trash/sub/dir/Заметка с пробелами.md")).toBe(true);
		expect(B().exists("sub")).toBe(false); // empty folders cleaned up like the plugin does
	});

	it("never leaves a lock behind and the local state file is separate from data.json", async () => {
		const keys = await listKeys();
		expect(keys.some((k) => k.endsWith(".sync-lock.json"))).toBe(false);
		expect(existsSync(A().p(".obsidian/plugins/simple-s3-sync/headless-state.json"))).toBe(true);
		expect(existsSync(A().p(".obsidian/plugins/simple-s3-sync/data.json"))).toBe(false);
	});
});
