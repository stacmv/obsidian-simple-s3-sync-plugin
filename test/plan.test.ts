import { describe, it, expect, vi } from "vitest";
import type { SyncManifest, ManifestEntry } from "../src/manifest";
import { createEmptyManifest } from "../src/manifest";
import type { S3SyncSettings } from "../src/settings";
import { sha256 } from "../src/hash";
import { TFile } from "obsidian";

// Mock s3 module
vi.mock("../src/s3", () => ({
	getManifest: vi.fn(),
	// Reachability probe / cancellation wiring run before the first fetch.
	probeConnection: vi.fn(async () => ({ status: 200, elapsedMs: 1 })),
	probeTimeoutMs: () => 5000,
	hostOf: (url: string) => url,
	setRequestSignal: vi.fn(),
}));
import { computeSyncPlan } from "../src/plan";
import { SyncCancelledError } from "../src/sync";
import { getManifest, probeConnection } from "../src/s3";

const mockedGetManifest = vi.mocked(getManifest);
const mockedProbe = vi.mocked(probeConnection);

function makeEntry(overrides: Partial<ManifestEntry> & { path: string; sha256: string }): ManifestEntry {
	return {
		mtimeMs: 1000,
		sizeBytes: 100,
		lastSyncedBy: "pc",
		lastSyncedAt: 1000,
		version: 1,
		deleted: false,
		...overrides,
	};
}

function makeSettings(): S3SyncSettings {
	return {
		s3Endpoint: "",
		s3Region: "us-east-1",
		s3Bucket: "test-bucket",
		s3Prefix: "vault",
		s3AccessKey: "",
		s3SecretKey: "",
		deviceName: "phone",
		syncIntervalMinutes: 0,
		includePatterns: [],
		excludePatterns: [],
		mergeStrategy: "keep-both",
		requestTimeoutSeconds: 15,
	};
}

async function hashOf(text: string): Promise<string> {
	return sha256(new TextEncoder().encode(text).buffer as ArrayBuffer);
}

function makeTFile(path: string, mtime: number, content: string): TFile {
	const tf = new TFile();
	tf.path = path;
	tf.stat = { mtime, size: content.length } as any;
	(tf as any)._content = content;
	return tf;
}

function makeMockApp(files: { path: string; mtime: number; content: string }[]) {
	const tfiles = files.map((f) => makeTFile(f.path, f.mtime, f.content));

	return {
		vault: {
			getFiles: () => tfiles,
			getAbstractFileByPath: (path: string) => tfiles.find((f) => f.path === path) ?? null,
			readBinary: async (file: any) => new TextEncoder().encode(file._content).buffer,
		},
	} as any;
}

