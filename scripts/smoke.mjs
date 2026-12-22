// Runs the built dist/cli.js the way a user's shell does, as a separate
// process with real pipes. The unit tests run the commands in-process; this
// catches what only the bundle can get wrong: a missing chunk, a bad shebang,
// a command that will not load, output that hangs instead of exiting.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const configDir = mkdtempSync(join(tmpdir(), "authforge-smoke-"));

let failed = 0;

function run(args, { env = {}, input } = {}) {
  const started = performance.now();
  const childEnv = {
    ...process.env,
    // Nothing here may touch a real sign-in or the real service.
    AUTHFORGE_CONFIG_DIR: configDir,
    AUTHFORGE_KEY_STORAGE: "file",
    AUTHFORGE_API_URL: "http://127.0.0.1:9",
    ...env
  };
  // Whatever the machine running this has set must not decide the result.
  for (const name of ["AUTHFORGE_API_KEY", "AUTHFORGE_APP", "AUTHFORGE_ASCII", "AUTHFORGE_DEBUG", "NO_COLOR", "FORCE_COLOR"]) {
    if (!(name in env)) {
      delete childEnv[name];
    }
  }
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", input: input ?? "", timeout: 20_000, env: childEnv });
  return { ...result, ms: Math.round(performance.now() - started) };
}

function check(name, ok, detail = "") {
  if (ok) {
    console.log(`  ok    ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? `\n        ${String(detail).split("\n").join("\n        ")}` : ""}`);
  }
}

// eslint-disable-next-line no-control-regex
const hasEscape = (text) => /\u001b/.test(text);

console.log(`smoke: dist/cli.js on Node ${process.versions.node}, ${process.platform}`);

const version = run(["--version"]);
check("--version prints the package version", version.status === 0 && version.stdout.trim() === pkg.version, version.stdout + version.stderr);

const help = run(["--help"]);
check(
  "--help lists the commands",
  help.status === 0 && ["login", "licenses", "logs", "webhooks", "completion"].every((word) => help.stdout.includes(word)),
  help.stdout + help.stderr
);
check("piped output carries no escape codes", !hasEscape(help.stdout) && !hasEscape(help.stderr));

// With pipes instead of a terminal there is nothing to draw on: help, not the interactive mode.
const bare = run([]);
check("no arguments and no terminal prints help and exits", bare.status === 0 && bare.stdout.includes("Usage"), bare.stdout + bare.stderr);

// Every command's module loads from the bundle and renders its help.
const completion = run(["completion", "bash"]);
check("completion bash prints a script", completion.status === 0 && completion.stdout.includes("authforge"), completion.stderr);
const paths = [
  ["login"], ["logout"], ["whoami"], ["status"], ["use"], ["export"],
  ["apps", "list"], ["apps", "create"], ["apps", "vars", "set"],
  ["licenses", "list"], ["licenses", "create"], ["licenses", "extend"], ["licenses", "import"], ["licenses", "import-lemon"], ["licenses", "offline", "mint"],
  ["logs", "tail"], ["logs", "search"],
  ["webhooks", "create"], ["webhooks", "replay"],
  ["security", "block"], ["api"], ["mcp"], ["completion"]
];
const broken = paths.filter((path) => {
  const result = run([...path, "--help"]);
  return result.status !== 0 || !result.stdout.includes("Usage");
});
check(`--help works for ${paths.length} commands`, broken.length === 0, broken.map((path) => path.join(" ")).join(", "));

const typo = run(["licences", "list"]);
check("a mistyped command exits 2 and suggests the right one", typo.status === 2 && typo.stderr.includes("licenses"), typo.stderr);

const signedOut = run(["apps", "list"]);
check(
  "a command without a sign-in exits 3 and says how to sign in",
  signedOut.status === 3 && signedOut.stderr.includes("authforge login") && signedOut.stdout === "",
  signedOut.stderr
);

const asJson = run(["apps", "list", "--json"]);
let parsed = null;
try {
  parsed = JSON.parse(asJson.stderr);
} catch {
  // Reported below.
}
check("with --json the error is one JSON document on stderr", asJson.status === 3 && parsed?.error?.code === "not_signed_in", asJson.stderr);

// A key that the (unreachable) service cannot check: a network error, exit 7, and no key in the output.
const key = `af_live_${"0".repeat(40)}`;
const offline = run(["whoami"], { env: { AUTHFORGE_API_KEY: key } });
check("an unreachable service exits 7 with a next step", offline.status === 7 && /connection|reach/i.test(offline.stderr), offline.stderr);
check("the key is never printed", !offline.stdout.includes(key) && !offline.stderr.includes(key));

// The MCP server, as a client starts it: JSON-RPC lines in, JSON-RPC lines out and nothing else on
// stdout, exit 0 when the input closes.
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const session = [
  rpc(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1" } }),
  JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  rpc(2, "tools/list"),
  rpc(3, "tools/call", { name: "list_apps", arguments: {} }),
  rpc(4, "server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } })
].join("\n");
function answers(result) {
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  try {
    return new Map(lines.map((line) => JSON.parse(line)).map((message) => [message.id, message]));
  } catch {
    return null;
  }
}
const isWrite = (tool) => tool.annotations?.readOnlyHint !== true;

const mcp = run(["mcp"], { input: `${session}\n` });
const plain = answers(mcp);
check(
  "mcp answers a client and writes only JSON-RPC to stdout",
  mcp.status === 0 && plain?.size === 4 && [...plain.values()].every((message) => message.jsonrpc === "2.0") && !hasEscape(mcp.stdout),
  mcp.stdout + mcp.stderr
);
check(
  "mcp shakes hands, lists read tools only, and answers server/discover",
  plain?.get(1)?.result?.protocolVersion === "2025-11-25" &&
    plain.get(1).result.serverInfo.version === pkg.version &&
    plain.get(2)?.result?.tools?.length > 5 &&
    !plain.get(2).result.tools.some(isWrite) &&
    plain.get(4)?.result?.supportedVersions?.includes("2026-07-28"),
  mcp.stdout
);
check(
  "mcp without a sign-in says how to sign in, as a tool error",
  plain?.get(3)?.result?.isError === true && plain.get(3).result.content[0].text.includes("authforge login"),
  mcp.stdout
);

// With a key the (unreachable) service cannot vouch for: no write tool is offered, --allow-writes or not.
const unchecked = run(["mcp", "--allow-writes"], { input: `${session}\n`, env: { AUTHFORGE_API_KEY: key } });
const closed = answers(unchecked);
check(
  "mcp --allow-writes offers no write tool while the key's scopes are unknown",
  unchecked.status === 0 &&
    closed?.get(2)?.result?.tools?.length > 5 &&
    !closed.get(2).result.tools.some(isWrite) &&
    closed.get(3)?.result?.isError === true,
  unchecked.stdout + unchecked.stderr
);
check("mcp never prints the key", !unchecked.stdout.includes(key) && !unchecked.stderr.includes(key));

// Start-up: generous enough for a loaded CI machine, tight enough to notice a heavy import on the fast path.
const timings = [run(["--version"]).ms, run(["--version"]).ms, run(["--version"]).ms];
const best = Math.min(...timings);
check(`--version starts in under 1.5 s (best of three: ${best} ms)`, best < 1_500);

rmSync(configDir, { recursive: true, force: true });

if (failed > 0) {
  console.log(`smoke: ${failed} failed`);
  process.exit(1);
}
console.log("smoke: all passed");
