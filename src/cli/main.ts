import { promises as fsp } from "node:fs";
import * as path from "node:path";
import { setNoticeHandler } from "./shim-obsidian";
import { HELP, UsageError, resolveOptions, type CliOptions } from "./config";
import { runHeadlessSync } from "./headless";
import { describeError } from "../s3";

const ts = () => new Date().toISOString();
const out = (line: string) => process.stderr.write(`${ts()} ${line}\n`);

/** One process per state file: O_EXCL lock file holding the pid; a dead pid's lock is taken over. */
async function acquireProcessLock(statePath: string): Promise<() => Promise<void>> {
	const lockPath = `${statePath}.lock`;
	await fsp.mkdir(path.dirname(lockPath), { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await fsp.writeFile(lockPath, String(process.pid), { flag: "wx" });
			return () => fsp.rm(lockPath, { force: true });
		} catch (e: any) {
			if (e?.code !== "EEXIST") throw e;
			const pid = Number(await fsp.readFile(lockPath, "utf8").catch(() => "0"));
			let alive = false;
			try {
				if (pid > 0) {
					process.kill(pid, 0);
					alive = true;
				}
			} catch (err: any) {
				alive = err?.code === "EPERM";
			}
			if (alive) throw new UsageError(`Another s3sync-cli (pid ${pid}) is running for this vault`);
			await fsp.rm(lockPath, { force: true });
		}
	}
	throw new UsageError(`Cannot acquire ${lockPath}`);
}

async function once(o: CliOptions, signal: AbortSignal, dryRun: boolean, resetState: boolean): Promise<number> {
	const outcome = await runHeadlessSync({
		vaultRoot: o.vault,
		settings: o.settings,
		statePath: o.statePath,
		applyDeletions: o.applyDeletions,
		dryRun,
		resetState,
		signal,
		log: o.verbose ? out : undefined,
	});
	const counts: Record<string, number> = {};
	for (const e of outcome.plan.entries) counts[e.action] = (counts[e.action] ?? 0) + 1;
	if (dryRun) {
		out(`plan: ${outcome.plan.entries.length} change(s) ${JSON.stringify(counts)}`);
		for (const e of outcome.plan.entries) out(`  ${e.action} ${e.path}`);
		return 0;
	}
	if (outcome.cancelled) {
		out("sync cancelled");
		return 1;
	}
	const r = outcome.result;
	out(
		`sync done: plan=${outcome.plan.entries.length} pulled=${r.pulled} pushed=${r.pushed} ` +
			`conflicts=${r.conflicts} deferredDeletions=${r.deferredDeletions} errors=${r.errors.length}`
	);
	for (const e of r.errors) out(`  error: ${e}`);
	return r.errors.length ? 1 : 0;
}

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
	});

async function main(): Promise<number> {
	let o: CliOptions;
	try {
		o = resolveOptions(process.argv.slice(2));
	} catch (e: any) {
		if (e instanceof UsageError) {
			process.stderr.write(`${e.message}\n\n${HELP}`);
			return 2;
		}
		throw e;
	}
	if (o.command === "help") {
		process.stdout.write(HELP);
		return 0;
	}
	setNoticeHandler((m) => out(`notice: ${m.replace(/\n/g, " | ")}`));
	// eslint-disable-next-line no-console
	if (!o.verbose) console.debug = () => undefined;

	const ctl = new AbortController();
	for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => ctl.abort());

	let release: (() => Promise<void>) | null = null;
	try {
		if (o.command !== "plan") release = await acquireProcessLock(o.statePath);
		out(`vault=${o.vault} device=${o.settings.deviceName} s3=${o.settings.s3Bucket}/${o.settings.s3Prefix}`);
		if (o.command === "watch") {
			let first = true;
			for (;;) {
				try {
					await once(o, ctl.signal, false, first && o.resetState);
				} catch (e: any) {
					if (e instanceof UsageError) throw e;
					// The terminal has room for the whole story, and it is
					// pipeable — a long report beats a one-line summary here.
					const report = describeError(e);
					out(`sync failed: ${report.message}`);
					for (const line of report.fullText.split("\n").slice(1)) {
						out(line ? `  ${line}` : "");
					}
				}
				first = false;
				if (ctl.signal.aborted) return 0;
				await sleep(o.intervalSec * 1000, ctl.signal);
				if (ctl.signal.aborted) return 0;
			}
		}
		return await once(o, ctl.signal, o.command === "plan", o.resetState);
	} catch (e: any) {
		// A refused certificate carries a fix list; the terminal has room for it.
		const report = describeError(e);
		out(`failed: ${report.message}`);
		for (const line of report.fullText.split("\n").slice(1)) {
			out(line ? `  ${line}` : "");
		}
		return e instanceof UsageError ? 2 : 1;
	} finally {
		await release?.();
	}
}

main().then((code) => process.exit(code));
