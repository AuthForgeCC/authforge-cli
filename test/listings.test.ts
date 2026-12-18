// The files that list the MCP server in directories carry the registry name and
// the CLI's version: server.json, which the release workflow publishes to the
// MCP Registry, and the Claude plugin in claude-plugin/, which pins the version
// npx runs. They must agree with package.json, or a release lists another
// version than it publishes. `npm version` keeps them in step through
// scripts/sync-version.mjs; the last test runs that script on a copy.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string, from = root) => readFileSync(path.join(from, file), "utf8");

interface Package {
  name: string;
  version: string;
  mcpName?: string;
  files: string[];
}
interface ServerJson {
  name: string;
  description: string;
  version: string;
  packages: { registryType: string; registryBaseUrl?: string; identifier: string; version: string }[];
}

const pkg = JSON.parse(read("package.json")) as Package;

// Every authforge@<something> in a text, by what follows the @.
function pins(text: string): string[] {
  return [...text.matchAll(/\bauthforge@([^\s"'`)]+)/g)].map((match) => match[1] ?? "");
}

function expectInStep(from: string, version: string) {
  const server = JSON.parse(read("server.json", from)) as ServerJson;
  expect(server.version).toBe(version);
  expect(server.packages.map((p) => p.version)).toEqual([version]);

  const plugin = JSON.parse(read("claude-plugin/.claude-plugin/plugin.json", from)) as { version: string };
  expect(plugin.version).toBe(version);

  // The directory refuses a range or @latest: the server's command pins the exact version.
  const mcp = pins(read("claude-plugin/.mcp.json", from));
  expect(mcp.length).toBeGreaterThan(0);
  expect(mcp.every((pin) => pin === version)).toBe(true);

  // The README may say @latest for a sign-in in a terminal; a version it names is this one.
  const readme = pins(read("claude-plugin/README.md", from)).filter((pin) => /^\d/.test(pin));
  expect(readme.length).toBeGreaterThan(0);
  expect(readme.every((pin) => pin === version)).toBe(true);
}

describe("the MCP directory listings", () => {
  it("name the server in the MCP Registry by package.json's mcpName", () => {
    // The registry checks mcpName in the package as published on npm against this name.
    expect(pkg.mcpName).toBe("cc.authforge/mcp");
    const server = JSON.parse(read("server.json")) as ServerJson;
    expect(server.name).toBe(pkg.mcpName);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.packages).toHaveLength(1);
    expect(server.packages[0]).toMatchObject({
      registryType: "npm",
      registryBaseUrl: "https://registry.npmjs.org",
      identifier: pkg.name
    });
  });

  it("carry package.json's version in server.json and in the Claude plugin", () => {
    expectInStep(root, pkg.version);
  });

  it("stay out of the npm package", () => {
    expect(pkg.files).toEqual(["dist", "npm-shrinkwrap.json", "README.md", "LICENSE"]);
  });

  // Anthropic's plugin directory refuses a pinned npx launch whose package can
  // still resolve other code at install time. The package ships its lockfile
  // (npm honours npm-shrinkwrap.json when it installs a published package) and
  // pins every runtime dependency exactly, so npx authforge@x.y.z installs one
  // known set of packages.
  it("install one known set of packages: exact runtime dependencies and a shipped lockfile", () => {
    const manifest = JSON.parse(read("package.json")) as Record<string, Record<string, string> | undefined>;
    const runtime = { ...manifest.dependencies, ...manifest.optionalDependencies };
    expect(Object.keys(runtime).length).toBeGreaterThan(0);
    for (const [name, range] of Object.entries(runtime)) {
      expect(range, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
    const lock = JSON.parse(read("npm-shrinkwrap.json")) as {
      version: string;
      packages: Record<string, { version?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>;
    };
    expect(lock.version).toBe(pkg.version);
    const top = lock.packages[""];
    expect({ ...top?.dependencies, ...top?.optionalDependencies }).toEqual(runtime);
    for (const [name, range] of Object.entries(runtime)) {
      expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(range);
    }
  });

  it("are moved to a new version by the npm version script, and nothing else changes", () => {
    const copy = mkdtempSync(path.join(tmpdir(), "authforge-sync-version-"));
    try {
      const files = ["package.json", "server.json", "claude-plugin/.claude-plugin/plugin.json", "claude-plugin/.mcp.json", "claude-plugin/README.md"];
      for (const file of files) {
        mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
        cpSync(path.join(root, file), path.join(copy, file));
      }
      const next = "9.8.7";
      const packageJson = read("package.json").replace(`"version": "${pkg.version}"`, `"version": "${next}"`);
      writeFileSync(path.join(copy, "package.json"), packageJson);

      execFileSync(process.execPath, [path.join(root, "scripts", "sync-version.mjs"), "--root", copy, "--no-stage"], { stdio: "pipe" });

      expectInStep(copy, next);
      expect(read("package.json", copy)).toBe(packageJson);
      const swap = (text: string, from: string, to: string) => text.split(from).join(to);
      for (const file of ["server.json", "claude-plugin/.claude-plugin/plugin.json"]) {
        expect(read(file, copy), file).toBe(swap(read(file), `"version": "${pkg.version}"`, `"version": "${next}"`));
      }
      for (const file of ["claude-plugin/.mcp.json", "claude-plugin/README.md"]) {
        expect(read(file, copy), file).toBe(swap(read(file), `authforge@${pkg.version}`, `authforge@${next}`));
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
