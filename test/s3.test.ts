import { describe, it, expect, vi, beforeEach } from "vitest";

// Replace requestUrl with a spy while keeping the rest of the obsidian mock.
vi.mock("obsidian", async (importOriginal) => {
	const orig = await importOriginal<Record<string, unknown>>();
	return {
		...orig,
		requestUrl: vi.fn(async () => ({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
		})),
	};
});

import { requestUrl } from "obsidian";
import {
	classifyTlsFailure,
	describeError,
	obsidianRequestHandler,
	probeConnection,
	S3RequestTimeoutError,
	S3TlsTrustError,
	S3UnreachableError,
} from "../src/s3";
import { SyncCancelledError } from "../src/cancel";

describe("obsidianRequestHandler — HTTP cache busting (regression 2026-07-28)", () => {
	// Real incident: Electron's HTTP cache served a stale .sync-manifest.json
	// (S3 responses carry no Cache-Control, so heuristic caching applies). The
	// stale manifest still held tombstones and the plan proposed re-deleting
	// files that had just been resurrected. Every S3 request must opt out of
	// HTTP caching explicitly.

	beforeEach(() => {
		vi.mocked(requestUrl).mockClear();
	});

	it("sends Cache-Control/Pragma no-cache on GET requests", async () => {
		const handler = obsidianRequestHandler();
		await handler.handle({
			method: "GET",
			protocol: "https:",
			hostname: "s3.example.com",
			path: "/bucket/notes/.sync-manifest.json",
			headers: { "x-amz-date": "20260728T000000Z" },
		});

		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(1);
		const call = vi.mocked(requestUrl).mock.calls[0][0] as {
			headers: Record<string, string>;
		};
		expect(call.headers["cache-control"]).toBe("no-cache");
		expect(call.headers["pragma"]).toBe("no-cache");
	});

	it("does not clobber signed headers", async () => {
		const handler = obsidianRequestHandler();
		await handler.handle({
			method: "PUT",
			protocol: "https:",
			hostname: "s3.example.com",
			path: "/bucket/key",
			headers: {
				authorization: "AWS4-HMAC-SHA256 ...",
				"x-amz-content-sha256": "abc",
			},
			body: "data",
		});

		const call = vi.mocked(requestUrl).mock.calls[0][0] as {
			headers: Record<string, string>;
		};
		expect(call.headers["authorization"]).toBe("AWS4-HMAC-SHA256 ...");
		expect(call.headers["x-amz-content-sha256"]).toBe("abc");
		expect(call.headers["cache-control"]).toBe("no-cache");
	});
});

// ---------------------------------------------------------------------------
// Connection establishment (incident 2026-12-14)
// ---------------------------------------------------------------------------
//
// The endpoint stopped answering (a VPN/proxy tunnel silently dropped the
// flow). requestUrl had no timeout, so every sync hung on its first request
// "as if there were no connection"; cancelling and starting again was the only
// way through, because the abort was only observed between requests.
//
// These tests pin the replacement behaviour: a deadline per attempt, a quick
// retry on a fresh connection, and an abort that drops the in-flight request.

function getRequest(body?: Uint8Array) {
	return {
		method: body ? "PUT" : "GET",
		protocol: "https:",
		hostname: "s3.example.com",
		path: "/bucket/notes/note.md",
		headers: {},
		body,
	};
}

const never = () => new Promise<never>(() => {});

function ok(status = 200) {
	return { status, headers: {}, arrayBuffer: new ArrayBuffer(0) } as any;
}

