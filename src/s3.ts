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

// ---------------------------------------------------------------------------
// TLS trust failures
// ---------------------------------------------------------------------------
//
// A handshake that the device's certificate store rejects is NOT a network
// problem: the endpoint answered, the chain was simply not trusted. The
// platforms word it differently — Android's Conscrypt says "Trust anchor for
// certification path not found", iOS says "the certificate is not trusted",
// Chromium says "ERR_CERT_AUTHORITY_INVALID" — and the plugin folded all of
// them into "Cannot reach host: no answer within 5s ... Check the internet
// connection", which sent the reader after the router instead of after the
// certificate chain.
//
// The HTTP API does not expose the chain the endpoint presented, so the
// message names the host, the reason and the ways out. Which root a given
// endpoint chains to is provider-specific: scripts/s3-chain.mjs prints it.

/** Why a TLS handshake was refused. */
export type TlsFailureReason =
	/** The device does not trust the root the chain ends at. */
	| "untrusted-root"
	/** The certificate does not cover this host name. */
	| "hostname-mismatch"
	/** The certificate is outside its validity window. */
	| "expired";

/**
 * Signature of a rejected certificate, grouped by reason.
 *
 * Order matters: the more specific reasons are tested first, because a JVM
 * expiry failure also arrives wrapped in a CertPathValidatorException, which
 * on its own says nothing about the cause.
 */
const TLS_SIGNATURES: ReadonlyArray<readonly [TlsFailureReason, readonly RegExp[]]> = [
	[
		"expired",
		[
			/err_cert_date_invalid/i,
			/certificatenotyetvalid/i,
			/notvalidexception/i,
			/certificate (?:has )?expired/i,
			/certificate_expired/i,
		],
	],
	[
		"hostname-mismatch",
		[
			/err_cert_common_name_invalid/i,
			/errsslhostnamemismatch/i,
			/no subject alternative names/i,
			/hostname mismatch/i,
			/doesn't match (?:the )?(?:alternative name|common name)/i,
		],
	],
	[
		"untrusted-root",
		[
			/trust anchor for certification path not found/i,
			/unable to find valid certification path/i,
			/unable to get local issuer certificate/i,
			/unable to verify the first certificate/i,
			/self[- ]signed certificate/i,
			/err_cert_authority_invalid/i,
			/certificate is not trusted/i,
			/nsurlerrordomainservercertificateuntrusted/i,
			/certificate verify failed/i,
		],
	],
];

/** One link of an error chain: its message and its class name. */
interface ErrorLink {
	message: string;
	name: string;
}

/** Every link of the error chain, outermost first. */
function errorChain(error: unknown): ErrorLink[] {
	const links: ErrorLink[] = [];
	let current: any = error;
	for (let depth = 0; depth < 4 && current != null; depth++) {
		if (typeof current === "string") {
			links.push({ message: current, name: "" });
			break;
		}
		if (current instanceof Error) {
			links.push({ message: current.message ?? "", name: current.name ?? "" });
			current = current.cause;
			continue;
		}
		if (typeof current === "object") {
			const message =
				["message", "reason", "detail", "code"]
					.map((key) => current[key])
					.find((value) => typeof value === "string") ?? "";
			links.push({ message, name: current.name ?? "" });
			current = current.cause;
			continue;
		}
		links.push({ message: String(current), name: "" });
		break;
	}
	return links;
}

/**
 * The reason a TLS handshake was refused, or null when the failure is
 * something else (a timeout, a refused connection, an HTTP error).
 */
export function classifyTlsFailure(error: unknown): TlsFailureReason | null {
	const text = errorChain(error)
		.map((link) => [link.message, link.name].filter(Boolean).join(" | "))
		.join(" | ");
	if (!text) return null;
	for (const [reason, patterns] of TLS_SIGNATURES) {
		if (patterns.some((pattern) => pattern.test(text))) return reason;
	}
	return null;
}

/**
 * The most specific message of the chain — what the platform actually said.
 *
 * The deepest link carries the specifics ("Trust anchor for certification path
 * not found"), while the outermost one is often a wrapper ("fetch failed").
 * The class name is only a fallback: on its own it says nothing.
 */
function tlsDetail(error: unknown): string {
	const links = errorChain(error);
	const deepest = links[links.length - 1];
	let detail = deepest?.message?.trim() ?? "";
	if (!detail) {
		// No message: the class name may still carry the reason.
		for (let i = links.length - 1; i >= 0; i--) {
			if (links[i].message.trim()) {
				detail = links[i].message.trim();
				break;
			}
		}
	}
	if (!detail) detail = deepest?.name?.trim() || "the handshake was refused";
	return detail.length > 160 ? `${detail.slice(0, 157)}...` : detail;
}

/**
 * The one line that fits a dialog: what happened, in a few words.
 *
 * A dialog on a phone has room for a headline and a couple of short lines,
 * nothing more. The long explanation goes into the clipboard instead
 * (S3TlsTrustError.fullText).
 */
function tlsTrustHeadline(endpoint: string, reason: TlsFailureReason): string {
	const host = hostOf(endpoint) || endpoint;
	switch (reason) {
		case "hostname-mismatch":
			return `Certificate does not match ${host}`;
		case "expired":
			return `Certificate of ${host} is expired`;
		default:
			return `Certificate of ${host} is not trusted by this device`;
	}
}

