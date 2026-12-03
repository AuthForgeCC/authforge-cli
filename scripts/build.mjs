// Bundles the CLI into dist/: one small entry file for the plain commands and
// separate chunks for everything loaded on demand (the interactive mode pulls
// in React and Ink, which a scripted `authforge licenses list` never needs).
import { build } from "esbuild";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const outdir = new URL("../dist/", import.meta.url);

rmSync(outdir, { recursive: true, force: true });

const result = await build({
  entryPoints: ["src/cli.ts"],
  outdir: "dist",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  minify: true,
  legalComments: "none",
  metafile: true,
  chunkNames: "chunks/[name]-[hash]",
  // The keychain binding is a native module, installed as an optional
  // dependency. React DevTools is only ever loaded when it is installed.
  external: ["@napi-rs/keyring", "react-devtools-core"],
  define: {
    __VERSION__: JSON.stringify(pkg.version),
    "process.env.NODE_ENV": '"production"'
  },
  // Some bundled packages are CommonJS and call require() for Node built-ins.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);'
  }
});

const entry = new URL("cli.js", outdir);
writeFileSync(entry, `#!/usr/bin/env node\n${readFileSync(entry, "utf8")}`);

const outputs = Object.entries(result.metafile.outputs).map(([file, info]) => [file, info.bytes]);
const total = outputs.reduce((sum, [, bytes]) => sum + bytes, 0);
const entryBytes = outputs.find(([file]) => file.endsWith("dist/cli.js"))?.[1] ?? 0;
console.log(`built ${outputs.length} files, ${(total / 1024).toFixed(0)} KB (entry ${(entryBytes / 1024).toFixed(0)} KB)`);
