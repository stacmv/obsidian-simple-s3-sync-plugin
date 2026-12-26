import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { copyText } from "../src/clipboard";

// The clipboard module touches two globals that a node test does not have:
// navigator.clipboard (the modern path) and document (the fallback). Both
// are stubbed here rather than pulling in a DOM implementation.
describe("copyText", () => {
	const originalNavigator = globalThis.navigator;
	const originalDocument = globalThis.document;

	afterEach(() => {
		Object.defineProperty(globalThis, "navigator", {
			value: originalNavigator,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, "document", {
			value: originalDocument,
			configurable: true,
			writable: true,
		});
	});

	function stubNavigator(clipboard: unknown) {
		Object.defineProperty(globalThis, "navigator", {
			value: { ...originalNavigator, clipboard },
			configurable: true,
			writable: true,
		});
	}

	function stubDocument(execResult: boolean, seen: { value?: string } = {}) {
		const area = {
			value: "",
			style: {} as Record<string, string>,
			setAttribute() {},
			select() {},
			setSelectionRange() {},
		};
		Object.defineProperty(globalThis, "document", {
			value: {
				createElement: () => area,
				body: {
					appendChild() {},
					removeChild() {},
				},
				execCommand: (cmd: string) => {
					seen.value = area.value;
					return execResult;
				},
			},
			configurable: true,
			writable: true,
		});
		return seen;
	}

	beforeEach(() => {
		Object.defineProperty(globalThis, "document", {
			value: undefined,
			configurable: true,
			writable: true,
		});
	});

	it("uses the async clipboard when it is available", async () => {
		const written: string[] = [];
		stubNavigator({
			writeText: async (text: string) => {
				written.push(text);
			},
		});

		expect(await copyText("hello")).toBe(true);
		expect(written).toEqual(["hello"]);
	});

	it("falls back to the textarea trick when the async clipboard is missing", async () => {
		stubNavigator(undefined);
		const seen = stubDocument(true);

		expect(await copyText("fallback text")).toBe(true);
		expect(seen.value).toBe("fallback text");
	});

	it("falls back when the async clipboard refuses", async () => {
		stubNavigator({
			writeText: async () => {
				throw new Error("denied");
			},
		});
		const seen = stubDocument(true);

		expect(await copyText("second try")).toBe(true);
		expect(seen.value).toBe("second try");
	});

	it("reports failure instead of pretending", async () => {
		stubNavigator(undefined);
		stubDocument(false);

		expect(await copyText("nope")).toBe(false);
	});

	it("has nothing to copy for empty text", async () => {
		stubNavigator({
			writeText: async () => {
				throw new Error("should not be called");
			},
		});

		expect(await copyText("")).toBe(false);
	});
});
