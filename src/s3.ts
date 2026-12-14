import {
	S3Client,
	GetObjectCommand,
	PutObjectCommand,
	CopyObjectCommand,
	DeleteObjectCommand,
	ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { requestUrl } from "obsidian";
import { checkAborted, SyncCancelledError } from "./cancel";
import type { SyncManifest, SyncLock } from "./manifest";

export type { S3Client };
export { S3Client as S3ClientClass } from "@aws-sdk/client-s3";

// ---------------------------------------------------------------------------
// Request plumbing: deadlines, quick retries, cancellation
// ---------------------------------------------------------------------------
//
// Obsidian's requestUrl has no timeout of its own. When the endpoint stops
// answering — a dead S3 node, or a VPN/proxy tunnel that silently drops the
// flow — the promise stays pending for minutes (OS TCP connect retries), and
// because sync issues its requests one after another, a single blackholed
// request stalls the whole run with no feedback: "as if there were no
// connection" (incident 2026-12-14). Cancel did not help either — the abort was
// only observed between requests, so the user had to wait out the same stall
// before retrying, and the retry then usually went through.
//
// So every attempt here gets a deadline and a couple of quick retries, and the
// run's AbortSignal drops an in-flight request immediately.
//
// Timeouts are per attempt, not per logical operation: a request that times out
// is retried on a fresh connection, which is exactly what made "cancel and
// press Sync again" work by hand.

/** Deadline for one attempt when settings do not say otherwise. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** Reachability probe: short deadline, because it exists to fail fast. */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

/** Attempts per request: the first try plus two retries. */
export const DEFAULT_REQUEST_ATTEMPTS = 3;

/** Backoff between attempts. Short on purpose: a stuck socket is not a queue. */
const RETRY_DELAYS_MS = [500, 1_500];

/**
 * Serialisation is slower than this on a healthy link, so it is only used to
 * stretch the deadline of requests that carry a body: bytes / 64 ≈ ms at a
 * 64 KB/s floor. Without it a slow uplink would time out on large attachments.
 */
const BYTES_PER_MS = 64;

/** Status codes worth another attempt: S3 throttling and gateway hiccups. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
	return RETRYABLE_STATUS.has(status);
}

export function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/**
 * The probe must be much faster than a regular request: its whole job is to
 * tell the user "no connection" before a sync can stall.
 */
export function probeTimeoutMs(requestTimeoutMs: number): number {
	return Math.max(1000, Math.min(DEFAULT_PROBE_TIMEOUT_MS, Math.round(requestTimeoutMs / 2)));
}

function formatSeconds(ms: number): string {
	const seconds = ms / 1000;
	return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

export class S3RequestTimeoutError extends Error {
	constructor(readonly url: string, readonly timeoutMs: number) {
		super(`${hostOf(url) || "S3 endpoint"} did not respond within ${formatSeconds(timeoutMs)}`);
		this.name = "S3RequestTimeoutError";
	}
}

/**
 * The endpoint could not be reached at all. Raised by the pre-flight probe so
 * the user sees "cannot reach <host>" instead of a stalled progress bar.
 */
export class S3UnreachableError extends Error {
	constructor(
		readonly endpoint: string,
		readonly timeoutMs: number,
		readonly attempts: number,
		readonly cause?: unknown
	) {
		const host = hostOf(endpoint) || "S3 endpoint";
		const detail = cause instanceof Error && cause.message ? ` (${cause.message})` : "";
		super(
			`Cannot reach ${host}: no answer within ${formatSeconds(timeoutMs)} ` +
				`after ${attempts} attempt${attempts === 1 ? "" : "s"}${detail}. ` +
				`Check the internet connection, VPN/proxy rules and the endpoint address.`
		);
		this.name = "S3UnreachableError";
	}
}

/** Per-client request state: the current run's abort signal and policy overrides. */
export interface RequestSession {
	signal?: AbortSignal;
	/** Overrides the client's per-attempt deadline (used for the lock release). */
	timeoutMs?: number;
	/** Overrides the client's attempts per request. */
	attempts?: number;
}

export interface RequestHandlerOptions {
	/** Deadline for one attempt. */
	timeoutMs?: number;
	session?: RequestSession;
}

/** Sleep that resolves early when the run is cancelled. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * Runs `work` with a deadline and an abort hook. A request abandoned this way
 * keeps running inside Electron, so its eventual outcome is swallowed.
 */
export function withDeadline<T>(
	work: () => Promise<T>,
	timeoutMs: number,
	signal?: AbortSignal,
	url = ""
): Promise<T> {
	const pending = Promise.resolve().then(work);
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		let onAbort: (() => void) | undefined;

		const settle = (finish: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (onAbort) signal?.removeEventListener("abort", onAbort);
			finish();
		};

		const timer = setTimeout(
			() => settle(() => reject(new S3RequestTimeoutError(url, timeoutMs))),
			timeoutMs
		);
		if (signal) {
			onAbort = () => settle(() => reject(new SyncCancelledError()));
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) settle(() => reject(new SyncCancelledError()));
		}

		pending.then(
			(value) => settle(() => resolve(value)),
			(error) => settle(() => reject(error))
		);
		// Never surface the abandoned attempt as an unhandled rejection.
		pending.catch(() => undefined);
	});
}

