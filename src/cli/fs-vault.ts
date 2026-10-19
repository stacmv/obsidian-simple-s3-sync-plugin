// Filesystem-backed implementation of the Obsidian Vault API subset used by the
// sync core. Mirrors Obsidian semantics where the core depends on them:
//  - hidden entries (any path segment starting with ".") are not part of the vault
//    (Obsidian does not index .obsidian, .trash, .git ...);
//  - createBinary fails if the file exists;
//  - modify*/create* refresh TFile.stat in place (the core reads file.stat afterwards);
//  - trash() moves into <vault>/.trash (Obsidian's "move to vault trash" mode).
import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { TAbstractFile, TFile, TFolder, normalizePath, type Vault } from "./shim-obsidian";

export class FsVault implements Vault {
	readonly root: string;

	constructor(root: string) {
		this.root = path.resolve(root);
	}

	/** Absolute path for a vault-relative path; refuses anything escaping the root. */
	abs(rel: string): string {
		const n = normalizePath(rel);
		const full = n === "/" ? this.root : path.resolve(this.root, n);
		if (full !== this.root && !full.startsWith(this.root + path.sep)) {
			throw new Error(`Path escapes vault: ${rel}`);
		}
		return full;
	}

	private static isHidden(rel: string): boolean {
		return rel.split("/").some((seg) => seg.startsWith("."));
	}

	private makeFile(rel: string, st: { mtimeMs: number; birthtimeMs: number; size: number }): TFile {
		const f = new TFile(rel, Math.floor(st.mtimeMs), st.size);
		f.stat.ctime = Math.floor(st.birthtimeMs || st.mtimeMs);
		return f;
	}

	private async refreshStat(file: TFile): Promise<void> {
		const st = await fsp.stat(this.abs(file.path));
		file.stat.mtime = Math.floor(st.mtimeMs);
		file.stat.size = st.size;
	}

	/** Synchronous in the Obsidian API, so the scan is synchronous too. */
	getFiles(): TFile[] {
		const out: TFile[] = [];
		const walk = (relDir: string) => {
			const dirAbs = relDir ? path.join(this.root, relDir) : this.root;
			for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
				if (ent.name.startsWith(".")) continue;
				const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
				if (ent.isDirectory()) walk(rel);
				else if (ent.isFile()) out.push(this.makeFile(rel, fs.statSync(path.join(dirAbs, ent.name))));
			}
		};
		walk("");
		return out;
	}

	getAbstractFileByPath(p: string): TAbstractFile | null {
		const rel = normalizePath(p);
		if (rel === "/") {
			const root = new TFolder("/");
			root.isRoot = true;
			return root;
		}
		if (FsVault.isHidden(rel)) return null;
		let st;
		try {
			st = fs.lstatSync(this.abs(rel));
		} catch {
			return null;
		}
		if (st.isDirectory()) return new TFolder(rel);
		if (st.isFile()) return this.makeFile(rel, st);
		return null;
	}

	async readBinary(file: TFile): Promise<ArrayBuffer> {
		const buf = await fsp.readFile(this.abs(file.path));
		return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
	}

	async createBinary(p: string, data: ArrayBuffer): Promise<TFile> {
		const rel = normalizePath(p);
		await fsp.writeFile(this.abs(rel), new Uint8Array(data), { flag: "wx" });
		const f = new TFile(rel, 0, 0);
		await this.refreshStat(f);
		return f;
	}

	async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
		await fsp.writeFile(this.abs(file.path), new Uint8Array(data));
		await this.refreshStat(file);
	}

	async modify(file: TFile, data: string): Promise<void> {
		await fsp.writeFile(this.abs(file.path), data, "utf8");
		await this.refreshStat(file);
	}

	async createFolder(p: string): Promise<TFolder> {
		const rel = normalizePath(p);
		await fsp.mkdir(this.abs(rel), { recursive: true });
		return new TFolder(rel);
	}

	/** Moves the entry into <vault>/.trash, keeping its relative path; avoids overwriting. */
	async trash(file: TAbstractFile, _system: boolean): Promise<void> {
		const src = this.abs(file.path);
		let dest = path.join(this.root, ".trash", normalizePath(file.path));
		await fsp.mkdir(path.dirname(dest), { recursive: true });
		const exists = await fsp.stat(dest).then(() => true, () => false);
		if (exists) {
			const ext = path.extname(dest);
			dest = `${dest.slice(0, dest.length - ext.length)} ${Date.now()}${ext}`;
		}
		await fsp.rename(src, dest);
	}

	/** Files are removed; folders only when empty (a non-empty folder is left alone). */
	async delete(file: TAbstractFile): Promise<void> {
		const target = this.abs(file.path);
		if (file instanceof TFolder) {
			try {
				await fsp.rmdir(target);
			} catch (e: any) {
				if (e?.code !== "ENOTEMPTY" && e?.code !== "ENOENT") throw e;
			}
		} else {
			await fsp.unlink(target);
		}
	}
}
