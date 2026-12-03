// What a person reads when something goes wrong, and the exit code a script gets.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Sandbox } from "./helpers.js";

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(async () => {
  await box.dispose();
});

describe("insufficient scope", () => {
  it("is caught before any request for a stored key, and names the scope and the fix", async () => {
    await box.cli(["login", "--scopes", "read:apps,read:licenses"]);
    const app = box.server.addApp("Launcher");
    const before = box.server.requests.length;
    const result = await box.cli(["licenses", "create", "-a", app.appId]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("This key lacks the write:licenses scope.");
    expect(result.stderr).toContain("authforge login --scopes +write:licenses");
    expect(box.server.requests.length).toBe(before);
  });

  it("names both scopes when two are missing", async () => {
    await box.cli(["login", "--scopes", "read:apps"]);
    const app = box.server.addApp("Launcher");
    const result = await box.cli(["apps", "delete", app.appId, "--yes"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("write:apps and admin:apps scopes");
    expect(result.stderr).toContain("+write:apps,+admin:apps");
  });

  it("for a key from the environment, the API's refusal is explained with the command's scope", async () => {
    const key = box.server.addKey({ scopes: ["read:apps"] });
    const app = box.server.addApp("Launcher");
    const result = await box.withKey(key, ["logs", "tail", "--no-follow", "-a", app.appId]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("read:logs");
    expect(result.stderr).toContain("AUTHFORGE_API_KEY holds this key");
    expect(result.stderr).toContain("https://app.authforge.cc/api-keys");
  });

  it("as JSON on stderr with --json, and nothing on stdout", async () => {
    const key = box.server.addKey({ scopes: ["read:apps"] });
    const app = box.server.addApp("Launcher");
    const result = await box.withKey(key, ["licenses", "list", "-a", app.appId, "--json"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "insufficient_scope", status: 403, hint: expect.stringContaining("api-keys") }
    });
  });
});

describe("an expired key", () => {
  it("stored: said at once, with the date and the command to run", async () => {
    box.server.pairing.days = 7;
    await box.cli(["login"]);
    const before = box.server.requests.length;
    const later = () => new Date(Date.now() + 8 * 86_400_000);
    const result = await box.cli(["apps", "list"], { now: later });
    expect(result.code).toBe(3);
    expect(result.stderr).toMatch(/Your key expired on \d{4}-\d{2}-\d{2}\./);
    expect(result.stderr).toContain("Run `authforge login`");
    expect(box.server.requests.length).toBe(before);
  });

  it("from the environment: the API's answer is explained", async () => {
    const key = box.server.addKey({ expiresAt: "2026-01-01T00:00:00.000Z" });
    const result = await box.withKey(key, ["apps", "list"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Your key has expired.");
    expect(result.stderr).toContain("AUTHFORGE_API_KEY holds an expired key");
  });

  it("a revoked key is told apart from an expired one", async () => {
    const result = await box.withKey("af_live_revoked", ["apps", "list"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("The API key is not valid");
  });
});

describe("rate limits", () => {
  const limited = {
    path: "/v1/apps",
    status: 429,
    body: { error: "rate_limited", message: "Rate limit exceeded" },
    headers: { "retry-after": "60" }
  };

  it("says how long to wait and offers --wait, with exit 5", async () => {
    const key = box.server.addKey();
    box.server.fail(limited);
    const result = await box.withKey(key, ["apps", "list"]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("Rate limit exceeded.");
    expect(result.stderr).toContain("Try again in 60 s, or pass --wait");
  });

  it("--wait sits it out and then succeeds", async () => {
    const key = box.server.addKey();
    box.server.addApp("Launcher");
    box.server.fail(limited);
    const waits: number[] = [];
    const result = await box.withKey(key, ["apps", "list", "--wait"], { sleep: async (ms) => void waits.push(ms) });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Launcher");
    expect(waits).toEqual([60_000]);
    expect(result.stderr).toContain("Rate limited; waiting 60 s");
  });
});

describe("the service", () => {
  it("maintenance is said in the API's words, exit 7", async () => {
    const key = box.server.addKey();
    box.server.fail({
      path: "/v1/apps",
      status: 503,
      body: { error: "maintenance", message: "AuthForge is down for maintenance until 14:00 UTC." },
      headers: { "retry-after": "300" }
    });
    const result = await box.withKey(key, ["apps", "list"]);
    expect(result.code).toBe(7);
    expect(result.stderr).toContain("down for maintenance until 14:00 UTC");
  });

  it("no connection: exit 7, and where to look", async () => {
    const key = box.server.addKey();
    box.server.fail({ path: "/v1/apps", status: 0, destroy: true, times: 5 });
    const result = await box.withKey(key, ["apps", "list"]);
    expect(result.code).toBe(7);
    expect(result.stderr).toContain("Could not reach 127.0.0.1");
    expect(result.stderr).toContain("https://authforge.cc/status/");
  });

  it("a 500 does not print a stack or the raw body", async () => {
    const key = box.server.addKey();
    box.server.fail({ path: "/v1/apps", status: 500, body: { error: "internal_error", message: "Internal error" } });
    const result = await box.withKey(key, ["apps", "list"]);
    expect(result.code).toBe(7);
    expect(result.stderr).toContain("AuthForge had a problem answering (HTTP 500).");
    expect(result.stderr).not.toContain("at ");
  });

  it("refuses to send a key over plain http to another host", async () => {
    const result = await box.cli(["whoami"], { env: { AUTHFORGE_API_URL: "http://api.example.com", AUTHFORGE_API_KEY: "af_live_x" } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("must use https");
  });
});

describe("things that are not there", () => {
  it("an app ID the account does not have: exit 4 and a way to see what it has", async () => {
    const key = box.server.addKey();
    const result = await box.withKey(key, ["apps", "show", "7c1d0a52-9f6b-4c1e-8a0d-3b5e2f4a6c7d"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("not in this account");
    expect(result.stderr).toContain("authforge apps list");
  });

  it("an app name that matches nothing lists the names there are", async () => {
    const key = box.server.addKey();
    box.server.addApp("Launcher");
    const result = await box.withKey(key, ["licenses", "list", "--app", "Lancher"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("Launcher");
  });

  it("an account without apps is told how to make one", async () => {
    const key = box.server.addKey();
    const result = await box.withKey(key, ["licenses", "list"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("authforge apps create");
  });
});

describe("control characters from the server", () => {
  it("never reach the terminal", async () => {
    const key = box.server.addKey();
    box.server.addApp("Evil\u001b[2J\u001b]0;pwned\u0007App");
    const result = await box.withKey(key, ["apps", "list"], { tty: true });
    expect(result.rawStdout).not.toContain("\u001b[2J");
    expect(result.rawStdout).not.toContain("\u0007");
    expect(result.stdout).toContain("Evil");
  });
});