export interface RetryOptions<T> {
	timeoutMs: number;
	attempts?: number;
	signal?: AbortSignal;
	url?: string;
	/** Retry when the answer itself looks transient (5xx, 429). */
	isRetryable?: (value: T) => boolean;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Attempts `work` up to `attempts` times. Transport errors and timeouts are
 * retried with a short backoff; cancellation stops everything immediately.
 * The last attempt's failure (or retryable answer) is returned to the caller.
 */
export async function withRetries<T>(
	work: () => Promise<T>,
	options: RetryOptions<T>
): Promise<T> {
	const attempts = Math.max(1, options.attempts ?? DEFAULT_REQUEST_ATTEMPTS);
	const sleep = options.sleep ?? sleepUnlessAborted;
	let lastError: unknown;

	for (let attempt = 1; attempt <= attempts; attempt++) {
		checkAborted(options.signal);
		try {
			const value = await withDeadline(work, options.timeoutMs, options.signal, options.url);
			if (!options.isRetryable?.(value) || attempt === attempts) return value;
		} catch (error) {
			if (error instanceof SyncCancelledError) throw error;
			lastError = error;
			if (attempt === attempts) throw error;
		}
		const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
		await sleep(delay, options.signal);
	}

	throw lastError ?? new Error("S3 request failed");
}

/**
 * Fast reachability check against the endpoint itself (unsigned HEAD, no
 * credentials, no S3 semantics). Any HTTP answer — even 403/404 — proves the
 * host is reachable; only a timeout or a transport error means "no connection".
 */
export async function probeConnection(
	endpoint: string,
	options: { timeoutMs?: number; attempts?: number; signal?: AbortSignal } = {}
): Promise<{ status: number; elapsedMs: number }> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const attempts = options.attempts ?? 2;
	const started = Date.now();
	try {
		const response = await withRetries(
			() =>
				requestUrl({
					url: endpoint,
					method: "HEAD",
					headers: { "cache-control": "no-cache", pragma: "no-cache" },
					throw: false,
				}),
			{
				timeoutMs,
				attempts,
				signal: options.signal,
				url: endpoint,
				isRetryable: (response) => isRetryableStatus(response.status),
			}
		);
		return { status: response.status, elapsedMs: Date.now() - started };
	} catch (error) {
		if (error instanceof SyncCancelledError) throw error;
		throw new S3UnreachableError(endpoint, timeoutMs, attempts, error);
	}
}

/**
 * Custom request handler that uses Obsidian's requestUrl to bypass CORS.
 * Obsidian's requestUrl uses Electron's net module on desktop and
 * native HTTP on mobile — both bypass browser CORS restrictions.
 */
function buildUrl(request: any): string {
	// AWS SDK v3 HttpRequest has: protocol, hostname, port, path, query
	if (typeof request.url === "string") return request.url;

	const protocol = request.protocol ?? "https:";
	const hostname = request.hostname ?? "";
	const port = request.port ? `:${request.port}` : "";
	const path = request.path ?? "/";

	let url = `${protocol}//${hostname}${port}${path}`;

	// Append query string
	if (request.query && typeof request.query === "object") {
		const params = new URLSearchParams();
		for (const [k, v] of Object.entries(request.query)) {
			if (v != null) params.append(k, String(v));
		}
		const qs = params.toString();
		if (qs) url += `?${qs}`;
	}

	return url;
}

