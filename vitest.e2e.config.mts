import { defineConfig } from "vitest/config";
import path from "path";

// e2e for the headless CLI: `obsidian` is the Node shim (not the unit-test mock), real S3.
export default defineConfig({
	resolve: {
		alias: { obsidian: path.resolve(__dirname, "src/cli/shim-obsidian.ts") },
	},
	test: {
		globals: true,
		environment: "node",
		include: ["test/e2e/**/*.e2e.ts"],
		testTimeout: 120_000,
		hookTimeout: 120_000,
	},
});
