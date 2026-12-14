// Puts package.json's version into every file that names the CLI's version for
// an MCP directory: server.json (the MCP Registry entry, both of its versions)
// and the Claude plugin in claude-plugin/ (its version and the authforge@x.y.z
// that its server runs). Run by `npm version` as the "version" script, after
// npm has written the new version into package.json and before it commits, so
// it also stages the files: the release commit and its tag carry them.
// test/listings.test.ts fails when one of them differs from package.json.
//
//   node scripts/sync-version.mjs                           what npm version runs
//   node scripts/sync-version.mjs --root <dir> --no-stage   on a copy, without git
//
// Only the version strings change; every other byte of each file stays as it is.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let stage = true;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--root" && args[i + 1]) {
    root = path.resolve(args[(i += 1)]);
  } else if (args[i] === "--no-stage") {
    stage = false;
  } else {
    fail(`unknown argument ${args[i]}`);
  }
}

function fail(message) {
  console.error(`sync-version: ${message}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = pkg.version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  fail(`package.json's version ${JSON.stringify(version)} is not a version number`);
}

// A "version" key in a JSON file, and an exact authforge@x.y.z (not @latest).
const VERSION_KEY = /("version"\s*:\s*)"[^"]*"/g;
const PIN = /\bauthforge@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?/g;

const files = [
  {
    file: "server.json",
    // The server's version and the npm package's: the only two "version" keys.
    edit: (text) => replace(text, VERSION_KEY, (_, key) => `${key}"${version}"`, 2),
    check: (text) => {
      const server = JSON.parse(text);
      return server.version === version && server.packages.every((p) => p.version === version);
    }
  },
  {
    file: "claude-plugin/.claude-plugin/plugin.json",
    edit: (text) => replace(text, VERSION_KEY, (_, key) => `${key}"${version}"`, 1),
    check: (text) => JSON.parse(text).version === version
  },
  {
    file: "claude-plugin/.mcp.json",
    edit: (text) => replace(text, PIN, () => `authforge@${version}`),
    check: (text) => JSON.stringify(JSON.parse(text)).includes(`"authforge@${version}"`)
  },
  {
    file: "claude-plugin/README.md",
    edit: (text) => replace(text, PIN, () => `authforge@${version}`),
    check: () => true
  }
];

// Replaces every match; `expected` is the exact number there must be, otherwise
// at least one. A file that no longer looks as expected stops the release.
function replace(text, pattern, to, expected) {
  const count = text.match(pattern)?.length ?? 0;
  if (expected === undefined ? count === 0 : count !== expected) {
    throw new Error(`found ${count} version${count === 1 ? "" : "s"} to set, expected ${expected ?? "at least 1"}`);
  }
  return text.replace(pattern, to);
}

for (const { file, edit, check } of files) {
  const full = path.join(root, file);
  const before = readFileSync(full, "utf8");
  let after;
  try {
    after = edit(before);
    if (!check(after)) throw new Error("the result does not carry the new version");
  } catch (error) {
    fail(`${file}: ${error.message}`);
  }
  if (after !== before) writeFileSync(full, after);
  console.log(`${file}: ${version}${after === before ? " (already)" : ""}`);
}

if (stage) {
  try {
    execFileSync("git", ["add", "--", ...files.map(({ file }) => file)], { cwd: root, stdio: "inherit" });
  } catch {
    fail("git add failed; stage the files above by hand before committing");
  }
}
