// Runs the tests' fake API as a program, with a made-up account in it, to try
// the CLI or the MCP server by hand against something that is not the real
// service.
//
//   npm run fake-api            listens on http://127.0.0.1:8484
//   npm run fake-api -- 8585    another port
//
// It prints the address and two keys that work only against it. Not part of
// `npm run check` and not in the npm package.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "node_modules", ".cache", "authforge-fake-api", "fake-api.mjs");

await build({
  entryPoints: [path.join(root, "test", "fake-api.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  logLevel: "warning"
});

const result = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status ?? 0);