describe("computeSyncPlan — empty cached manifest (cache wipe)", () => {
	it("should download-update (not conflict) when cached manifest is empty and local !== remote", async () => {
		const remoteHash = await hashOf("new version from pc");

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 2000,
			lastUpdatedBy: "pc",
			files: {
				"notes/backlog.md": makeEntry({ path: "notes/backlog.md", sha256: remoteHash, version: 2 }),
			},
		});

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "notes/backlog.md", mtime: 2000, content: "old version from phone" }]),
			{} as any,
			makeSettings(),
			createEmptyManifest("phone"),
		);

		const entry = plan.entries.find((e) => e.path === "notes/backlog.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("download-update");
	});

	it("should skip when cached manifest is empty but local === remote", async () => {
		const content = "same content on both";
		const hash = await hashOf(content);

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 2000,
			lastUpdatedBy: "pc",
			files: {
				"notes/todo.md": makeEntry({ path: "notes/todo.md", sha256: hash, version: 1 }),
			},
		});

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "notes/todo.md", mtime: 2000, content }]),
			{} as any,
			makeSettings(),
			createEmptyManifest("phone"),
		);

		expect(plan.entries.find((e) => e.path === "notes/todo.md")).toBeUndefined();
	});

	it("should download-update (not upload-update) for local-only loop with empty cache", async () => {
		const remoteHash = await hashOf("remote new version");

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 2000,
			lastUpdatedBy: "pc",
			files: {
				"daily/2024-01-01.md": makeEntry({ path: "daily/2024-01-01.md", sha256: remoteHash, version: 2 }),
			},
		});

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "daily/2024-01-01.md", mtime: 2000, content: "local old version" }]),
			{} as any,
			makeSettings(),
			createEmptyManifest("phone"),
		);

		const entry = plan.entries.find((e) => e.path === "daily/2024-01-01.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("download-update");
	});

	it("should upload-new (not delete-local) when both cached and remote show deleted but local exists", async () => {
		// User deleted the file on device B (tombstone in remote), device A applied
		// the deletion (cached also shows deleted), then re-created the file locally.
		// This must be treated as a resurrection, not yet-another deletion.
		const tombstoneHash = await hashOf("old content before deletion");

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "pc",
			files: {
				"24.md": makeEntry({
					path: "24.md",
					sha256: tombstoneHash,
					version: 2,
					deleted: true,
					deletedBy: "pc",
					deletedAt: 2500,
				}),
			},
		});

		const cachedManifest: SyncManifest = {
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "phone",
			files: {
				"24.md": makeEntry({
					path: "24.md",
					sha256: tombstoneHash,
					version: 2,
					deleted: true,
					deletedBy: "pc",
					deletedAt: 2500,
				}),
			},
		};

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "24.md", mtime: 5000, content: "freshly re-created" }]),
			{} as any,
			makeSettings(),
			cachedManifest,
		);

		const entry = plan.entries.find((e) => e.path === "24.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("upload-new");
	});

	it("should upload-new when remote shows deleted, local exists, and cached has no entry at all", async () => {
		// User's actual reported case: the file was created+deleted on device B
		// before this device ever knew about it. On this device cached has no
		// entry, but the user created a file with the same name locally and
		// wants to keep it. Must resurrect, not delete-local.
		const tombstoneHash = await hashOf("content from device B before deletion");

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "work",
			files: {
				"24.md": makeEntry({
					path: "24.md",
					sha256: tombstoneHash,
					version: 2,
					deleted: true,
					deletedBy: "work",
					deletedAt: 2500,
				}),
			},
		});

		// Cached manifest has NO entry for 24.md — device never saw it before.
		const cachedManifest: SyncManifest = {
			schemaVersion: 1,
			lastUpdated: 1000,
			lastUpdatedBy: "home",
			files: {},
		};

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "24.md", mtime: 5000, content: "freshly created on home" }]),
			{} as any,
			makeSettings(),
			cachedManifest,
		);

		const entry = plan.entries.find((e) => e.path === "24.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("upload-new");
	});

	it("should still delete-local when remote shows deleted but cached does not (tombstone not yet applied)", async () => {
		// Different scenario: another device deleted the file, we have it locally
		// but haven't applied the deletion yet. Must apply the tombstone.
		const remoteHash = await hashOf("old content");

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "pc",
			files: {
				"notes/old.md": makeEntry({
					path: "notes/old.md",
					sha256: remoteHash,
					version: 2,
					deleted: true,
				}),
			},
		});

		const cachedManifest: SyncManifest = {
			schemaVersion: 1,
			lastUpdated: 1000,
			lastUpdatedBy: "phone",
			files: {
				"notes/old.md": makeEntry({
					path: "notes/old.md",
					sha256: remoteHash,
					version: 1,
					deleted: false,
				}),
			},
		};

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "notes/old.md", mtime: 1000, content: "old content" }]),
			{} as any,
			makeSettings(),
			cachedManifest,
		);

		const entry = plan.entries.find((e) => e.path === "notes/old.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("delete-local");
	});

	it("should detect real conflict when cached manifest has history", async () => {
		const baseHash = await hashOf("base version");
		const remoteHash = await hashOf("remotely modified");

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "pc",
			files: {
				"notes/shared.md": makeEntry({ path: "notes/shared.md", sha256: remoteHash, version: 2 }),
			},
		});

		const cachedManifest: SyncManifest = {
			schemaVersion: 1,
			lastUpdated: 1000,
			lastUpdatedBy: "phone",
			files: {
				"notes/shared.md": makeEntry({ path: "notes/shared.md", sha256: baseHash, mtimeMs: 1000, version: 1 }),
			},
		};

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "notes/shared.md", mtime: 2000, content: "locally modified" }]),
			{} as any,
			makeSettings(),
			cachedManifest,
		);

		const entry = plan.entries.find((e) => e.path === "notes/shared.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("conflict");
	});
});

