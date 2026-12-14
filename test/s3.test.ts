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
	obsidianRequestHandler,
	probeConnection,
	S3RequestTimeoutError,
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