/**
 * The short lines shown under the headline: the cause and the way out.
 *
 * One line each, no sentences that need a paragraph of their own — the
 * detail belongs in the copied text, not in the dialog.
 */
function tlsTrustAdvice(reason: TlsFailureReason): string[] {
	switch (reason) {
		case "hostname-mismatch":
			return [
				"The endpoint answered, but the certificate is for a different name.",
				"Fix: correct the endpoint address in the plugin settings.",
			];
		case "expired":
			return [
				"The endpoint answered, but the certificate is out of date.",
				"Fix: check the device's date and time, or wait for a renewal.",
			];
		default:
			return [
				"The endpoint answered, but this device does not trust the root its certificate chain ends at.",
				"Fix, most likely first:",
				"1. Update the OS — certificate roots ship with OS updates.",
				"2. Use another endpoint host for the same bucket (same bucket, keys and region).",
				"3. Install that root into the system certificate store.",
			];
	}
}

/**
 * A handshake the device refused to trust.
 *
 * Distinct from S3UnreachableError (nothing answered) and from
 * S3RequestTimeoutError (the answer never came): here the endpoint answered
 * and the certificate was the problem.
 */
export class S3TlsTrustError extends Error {
	/** Short lines for a dialog. */
	readonly advice: string[];

	constructor(
		readonly endpoint: string,
		readonly reason: TlsFailureReason,
		readonly detail: string
	) {
		super(tlsTrustHeadline(endpoint, reason));
		this.name = "S3TlsTrustError";
		this.advice = tlsTrustAdvice(reason);
	}

	/**
	 * The whole story in one block, for the clipboard.
	 *
	 * A dialog cannot hold this and a phone makes selecting text in a small
	 * window painful, so the user copies it instead — to a bug report, to
	 * chat, to themselves in half an hour.
	 */
	get fullText(): string {
		const lines = [
			this.message,
			"",
			`Endpoint: ${this.endpoint}`,
			`Reason: ${this.reason}`,
			`Platform said: ${this.detail}`,
			"",
		];
		if (this.reason === "untrusted-root") {
			lines.push(
				"The endpoint answered, but the device's certificate store does not trust the root the chain ends at. This is a certificate-trust problem, not a network problem.",
				"",
				"Fix, in order of how likely it is to work:",
				"1. Update the OS. Certificate roots ship with OS updates, and a root issued in the last couple of years is simply missing from older systems.",
				"2. Point the plugin at another endpoint host for the same bucket whose chain is rooted in an older, widely trusted CA. The bucket, keys and region stay the same — only the hostname changes.",
				"3. Install that root into the system certificate store. On Android, apps ignore user-installed roots, so this needs a system-level install.",
				"",
				"scripts/s3-chain.mjs prints the chain of any endpoint, and docs/troubleshooting.md explains which hosts are affected."
			);
		} else if (this.reason === "hostname-mismatch") {
			lines.push(
				"The endpoint answered, but the certificate it presented does not cover this host name. This is a certificate problem, not a network problem.",
				"",
				"Fix: correct the endpoint address in the plugin settings."
			);
		} else {
			lines.push(
				"The endpoint answered, but its certificate is outside its validity window. This is a certificate problem, not a network problem.",
				"",
				"Fix: check the device's date and time (a wrong clock breaks every certificate), or wait for the provider to renew the certificate."
			);
		}
		return lines.join("\n");
	}
}

/** Wraps a transport error as an S3TlsTrustError, or returns it unchanged. */
export function asTlsTrustError(error: unknown, endpoint: string): unknown {
	if (error instanceof S3TlsTrustError) return error;
	const reason = classifyTlsFailure(error);
	if (!reason) return error;
	return new S3TlsTrustError(endpoint, reason, tlsDetail(error));
}

/**
 * The headline and the advice of an error, ready for a UI.
 *
 * Most errors are one line; a TLS trust failure carries a list of ways out,
 * which a toast cannot hold but a dialog can.
 */
export interface ErrorReport {
	/** One line: what happened. */
	message: string;
	/** What to do about it, one step per line. Empty for ordinary errors. */
	advice: string[];
	/**
	 * The whole story in one block, for the clipboard.
	 *
	 * A dialog on a phone cannot hold it, and selecting text in a small
	 * window is a pain — so the user copies this instead.
	 */
	fullText: string;
}

/** Splits any error into a headline, advice lines and a copyable block. */
export function describeError(error: unknown): ErrorReport {
	if (error instanceof S3TlsTrustError) {
		return {
			message: error.message,
			advice: error.advice,
			fullText: error.fullText,
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	return { message, advice: [], fullText: message };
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
			// A refused certificate is a permanent answer: the same handshake on
			// a fresh socket fails the same way. Retrying it only delays the
			// explanation the user needs.
			if (error instanceof S3TlsTrustError) throw error;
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
				}).catch((error) => {
					throw asTlsTrustError(error, endpoint);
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
		// The endpoint answered but its certificate was refused: that is a
		// trust problem, not an unreachable host. Saying "no answer" here sent
		// the reader to the router instead of to the certificate chain.
		if (error instanceof S3TlsTrustError) throw error;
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
					}).catch((error) => {
						throw asTlsTrustError(error, url);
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