describe("obsidianRequestHandler — deadline, retry, cancellation", () => {
	beforeEach(() => {
		vi.mocked(requestUrl).mockReset();
	});

	it("fails a blackholed request after its deadline instead of hanging", async () => {
		vi.mocked(requestUrl).mockImplementation(never);

		const handler = obsidianRequestHandler({ timeoutMs: 20 });
		const started = Date.now();

		await expect(handler.handle(getRequest())).rejects.toBeInstanceOf(S3RequestTimeoutError);
		// Three bounded attempts, not an unbounded hang.
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it("retries the timed-out attempt on a fresh connection and succeeds", async () => {
		vi.mocked(requestUrl).mockImplementationOnce(never).mockResolvedValue(ok());

		const handler = obsidianRequestHandler({ timeoutMs: 20 });
		const result = await handler.handle(getRequest());

		expect(result.response.statusCode).toBe(200);
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(2);
	});

	it("retries throttling and gateway errors", async () => {
		vi.mocked(requestUrl).mockResolvedValueOnce(ok(503)).mockResolvedValue(ok());

		const handler = obsidianRequestHandler({ timeoutMs: 50 });
		const result = await handler.handle(getRequest());

		expect(result.response.statusCode).toBe(200);
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(2);
	});

	it("does not retry a definitive answer", async () => {
		vi.mocked(requestUrl).mockResolvedValue(ok(404));

		const handler = obsidianRequestHandler({ timeoutMs: 50 });
		const result = await handler.handle(getRequest());

		expect(result.response.statusCode).toBe(404);
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(1);
	});

	it("drops the in-flight request the moment the run is cancelled", async () => {
		vi.mocked(requestUrl).mockImplementation(never);
		const controller = new AbortController();

		const handler = obsidianRequestHandler({
			timeoutMs: 5000,
			session: { signal: controller.signal },
		});
		const pending = handler.handle(getRequest());
		controller.abort();

		await expect(pending).rejects.toBeInstanceOf(SyncCancelledError);
		// No retry after a cancellation.
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(1);
	});

	it("gives uploads a deadline proportional to their body", async () => {
		// Answers at 100 ms: long past the 20 ms base deadline, well inside the
		// ~10 s allowance a 640 KB body earns at the 64 KB/s floor.
		vi.mocked(requestUrl).mockImplementation(
			() => new Promise((resolve) => setTimeout(() => resolve(ok()), 100)) as any
		);

		const handler = obsidianRequestHandler({ timeoutMs: 20 });
		const result = await handler.handle(getRequest(new Uint8Array(640 * 1024)));

		expect(result.response.statusCode).toBe(200);
	});
});

describe("probeConnection — tell the user about a dead connection, quickly", () => {
	beforeEach(() => {
		vi.mocked(requestUrl).mockReset();
	});

	it("reports an unreachable endpoint with an actionable error", async () => {
		vi.mocked(requestUrl).mockImplementation(never);

		const error = await probeConnection("https://s3.example.com", {
			timeoutMs: 10,
			attempts: 2,
		}).catch((e) => e);

		expect(error).toBeInstanceOf(S3UnreachableError);
		expect(error.message).toMatch(/Cannot reach s3\.example\.com/);
		expect(error.message).toMatch(/internet connection/i);
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(2);
	});

	it("treats any HTTP answer as reachable", async () => {
		vi.mocked(requestUrl).mockResolvedValue(ok(403));

		const probe = await probeConnection("https://s3.example.com", { timeoutMs: 50 });

		expect(probe.status).toBe(403);
		expect(vi.mocked(requestUrl)).toHaveBeenCalledWith(
			expect.objectContaining({ method: "HEAD", throw: false })
		);
	});
});

// ---------------------------------------------------------------------------
// TLS trust failures (incident 2026-12-26)
// ---------------------------------------------------------------------------
//
// A phone refused the endpoint's certificate with "Trust anchor for
// certification path not found" — the device's CA store does not contain the
// root the chain ends at. The plugin reported that as "Cannot reach host: no
// answer within 5s ... Check the internet connection", which sent the reader
// to the router instead of to the certificate chain.
//
// These tests pin the replacement behaviour: a refused certificate is its own
// error, it names the endpoint and says what to do, and it is not retried —
// the same handshake on a fresh socket fails the same way.

describe("TLS trust failures — a refused certificate is not a dead network", () => {
	beforeEach(() => {
		vi.mocked(requestUrl).mockReset();
	});

	/** The Android/Conscrypt wording, wrapped the way the platform wraps it. */
	function androidTrustError(message = "Trust anchor for certification path not found") {
		const err = new Error(message) as Error & { cause?: unknown };
		err.name = "SSLHandshakeException";
		err.cause = new Error("java.security.cert.CertPathValidatorException: " + message);
		return err;
	}

	it("classifies the platform wordings", () => {
		expect(classifyTlsFailure(androidTrustError())).toBe("untrusted-root");
		expect(classifyTlsFailure(new Error("ERR_CERT_AUTHORITY_INVALID"))).toBe(
			"untrusted-root"
		);
		expect(
			classifyTlsFailure(new Error("The certificate is not trusted"))
		).toBe("untrusted-root");
		expect(
			classifyTlsFailure(new Error("ERR_CERT_COMMON_NAME_INVALID"))
		).toBe("hostname-mismatch");
		expect(classifyTlsFailure(new Error("Hostname mismatch"))).toBe(
			"hostname-mismatch"
		);
		expect(classifyTlsFailure(new Error("certificate has expired"))).toBe("expired");
		expect(classifyTlsFailure(new Error("NotValidException: expired"))).toBe(
			"expired"
		);
	});

	it("leaves ordinary network failures alone", () => {
		expect(classifyTlsFailure(new Error("ECONNREFUSED"))).toBeNull();
		expect(classifyTlsFailure(new Error("getaddrinfo ENOTFOUND"))).toBeNull();
		expect(classifyTlsFailure(new Error("S3RequestTimeoutError-ish"))).toBeNull();
	});

	it("sees through the wrapper Node's fetch puts around a TLS failure", () => {
		// The headless CLI goes through fetch, which hides the cause in
		// error.cause and says only "fetch failed".
		const wrapped = new TypeError("fetch failed") as TypeError & { cause?: unknown };
		wrapped.cause = new Error(
			"self-signed certificate; if the root CA is installed locally, try running Node.js with --use-system-ca"
		);
		expect(classifyTlsFailure(wrapped)).toBe("untrusted-root");

		const untrusted = new TypeError("fetch failed") as TypeError & { cause?: unknown };
		untrusted.cause = new Error("unable to verify the first certificate");
		expect(classifyTlsFailure(untrusted)).toBe("untrusted-root");
	});

	it("quotes what the platform actually said, not the wrapper or the class name", async () => {
		// The deepest link carries the reason; the outer one says only
		// "fetch failed" and its class name ("TypeError") says nothing.
		const wrapped = new TypeError("fetch failed") as TypeError & { cause?: unknown };
		wrapped.cause = new Error("self-signed certificate");

		vi.mocked(requestUrl).mockRejectedValue(wrapped);

		const error = await probeConnection("https://s3.example.com", {
			timeoutMs: 10,
			attempts: 1,
		}).catch((e) => e);

		expect(error).toBeInstanceOf(S3TlsTrustError);
		expect(error.detail).toBe("self-signed certificate");
		// The platform's wording belongs in the copyable block, not in the
		// short lines of the dialog.
		expect(error.fullText).toContain("self-signed certificate");
		expect(error.advice.join(" ")).not.toContain("self-signed certificate");
	});

	it("keeps the dialog text short and puts the story in the copyable block", async () => {
		vi.mocked(requestUrl).mockRejectedValue(androidTrustError());

		const error = await probeConnection("https://s3.example.com", {
			timeoutMs: 10,
			attempts: 1,
		}).catch((e) => e);

		// The headline is one line.
		expect(error.message.split("\n")).toHaveLength(1);
		expect(error.message.length).toBeLessThan(80);
		// Every advice line is one line, and short enough to read on a phone.
		for (const line of error.advice) {
			expect(line).not.toContain("\n");
			expect(line.length).toBeLessThan(120);
		}
		// The copyable block holds the details: endpoint, reason, the
		// platform's wording and all three ways out.
		expect(error.fullText).toContain("https://s3.example.com");
		expect(error.fullText).toContain("Trust anchor for certification path not found");
		expect(error.fullText).toContain("Update the OS");
		expect(error.fullText).toContain("another endpoint host");
		expect(error.fullText.length).toBeGreaterThan(error.message.length);
	});

	it("reports a refused certificate instead of an unreachable host", async () => {
		vi.mocked(requestUrl).mockRejectedValue(androidTrustError());

		const error = await probeConnection("https://s3.example.com", {
			timeoutMs: 10,
			attempts: 2,
		}).catch((e) => e);

		expect(error).toBeInstanceOf(S3TlsTrustError);
		// The endpoint answered; saying "no answer" would be a lie.
		expect(error).not.toBeInstanceOf(S3UnreachableError);
		expect(error.message).toMatch(/s3\.example\.com/);
		expect(error.message).toMatch(/certificate/i);
		expect(error.message).not.toMatch(/internet connection/i);
		expect(error.advice.join(" ")).toMatch(/Update the OS/);
	});

	it("does not retry a refused certificate", async () => {
		vi.mocked(requestUrl).mockRejectedValue(androidTrustError());

		await probeConnection("https://s3.example.com", {
			timeoutMs: 10,
			attempts: 3,
		}).catch((e) => e);

		// The same handshake on a fresh socket fails the same way: retrying
		// only delays the explanation.
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(1);
	});

	it("surfaces a refused certificate through the request handler", async () => {
		vi.mocked(requestUrl).mockRejectedValue(androidTrustError());

		const handler = obsidianRequestHandler({ timeoutMs: 50 });

		await expect(handler.handle(getRequest())).rejects.toBeInstanceOf(
			S3TlsTrustError
		);
		expect(vi.mocked(requestUrl)).toHaveBeenCalledTimes(1);
	});

	it("splits an error into a headline and advice", () => {
		const plain = describeError(new Error("boom"));
		expect(plain.message).toBe("boom");
		expect(plain.advice).toEqual([]);

		const tls = describeError(
			new S3TlsTrustError("https://s3.example.com", "untrusted-root", "no anchor")
		);
		expect(tls.message).toMatch(/certificate/i);
		expect(tls.advice.length).toBeGreaterThan(0);
	});
});