export function obsidianRequestHandler(options: RequestHandlerOptions = {}) {
	const session = options.session ?? {};
	const baseTimeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	return {
		handle: async (request: any) => {
			const url = buildUrl(request);

			const headers: Record<string, string> = {};
			if (request.headers) {
				for (const [k, v] of Object.entries(request.headers)) {
					if (v != null) headers[k] = String(v);
				}
			}
			// Remove headers that cause issues with Obsidian's requestUrl
			delete headers["content-length"];
			delete headers["Content-Length"];
			// host header is set automatically
			delete headers["host"];
			delete headers["Host"];
			// Opt out of HTTP caching. S3 responses carry no Cache-Control, so
			// Electron applies heuristic caching and can serve a stale
			// .sync-manifest.json — a time-reversed manifest resurrects old
			// tombstones and plans phantom deletions (incident 2026-07-28).
			// These headers are not SigV4-signed, so the signature stays valid.
			headers["cache-control"] = "no-cache";
			headers["pragma"] = "no-cache";

			let body: ArrayBuffer | undefined;
			if (request.body) {
				if (request.body instanceof Uint8Array) {
					body = request.body.buffer.slice(
						request.body.byteOffset,
						request.body.byteOffset + request.body.byteLength
					) as ArrayBuffer;
				} else if (typeof request.body === "string") {
					body = new TextEncoder().encode(request.body).buffer as ArrayBuffer;
				} else if (request.body instanceof ArrayBuffer) {
					body = request.body;
				}
			}

			const method = request.method ?? "GET";

			// Size-aware deadline: a body needs time to travel, a bare request
			// does not. Anything that stalls beyond this is treated as a dead
			// connection and retried on a fresh socket.
			const timeoutMs =
				(session.timeoutMs ?? baseTimeoutMs) +
				Math.ceil((body?.byteLength ?? 0) / BYTES_PER_MS);
			const attempts = session.attempts ?? DEFAULT_REQUEST_ATTEMPTS;

			console.debug(`[S3 Sync] ${method} ${url}`);

			const resp = await withRetries(
				() =>
					requestUrl({
						url,
						method,
						headers,
						body: body,
						throw: false,
					}),
				{
					timeoutMs,
					attempts,
					signal: session.signal,
					url,
					isRetryable: (response) => isRetryableStatus(response.status),
				}
			);

			const responseHeaders: Record<string, string> = {};
			for (const [k, v] of Object.entries(resp.headers ?? {})) {
				responseHeaders[k.toLowerCase()] = v;
			}

			return {
				response: {
					statusCode: resp.status,
					headers: responseHeaders,
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array(resp.arrayBuffer));
							controller.close();
						},
					}),
				},
			};
		},
	};
}

/** Per-client request sessions, keyed by the client that owns them. */
const clientSessions = new WeakMap<object, RequestSession>();

export interface CreateS3ClientOptions {
	/** Deadline for one attempt (the probe uses its own, shorter one). */
	requestTimeoutMs?: number;
}

export function createS3Client(
	endpoint: string,
	region: string,
	accessKey: string,
	secretKey: string,
	options: CreateS3ClientOptions = {}
): S3Client {
	const session: RequestSession = {};
	const client = new S3Client({
		endpoint,
		region,
		credentials: {
			accessKeyId: accessKey,
			secretAccessKey: secretKey,
		},
		forcePathStyle: true,
		// Retries live in the request handler so they share its deadline; letting
		// the SDK retry on top of them would multiply every stall.
		maxAttempts: 1,
		requestHandler: obsidianRequestHandler({
			timeoutMs: options.requestTimeoutMs,
			session,
		}) as any,
	});
	clientSessions.set(client, session);
	return client;
}

/**
 * Wires a sync run's AbortSignal into the request layer: cancelling the run
 * rejects the in-flight requestUrl instead of waiting out its deadline.
 * Pass no signal to detach (e.g. before a best-effort lock release).
 */
export function setRequestSignal(client: S3Client, signal?: AbortSignal): void {
	const session = clientSessions.get(client);
	if (session) session.signal = signal;
}

/**
 * Runs `work` with a tighter request policy — used for the final lock release,
 * which must be quick even when the network has just gone away.
 */
export async function withRequestPolicy<T>(
	client: S3Client,
	policy: { timeoutMs?: number; attempts?: number },
	work: () => Promise<T>
): Promise<T> {
	const session = clientSessions.get(client);
	if (!session) return work();
	const previous = { timeoutMs: session.timeoutMs, attempts: session.attempts };
	Object.assign(session, policy);
	try {
		return await work();
	} finally {
		session.timeoutMs = previous.timeoutMs;
		session.attempts = previous.attempts;
	}
}

function key(prefix: string, path: string): string {
	return prefix ? `${prefix}/${path}` : path;
}

