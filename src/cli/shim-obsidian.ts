// Node implementation of the slice of the Obsidian API that the sync core
// (sync.ts, plan.ts, s3.ts, background.ts) uses. The CLI build aliases the
// "obsidian" module to this file. Derived from the shim in the myday project.
//
// Used by the core: TFile (instanceof + path/stat), normalizePath, Notice,
// requestUrl, and the vault methods listed in FsVault (see fs-vault.ts).

declare global {
	interface String {
		/** Obsidian extension used by sync.ts (`path.contains(...)`). */
		contains(search: string): boolean;
	}
}
if (!("contains" in String.prototype)) {
	Object.defineProperty(String.prototype, "contains", {
		value: function (this: string, search: string): boolean {
			return this.includes(search);
		},
		enumerable: false,
		configurable: true,
		writable: true,
	});
}

export class TAbstractFile {
	path = "";
	name = "";
	isRoot = false;
}

export class TFile extends TAbstractFile {
	stat = { mtime: 0, ctime: 0, size: 0 };
	constructor(path: string, mtime: number, size: number) {
		super();
		this.path = path;
		this.name = path.slice(path.lastIndexOf("/") + 1);
		this.stat = { mtime, ctime: mtime, size };
	}
}

export class TFolder extends TAbstractFile {
	constructor(path: string) {
		super();
		this.path = path;
		this.name = path.slice(path.lastIndexOf("/") + 1);
	}
}

export interface Vault {
	getFiles(): TFile[];
	getAbstractFileByPath(path: string): TAbstractFile | null;
	readBinary(file: TFile): Promise<ArrayBuffer>;
	createBinary(path: string, data: ArrayBuffer): Promise<TFile>;
	modifyBinary(file: TFile, data: ArrayBuffer): Promise<void>;
	modify(file: TFile, data: string): Promise<void>;
	trash(file: TAbstractFile, system: boolean): Promise<void>;
	delete(file: TAbstractFile): Promise<void>;
	createFolder(path: string): Promise<TFolder>;
}

export interface App {
	vault: Vault;
}

export const Platform = { isMobile: false };

// The CLI imports settings.ts for getRequestTimeoutMs only, but that module
// also declares the settings tab, which extends PluginSettingTab. The tab is
// never instantiated outside Obsidian, so stubs are enough to satisfy the
// import — the same trick the test mock uses.
export class PluginSettingTab {}
export class Setting {}

/** Same normalisation as Obsidian: forward slashes, no duplicate/leading/trailing slashes. */
export function normalizePath(path: string): string {
	const p = path
		.replace(/[\\/]+/g, "/")
		.replace(/[\u00A0\u202F]/g, " ")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	return p === "" ? "/" : p;
}

type NoticeHandler = (message: string) => void;
let noticeHandler: NoticeHandler = () => undefined;
export function setNoticeHandler(h: NoticeHandler): void {
	noticeHandler = h;
}
export class Notice {
	constructor(message: string) {
		noticeHandler(message);
	}
}

export interface RequestUrlParam {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: ArrayBuffer | string;
	throw?: boolean;
}
export interface RequestUrlResponse {
	status: number;
	headers: Record<string, string>;
	arrayBuffer: ArrayBuffer;
}

export async function requestUrl(p: RequestUrlParam): Promise<RequestUrlResponse> {
	const resp = await fetch(p.url, {
		method: p.method ?? "GET",
		headers: p.headers ?? {},
		body: p.body as BodyInit | undefined,
		cache: "no-store",
	});
	const headers: Record<string, string> = {};
	resp.headers.forEach((v, k) => {
		headers[k] = v;
	});
	return { status: resp.status, headers, arrayBuffer: await resp.arrayBuffer() };
}
