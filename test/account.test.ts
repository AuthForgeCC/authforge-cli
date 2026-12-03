import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryKeychain, Sandbox } from "./helpers.js";

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(async () => {
  await box.dispose();
});

/** The one key the fake server holds that has not been revoked. */
function liveKey(): string {
  const live = [...box.server.keys.values()].filter((key) => !key.revoked);
  expect(live).toHaveLength(1);
  return (live[0] as { key: string }).key;
}

describe("login", () => {
  it("pairs, stores the key in a private file, and never prints it", async () => {
    const opened: string[] = [];
    const result = await box.cli(["login"], {
      openBrowser: async (url) => {
        opened.push(url);
        return true;
      }
    });
    expect(result.code).toBe(0);
    const key = liveKey();
    expect(result.stdout + result.stderr).not.toContain(key);
    expect(result.stdout).toContain("Signed in as dev@example.com");
    expect(result.stdout).toContain("a file");
    expect(result.stderr).toMatch(/Code\s+[A-Z0-9] [A-Z0-9] [A-Z0-9] [A-Z0-9] - /);
    expect(opened).toEqual([expect.stringContaining("https://app.authforge.cc/pair?code=")]);

    const stored = JSON.parse(await readFile(join(box.dir, "credentials.json"), "utf8"));
    expect(JSON.stringify(stored)).toContain(key);
    const config = await readFile(join(box.dir, "config.json"), "utf8");
    expect(config).not.toContain(key);
    expect(config).toContain(key.slice(0, 12));
    if (process.platform !== "win32") {
      expect((await stat(join(box.dir, "credentials.json"))).mode & 0o777).toBe(0o600);
    }
  });

  it("asks for the default scopes, names the device, and sends the CLI version", async () => {
    await box.cli(["login", "--name", "build-server"]);
    expect(box.server.calls("POST", "/device/pairing")[0]?.body).toMatchObject({
      client: "cli",
      deviceName: "build-server",
      scopes: ["read:apps", "write:apps", "read:licenses", "write:licenses", "read:logs", "read:account"]
    });
  });

  it("uses the machine's name when none is given", async () => {
    await box.cli(["login"]);
    expect(box.server.calls("POST", "/device/pairing")[0]?.body).toMatchObject({ deviceName: "test-box" });
  });

  it("takes --scopes, and adjusts the current scopes with + and -", async () => {
    await box.cli(["login", "--scopes", "read:apps,read:licenses"]);
    await box.cli(["login", "--scopes=+read:webhooks"]);
    const asked = box.server.calls("POST", "/device/pairing").map((call) => (call.body as { scopes: string[] }).scopes);
    expect(asked).toEqual([
      ["read:apps", "read:licenses"],
      ["read:apps", "read:licenses", "read:webhooks"]
    ]);
  });

  it("rejects a scope that does not exist before asking the server", async () => {
    const result = await box.cli(["login", "--scopes", "read:everything"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('"read:everything" is not a scope');
    expect(box.server.requests).toHaveLength(0);
  });

  it("says which scopes were left unticked on the pairing page", async () => {
    box.server.pairing.grant = ["read:apps"];
    const result = await box.cli(["login"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Not granted");
    expect(result.stderr).toContain("write:licenses");
  });

  it("revokes the key it replaces, after the new one is stored", async () => {
    await box.cli(["login"]);
    const first = liveKey();
    const result = await box.cli(["login"]);
    expect(result.code).toBe(0);
    expect(box.server.keys.get(first)?.revoked).toBe(true);
    expect(liveKey()).not.toBe(first);
    expect(result.stderr).toContain("has been revoked");
  });

  it("prints JSON without the key", async () => {
    const result = await box.cli(["login", "--json"]);
    expect(result.code).toBe(0);
    const out = result.json();
    expect(out).toMatchObject({ signedIn: true, email: "dev@example.com", storage: "file" });
    expect(out.key.prefix).toBe(liveKey().slice(0, 12));
    expect(result.stdout).not.toContain(liveKey());
  });

  it("reports a refusal and stores nothing", async () => {
    box.server.pairing.outcome = "deny";
    const result = await box.cli(["login"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("refused on the pairing page");
    expect((await box.cli(["whoami"])).code).toBe(3);
  });

  it("reports a code that ran out", async () => {
    box.server.pairing.outcome = "ignore";
    let clock = Date.parse("2026-12-03T12:00:00.000Z");
    const result = await box.cli(["login"], {
      now: () => new Date(clock),
      sleep: async (ms) => {
        clock += ms;
      }
    });
    expect(box.server.calls("POST", "/device/pairing/poll").length).toBe(119);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The code expired before it was approved");
    expect(result.stderr).toContain("authforge login");
  });

  it("explains the pairing rate limit", async () => {
    box.server.fail({
      path: "/device/pairing",
      status: 429,
      body: { error: "rate_limited", message: "Too many pairing requests" },
      headers: { "retry-after": "60" }
    });
    const result = await box.cli(["login"]);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("Too many pairing requests from this network");
  });

  it("warns that AUTHFORGE_API_KEY takes precedence", async () => {
    const result = await box.cli(["login"], { env: { AUTHFORGE_API_KEY: "af_live_fromenv" } });
    expect(result.stderr).toContain("AUTHFORGE_API_KEY is set");
  });
});

describe("where the key is kept", () => {
  it("uses the OS credential store when there is one, and says so", async () => {
    const keychain = memoryKeychain();
    const result = await box.cli(["login"], { keychain, env: { AUTHFORGE_KEY_STORAGE: undefined } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Windows Credential Manager");
    expect(keychain.value).toBe(liveKey());
    await expect(stat(join(box.dir, "credentials.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const who = await box.cli(["whoami"], { keychain, env: { AUTHFORGE_KEY_STORAGE: undefined } });
    expect(who.code).toBe(0);
    expect(who.stdout).toContain("Windows Credential Manager");
  });

  it("falls back to a file when the credential store refuses, and says why", async () => {
    const keychain = memoryKeychain({
      async set() {
        throw new Error("The keyring is locked");
      }
    });
    const result = await box.cli(["login"], { keychain, env: { AUTHFORGE_KEY_STORAGE: undefined } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("a file");
    expect(result.stderr).toContain("The key went to a file because");
    expect((await box.cli(["whoami"], { keychain, env: { AUTHFORGE_KEY_STORAGE: undefined } })).code).toBe(0);
  });

  it("falls back to a file when there is no credential store", async () => {
    const result = await box.cli(["login"], { keychain: null, env: { AUTHFORGE_KEY_STORAGE: undefined } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("a file");
  });

  it("keeps the file out of it when AUTHFORGE_KEY_STORAGE=keychain cannot be met", async () => {
    const result = await box.cli(["login"], { keychain: null, env: { AUTHFORGE_KEY_STORAGE: "keychain" } });
    expect(result.code).not.toBe(0);
    await expect(stat(join(box.dir, "credentials.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("whoami", () => {
  it("shows the account, the masked key, scopes, expiry and storage", async () => {
    await box.cli(["login"]);
    const result = await box.cli(["whoami"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("dev@example.com");
    expect(result.stdout).toContain("12,400 credits");
    expect(result.stdout).toContain(liveKey().slice(0, 12));
    expect(result.stdout).not.toContain(liveKey());
    expect(result.stdout).toContain("read:apps, write:apps");
    expect(result.stdout).toMatch(/Expires\s+\d{4}-\d{2}-\d{2} \(in 30 d\)/);
  });

  it("works with a key from the environment, and says where it came from", async () => {
    const key = box.server.addKey({ scopes: ["read:apps"] });
    const result = await box.withKey(key, ["whoami"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("AUTHFORGE_API_KEY");
    expect(result.stderr).toContain("read:account");
    expect(result.stdout + result.stderr).not.toContain(key);
  });

  it("prints JSON", async () => {
    const key = box.server.addKey();
    const out = (await box.withKey(key, ["whoami", "--json"])).json();
    expect(out.key.scopes).toContain("read:apps");
    expect(out.account).toMatchObject({ email: "dev@example.com", creditBalance: 12_400 });
    expect(out.storage).toBe("env");
    expect(JSON.stringify(out)).not.toContain(key);
  });

  it("fails with exit 3 and a next step when signed out", async () => {
    const result = await box.cli(["whoami"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Not signed in.");
    expect(result.stderr).toContain("authforge login");
  });
});

describe("logout", () => {
  it("revokes the key on the server and removes it here", async () => {
    await box.cli(["login"]);
    const key = liveKey();
    const result = await box.cli(["logout"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Signed out");
    expect(box.server.keys.get(key)?.revoked).toBe(true);
    await expect(stat(join(box.dir, "credentials.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await box.cli(["whoami"])).code).toBe(3);
  });

  it("still removes the key when the server cannot be reached, and says it was not revoked", async () => {
    await box.cli(["login"]);
    box.server.fail({ path: "/v1/api-key", status: 0, destroy: true, times: 5 });
    const result = await box.cli(["logout"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("could not be revoked");
    expect(result.stderr).toContain("https://app.authforge.cc/api-keys");
    expect((await box.cli(["whoami"])).code).toBe(3);
  });

  it("is calm when nobody is signed in", async () => {
    const result = await box.cli(["logout"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Not signed in");
  });
});

describe("status and use", () => {
  it("status shows the balance and each app's day", async () => {
    const key = box.server.addKey();
    const app = box.server.addApp("Launcher");
    box.server.addLog(app.appId);
    box.server.addLog(app.appId, { result: "hwid_mismatch" });
    box.server.addApp("Editor", { paused: true });
    const result = await box.withKey(key, ["status"], { tty: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("12,400 credits");
    expect(result.stdout).toMatch(/Launcher\s+live\s+2\s+1/);
    expect(result.stdout).toMatch(/Editor\s+paused/);
  });

  it("use remembers an app by name, and commands then work on it", async () => {
    await box.cli(["login"]);
    const app = box.server.addApp("Launcher");
    box.server.addApp("Editor");
    box.server.addLicense(app.appId, { label: "first" });

    const ambiguous = await box.cli(["licenses", "list"]);
    expect(ambiguous.code).toBe(2);
    expect(ambiguous.stderr).toContain("Which app?");
    expect(ambiguous.stderr).toContain("Launcher");

    expect((await box.cli(["use", "launch"])).code).toBe(0);
    const listed = await box.cli(["licenses", "list", "--json"]);
    expect(listed.json().licenses).toHaveLength(1);
    expect((await box.cli(["use"])).stdout).toContain("Launcher");

    expect((await box.cli(["use", "--clear"])).code).toBe(0);
    expect((await box.cli(["licenses", "list"])).code).toBe(2);
  });

  it("use explains a name that matches nothing or too much", async () => {
    const key = box.server.addKey();
    box.server.addApp("Game Client");
    box.server.addApp("Game Server");
    const none = await box.withKey(key, ["use", "nope"]);
    expect(none.code).toBe(4);
    const many = await box.withKey(key, ["use", "game"]);
    expect(many.code).toBe(2);
    expect(many.stderr).toContain("Game Client");
    expect(many.stderr).toContain("Game Server");
  });
});
