import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FsVault } from "../../src/cli/fs-vault";
import { TFile, TFolder, normalizePath, Notice, setNoticeHandler } from "../../src/cli/shim-obsidian";

const ab = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const txt = (b: ArrayBuffer) => new TextDecoder().decode(b);

let root: string;
let vault: FsVault;
beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "fsvault-"));
	vault = new FsVault(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("shim", () => {
	it("normalizePath matches Obsidian", () => {
		expect(normalizePath("a\\b//c/")).toBe("a/b/c");
		expect(normalizePath("/a/b")).toBe("a/b");
		expect(normalizePath("")).toBe("/");
	});
	it("Notice goes to the handler", () => {
		const got: string[] = [];
		setNoticeHandler((m) => got.push(m));
		new Notice("hi");
		expect(got).toEqual(["hi"]);
	});
	it("String.contains polyfill exists", () => {
		expect("a/b".contains("/")).toBe(true);
	});
});

describe("FsVault", () => {
	it("lists files recursively, skipping hidden entries and keeping non-ASCII names", () => {
		mkdirSync(path.join(root, "a/b"), { recursive: true });
		mkdirSync(path.join(root, ".obsidian"));
		mkdirSync(path.join(root, ".trash"));
		writeFileSync(path.join(root, "a/b/Заметка.md"), "x");
		writeFileSync(path.join(root, "top.md"), "yy");
		writeFileSync(path.join(root, ".hidden.md"), "z");
		writeFileSync(path.join(root, ".obsidian/app.json"), "{}");
		writeFileSync(path.join(root, ".trash/old.md"), "o");
		const files = vault.getFiles();
		expect(files.map((f) => f.path).sort()).toEqual(["a/b/Заметка.md", "top.md"]);
		expect(files.every((f) => f instanceof TFile)).toBe(true);
		expect(files.find((f) => f.path === "top.md")!.stat.size).toBe(2);
	});

	it("getAbstractFileByPath returns TFile, TFolder, root, null", () => {
		mkdirSync(path.join(root, "d"));
		writeFileSync(path.join(root, "d/f.md"), "1");
		expect(vault.getAbstractFileByPath("d/f.md")).toBeInstanceOf(TFile);
		expect(vault.getAbstractFileByPath("d")).toBeInstanceOf(TFolder);
		expect(vault.getAbstractFileByPath("nope.md")).toBeNull();
		expect(vault.getAbstractFileByPath(".trash/x")).toBeNull();
		expect(vault.getAbstractFileByPath("/")!.isRoot).toBe(true);
	});

	it("mtime is an integer ms value", () => {
		writeFileSync(path.join(root, "f.md"), "1");
		utimesSync(path.join(root, "f.md"), 1700000000.123, 1700000000.123);
		const f = vault.getAbstractFileByPath("f.md") as TFile;
		expect(Number.isInteger(f.stat.mtime)).toBe(true);
		expect(f.stat.mtime).toBeGreaterThanOrEqual(1700000000122);
	});

	it("readBinary returns exactly the file bytes", async () => {
		writeFileSync(path.join(root, "f.bin"), Buffer.from([1, 2, 3, 4]));
		const f = vault.getAbstractFileByPath("f.bin") as TFile;
		const b = await vault.readBinary(f);
		expect(Array.from(new Uint8Array(b))).toEqual([1, 2, 3, 4]);
		expect(b.byteLength).toBe(4);
	});

	it("createBinary writes, returns TFile with stat, refuses to overwrite", async () => {
		const f = await vault.createBinary("n.md", ab("hello"));
		expect(f).toBeInstanceOf(TFile);
		expect(f.stat.size).toBe(5);
		expect(readFileSync(path.join(root, "n.md"), "utf8")).toBe("hello");
		await expect(vault.createBinary("n.md", ab("x"))).rejects.toThrow();
	});

	it("modifyBinary / modify update content and the TFile.stat in place", async () => {
		const f = await vault.createBinary("m.md", ab("a"));
		await vault.modifyBinary(f, ab("longer"));
		expect(f.stat.size).toBe(6);
		expect(txt(await vault.readBinary(f))).toBe("longer");
		await vault.modify(f, "txt!");
		expect(f.stat.size).toBe(4);
	});

	it("createFolder is recursive and idempotent", async () => {
		await vault.createFolder("x/y/z");
		await vault.createFolder("x/y/z");
		expect(vault.getAbstractFileByPath("x/y/z")).toBeInstanceOf(TFolder);
	});

	it("trash moves into .trash, keeps the path, never overwrites", async () => {
		await vault.createFolder("d");
		const f = await vault.createBinary("d/t.md", ab("one"));
		await vault.trash(f, true);
		expect(existsSync(path.join(root, "d/t.md"))).toBe(false);
		expect(readFileSync(path.join(root, ".trash/d/t.md"), "utf8")).toBe("one");
		const g = await vault.createBinary("d/t.md", ab("two"));
		await vault.trash(g, true);
		expect(readFileSync(path.join(root, ".trash/d/t.md"), "utf8")).toBe("one");
		expect(vault.getFiles()).toHaveLength(0);
	});

	it("delete removes files and empty folders; non-empty folder is left alone", async () => {
		await vault.createFolder("d/e");
		const f = await vault.createBinary("d/e/f.md", ab("1"));
		await vault.delete(vault.getAbstractFileByPath("d")!);
		expect(existsSync(path.join(root, "d"))).toBe(true);
		await vault.delete(f);
		await vault.delete(vault.getAbstractFileByPath("d/e")!);
		await vault.delete(vault.getAbstractFileByPath("d")!);
		expect(existsSync(path.join(root, "d"))).toBe(false);
	});

	it("refuses paths escaping the vault", async () => {
		await expect(vault.createBinary("../evil.md", ab("x"))).rejects.toThrow(/escapes vault/);
		expect(() => vault.abs("a/../../x")).toThrow();
	});

	it("ignores symlinks", () => {
		writeFileSync(path.join(root, "real.md"), "1");
		try {
			require("node:fs").symlinkSync(path.join(root, "real.md"), path.join(root, "link.md"));
		} catch (e: any) {
			// Windows without Developer Mode refuses to create symlinks (EPERM);
			// nothing to verify there — the walk is exercised on CI/macOS/Linux.
			if (e?.code === "EPERM" || e?.code === "EACCES") return;
			throw e;
		}
		expect(vault.getFiles().map((f) => f.path)).toEqual(["real.md"]);
		expect(vault.getAbstractFileByPath("link.md")).toBeNull();
	});
});