describe("computeSyncPlan — an unmodified copy of a deleted file must not resurrect it", () => {
	// Incident 2026-09-08: closing a week renames "36.md" -> "36 (60 из 90 = 67%).md",
	// i.e. one create + one delete. A device that still held the untouched "36.md"
	// planned it as `upload-new` — resurrecting the peer's deletion — because the
	// only question asked was "does cached still know this file alive?". The file
	// content was never compared with the tombstone it was answering.
	//
	// Rule: if the local bytes are EXACTLY the deleted version (sha256 matches the
	// tombstone), this is not a fresh local creation — it is the very copy the peer
	// deleted, and the deletion stands. Different bytes are still a real local
	// creation and are still resurrected (tests above).

	it("plans delete-local when cached also shows deleted but local content matches the tombstone", async () => {
		const content = "# Неделя 36\n\n### Work\n- [x] done\n";
		const tombstoneHash = await hashOf(content);

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "desktop",
			files: {
				"@Weekly/36.md": makeEntry({
					path: "@Weekly/36.md",
					sha256: tombstoneHash,
					version: 2,
					deleted: true,
					deletedBy: "desktop",
					deletedAt: 2500,
				}),
			},
		});

		const cachedManifest: SyncManifest = {
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "phone",
			files: {
				"@Weekly/36.md": makeEntry({
					path: "@Weekly/36.md",
					sha256: tombstoneHash,
					version: 2,
					deleted: true,
					deletedBy: "desktop",
					deletedAt: 2500,
				}),
			},
		};

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "@Weekly/36.md", mtime: 5000, content }]),
			{} as any,
			makeSettings(),
			cachedManifest,
		);

		const entry = plan.entries.find((e) => e.path === "@Weekly/36.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("delete-local");
	});

	it("plans delete-local when cached has no entry but local content matches the tombstone", async () => {
		const content = "same bytes as the deleted file";
		const tombstoneHash = await hashOf(content);

		mockedGetManifest.mockResolvedValue({
			schemaVersion: 1,
			lastUpdated: 3000,
			lastUpdatedBy: "desktop",
			files: {
				"@Weekly/36.md": makeEntry({
					path: "@Weekly/36.md",
					sha256: tombstoneHash,
					version: 2,
					deleted: true,
					deletedBy: "desktop",
					deletedAt: 2500,
				}),
			},
		});

		const cachedManifest: SyncManifest = {
			schemaVersion: 1,
			lastUpdated: 1000,
			lastUpdatedBy: "phone",
			files: {},
		};

		const plan = await computeSyncPlan(
			makeMockApp([{ path: "@Weekly/36.md", mtime: 5000, content }]),
			{} as any,
			makeSettings(),
			cachedManifest,
		);

		const entry = plan.entries.find((e) => e.path === "@Weekly/36.md");
		expect(entry).toBeDefined();
		expect(entry!.action).toBe("delete-local");
	});
});

describe("computeSyncPlan — cancellation", () => {
	it("throws SyncCancelledError when the signal is already aborted", async () => {
		mockedGetManifest.mockResolvedValue(null);
		const app = makeMockApp([{ path: "a.md", mtime: 1, content: "a" }]);
		const ctrl = new AbortController();
		ctrl.abort();

		await expect(
			computeSyncPlan(app, {} as any, makeSettings(), createEmptyManifest("phone"), undefined, ctrl.signal)
		).rejects.toBeInstanceOf(SyncCancelledError);
	});

	it("stops comparing files once the signal is aborted mid-scan", async () => {
		mockedGetManifest.mockResolvedValue(null);
		const files = [1, 2, 3, 4, 5].map((i) => ({ path: `n${i}.md`, mtime: i, content: `c${i}` }));
		const app = makeMockApp(files);
		const read = vi.spyOn(app.vault, "readBinary");
		const ctrl = new AbortController();

		await expect(
			computeSyncPlan(app, {} as any, makeSettings(), createEmptyManifest("phone"), (detail) => {
				if (detail === "Comparing files 2 / 5") ctrl.abort();
			}, ctrl.signal)
		).rejects.toBeInstanceOf(SyncCancelledError);
		expect(read.mock.calls.length).toBeLessThan(5);
	});
});

describe("computeSyncPlan — a refused certificate stops the plan at once", () => {
	// The reachability probe runs before the manifest download. When the
	// device refuses the endpoint's certificate there is nothing to plan:
	// the error must reach the user as a certificate problem, not as a
	// mysterious failure half-way through the file comparison.
	it("propagates the TLS failure from the probe without fetching the manifest", async () => {
		const tlsError = new Error("Trust anchor for certification path not found");
		mockedProbe.mockRejectedValueOnce(tlsError);
		mockedGetManifest.mockClear();

		const app = makeMockApp([{ path: "a.md", mtime: 1, content: "a" }]);
		// The probe only runs when an endpoint is configured.
		const settings = { ...makeSettings(), s3Endpoint: "https://s3.example.com" };

		await expect(
			computeSyncPlan(app, {} as any, settings, createEmptyManifest("phone"))
		).rejects.toBe(tlsError);
		expect(mockedGetManifest).not.toHaveBeenCalled();
	});
});
