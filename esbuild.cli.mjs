// Headless CLI bundle: the sync core with `obsidian` aliased to the Node shim.
import esbuild from "esbuild";
import path from "path";

await esbuild.build({
  entryPoints: ["src/cli/main.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  alias: { obsidian: path.resolve("src/cli/shim-obsidian.ts") },
  banner: { js: "#!/usr/bin/env node" },
  outfile: "dist/s3sync-cli.cjs",
  logLevel: "info",
  minify: false,
});