async function getObject(
	client: S3Client,
	bucket: string,
	objectKey: string
): Promise<Uint8Array | null> {
	try {
		const resp = await client.send(
			new GetObjectCommand({ Bucket: bucket, Key: objectKey })
		);
		return resp.Body
			? new Uint8Array(await resp.Body.transformToByteArray())
			: null;
	} catch (e: any) {
		if (e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404)
			return null;
		throw e;
	}
}

async function putObject(
	client: S3Client,
	bucket: string,
	objectKey: string,
	data: Uint8Array | string
): Promise<void> {
	await client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: objectKey,
			Body: typeof data === "string" ? new TextEncoder().encode(data) : data,
		})
	);
}

async function deleteObject(
	client: S3Client,
	bucket: string,
	objectKey: string
): Promise<void> {
	try {
		await client.send(
			new DeleteObjectCommand({ Bucket: bucket, Key: objectKey })
		);
	} catch {
		// ignore delete failures
	}
}

// --- Manifest ---

export async function getManifest(
	client: S3Client,
	bucket: string,
	prefix: string
): Promise<SyncManifest | null> {
	const data = await getObject(client, bucket, key(prefix, ".sync-manifest.json"));
	if (!data) return null;
	return JSON.parse(new TextDecoder().decode(data));
}

export async function putManifest(
	client: S3Client,
	bucket: string,
	prefix: string,
	manifest: SyncManifest
): Promise<void> {
	await putObject(
		client,
		bucket,
		key(prefix, ".sync-manifest.json"),
		JSON.stringify(manifest, null, 2)
	);
}

// --- Lock ---

export async function getLock(
	client: S3Client,
	bucket: string,
	prefix: string
): Promise<SyncLock | null> {
	const data = await getObject(client, bucket, key(prefix, ".sync-lock.json"));
	if (!data) return null;
	return JSON.parse(new TextDecoder().decode(data));
}

export async function putLock(
	client: S3Client,
	bucket: string,
	prefix: string,
	lock: SyncLock
): Promise<void> {
	await putObject(
		client,
		bucket,
		key(prefix, ".sync-lock.json"),
		JSON.stringify(lock)
	);
}

export async function deleteLock(
	client: S3Client,
	bucket: string,
	prefix: string
): Promise<void> {
	await deleteObject(client, bucket, key(prefix, ".sync-lock.json"));
}

// --- Files ---

export async function downloadFile(
	client: S3Client,
	bucket: string,
	prefix: string,
	path: string
): Promise<Uint8Array | null> {
	return getObject(client, bucket, key(prefix, path));
}

export async function uploadFile(
	client: S3Client,
	bucket: string,
	prefix: string,
	path: string,
	data: Uint8Array
): Promise<void> {
	await putObject(client, bucket, key(prefix, path), data);
}

// --- Ancestors (for 3-way merge) ---

export async function getAncestor(
	client: S3Client,
	bucket: string,
	prefix: string,
	hash: string
): Promise<Uint8Array | null> {
	return getObject(client, bucket, key(prefix, `.sync-ancestors/${hash}`));
}

export async function putAncestor(
	client: S3Client,
	bucket: string,
	prefix: string,
	hash: string,
	data: Uint8Array
): Promise<void> {
	await putObject(client, bucket, key(prefix, `.sync-ancestors/${hash}`), data);
}

// --- Soft delete ---

export async function softDeleteFile(
	client: S3Client,
	bucket: string,
	prefix: string,
	path: string,
	deviceName: string
): Promise<void> {
	const src = key(prefix, path);
	const ts = new Date().toISOString().replace(/[:.]/g, "-");
	const dst = key(prefix, `_trash/${path}.${deviceName}.${ts}`);
	try {
		await client.send(
			new CopyObjectCommand({
				Bucket: bucket,
				CopySource: `${bucket}/${src}`,
				Key: dst,
			})
		);
	} catch {
		// source may not exist in S3 yet, that's fine
	}
	await deleteObject(client, bucket, src);
}

// --- List ---

export async function listKeys(
	client: S3Client,
	bucket: string,
	prefix: string
): Promise<string[]> {
	const keys: string[] = [];
	let continuationToken: string | undefined;
	do {
		const resp = await client.send(
			new ListObjectsV2Command({
				Bucket: bucket,
				Prefix: prefix ? `${prefix}/` : "",
				ContinuationToken: continuationToken,
			})
		);
		for (const obj of resp.Contents ?? []) {
			if (obj.Key) keys.push(obj.Key);
		}
		continuationToken = resp.NextContinuationToken;
	} while (continuationToken);
	return keys;
}
