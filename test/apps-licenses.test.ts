import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeApp } from "./fake-server.js";
import { Sandbox } from "./helpers.js";

let box: Sandbox;
let key: string;
let app: FakeApp;

const ALL = [
  "read:apps",
  "write:apps",
  "admin:apps",
  "read:licenses",
  "write:licenses",
  "read:logs",
  "read:account",
  "read:webhooks",
  "write:webhooks"
];

beforeEach(async () => {
  box = await Sandbox.create();
  key = box.server.addKey({ scopes: ALL });
  app = box.server.addApp("Launcher");
});

afterEach(async () => {
  await box.dispose();
});

const cli = (args: string[], options = {}) => box.withKey(key, args, options);

describe("apps", () => {
  it("list is tab-separated without a header when piped", async () => {
    box.server.addApp("Editor", { paused: true });
    const result = await cli(["apps", "list"]);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.split("\t").slice(0, 2)).toEqual(["Launcher", "live"]);
    expect(lines[0]).toContain(app.appId);
    expect(lines[1]?.split("\t")[1]).toBe("paused");
    expect(result.rawStdout).not.toContain("\u001b[");
  });

  it("list is an aligned table with a header on a terminal", async () => {
    const result = await cli(["apps", "ls"], { tty: true });
    expect(result.stdout).toMatch(/^Name\s+Status\s+Created\s+ID/);
    expect(result.stdout).toMatch(/Launcher\s+live\s+2026-11-02/);
  });

  it("list --json keeps the API's shape", async () => {
    const out = (await cli(["apps", "list", "--json"])).json();
    expect(out.apps).toEqual([{ appId: app.appId, name: "Launcher", paused: false, createdAt: app.createdAt }]);
  });

  it("show takes a name, the start of a name, or an ID", async () => {
    for (const ref of ["Launcher", "laun", app.appId]) {
      const out = (await cli(["apps", "show", ref, "--json"])).json();
      expect(out.appId).toBe(app.appId);
    }
    const viaFlag = await cli(["apps", "show", "--app", "Launcher"], { tty: true });
    expect(viaFlag.stdout).toMatch(/Hourly cap\s+no cap/);
  });

  it("create prints the app secret once, with a warning, for an app that requires it", async () => {
    box.server.newAppClientAuth = "secret";
    const result = await cli(["apps", "create", "Editor"], { tty: true });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Created Editor");
    expect(result.stdout).toMatch(/App ID\s+\S+\n\s*App secret\s+afs_[0-9a-f]+\n\s*Public key/);
    expect(result.stdout).not.toContain("for your own server");
    expect(result.stderr).toContain("shown this once");

    // A server that predates the setting: the same.
    box.server.newAppClientAuth = null;
    const older = await cli(["apps", "create", "Older"], { tty: true });
    expect(older.stdout).toMatch(/App ID\s+\S+\n\s*App secret\s+afs_[0-9a-f]+\n\s*Public key/);
    expect(older.stdout).not.toContain("for your own server");
  });

  it("create shows the secret under its own heading for an app that does not require it", async () => {
    const result = await cli(["apps", "create", "Editor"], { tty: true });
    expect(result.code).toBe(0);
    const [program = "", own = ""] = result.stdout.split("App secret, for your own server");
    expect(own).not.toBe("");
    expect(program).toMatch(/App ID\s+\S+/);
    expect(program).toMatch(/Public key\s+\S+/);
    expect(program).not.toContain("afs_");
    expect(own).toMatch(/App secret\s+afs_[0-9a-f]+/);
    expect(result.stderr).toContain("leave it out of your program");
    expect(result.stderr).toContain("3.1.0 or later");
    expect(result.stderr).not.toContain("Store it now");

    // Piped, the lines stay `label<TAB>value`, with no heading among them.
    const piped = await cli(["apps", "create", "Piped"]);
    expect(piped.stdout.trim().split("\n").slice(1).map((line) => line.split("\t")[0])).toEqual([
      "App ID",
      "Public key",
      "Signing key ID",
      "App secret"
    ]);

    const json = (await cli(["apps", "create", "Json", "--json"])).json();
    expect(json.clientAuth).toBe("key");
    expect(json.appSecret).toMatch(/^afs_/);
  });

  it("show says whether the app's software must send the secret", async () => {
    expect((await cli(["apps", "show", "Launcher"], { tty: true })).stdout).toMatch(/App secret\s+required/);
    app.clientAuth = "key";
    expect((await cli(["apps", "show", "Launcher"], { tty: true })).stdout).toMatch(/App secret\s+not required/);
    delete app.clientAuth;
    expect((await cli(["apps", "show", "Launcher"], { tty: true })).stdout).toMatch(/App secret\s+required/);
  });

  it("create --use makes the new app the default", async () => {
    await cli(["apps", "create", "Editor", "--use", "--json"]);
    const current = (await cli(["use", "--json"])).json();
    expect(current.defaultApp.name).toBe("Editor");
  });

  it("delete refuses without a terminal unless --yes is given", async () => {
    const refused = await cli(["apps", "delete", "Launcher"]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("Pass --yes");
    expect(box.server.apps.has(app.appId)).toBe(true);

    const done = await cli(["apps", "delete", "Launcher", "--yes"]);
    expect(done.code).toBe(0);
    expect(box.server.apps.has(app.appId)).toBe(false);
  });

  it("delete asks for the app's name on a terminal, and a wrong name cancels", async () => {
    const wrong = await cli(["apps", "delete", "Launcher"], { tty: true, stdin: "launcher\n" });
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("That does not match");
    expect(box.server.apps.has(app.appId)).toBe(true);

    const right = await cli(["apps", "delete", "Launcher"], { tty: true, stdin: "Launcher\n" });
    expect(right.code).toBe(0);
    expect(right.stderr).toContain("stops every one of its licenses");
    expect(box.server.apps.has(app.appId)).toBe(false);
  });

  it("delete explains that the demo app is protected", async () => {
    const demo = box.server.addApp("Demo", { isDemoApp: true });
    const result = await cli(["apps", "delete", demo.appId, "--yes"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("demo app cannot be deleted");
  });

  describe("kill-switch", () => {
    it("shows the switch, switches the app off with a message, and back on", async () => {
      const before = await cli(["apps", "kill-switch", "Launcher"]);
      expect(before.code).toBe(0);
      expect(before.stdout).toMatch(/Kill switch\s+off/);

      const on = await cli(["apps", "kill-switch", "Launcher", "--on", "--message", "  Update to 2.0.1.  ", "-y"]);
      expect(on.code).toBe(0);
      expect(box.server.apps.get(app.appId)?.killSwitch).toMatchObject({ on: true, message: "Update to 2.0.1." });
      // A separate state: the app is not paused.
      expect(box.server.apps.get(app.appId)?.paused).toBe(false);

      const shown = await cli(["apps", "show", "Launcher"]);
      expect(shown.stdout).toMatch(/Kill switch\s+on since/);
      expect(shown.stdout).toMatch(/Kill message\s+Update to 2\.0\.1\./);

      const off = await cli(["apps", "kill-switch", "Launcher", "--off"]);
      expect(off.code).toBe(0);
      expect(box.server.apps.get(app.appId)?.killSwitch).toEqual({ on: false, since: null, message: null });
    });

    it("prints the state as JSON", async () => {
      const result = await cli(["apps", "kill-switch", "Launcher", "--on", "-y", "--json"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, killSwitch: { on: true, message: null } });

      const state = await cli(["apps", "kill-switch", "Launcher", "--json"]);
      expect(JSON.parse(state.stdout)).toMatchObject({ appId: app.appId, killSwitch: { on: true } });
    });

    it.each([
      [["--on", "--off"], "not both"],
      [["--message", "x"], "--message goes with --on"],
      [["--off", "--message", "x"], "--message goes with --on"],
      [["--on", "--message", "x".repeat(201)], "at most 200"]
    ])("refuses %j before calling the server", async (flags, text) => {
      const result = await cli(["apps", "kill-switch", "Launcher", ...flags, "-y"]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(text);
      expect(box.server.apps.get(app.appId)?.killSwitch).toEqual({ on: false, since: null, message: null });
    });
  });

  it("pause and unpause", async () => {
    expect((await cli(["apps", "pause", "Launcher", "--reason", "leak", "-y"])).code).toBe(0);
    expect(box.server.apps.get(app.appId)).toMatchObject({ paused: true, pauseReason: "leak" });
    expect((await cli(["apps", "unpause", "Launcher"])).code).toBe(0);
    expect(box.server.apps.get(app.appId)?.paused).toBe(false);
  });

  it("set changes the caps, and `none` removes one", async () => {
    await cli(["apps", "set", "Launcher", "--max-credits-hour", "500", "--max-credits-day", "5000"]);
    expect(box.server.apps.get(app.appId)).toMatchObject({ maxCreditsPerHour: 500, maxCreditsPerDay: 5000 });
    await cli(["apps", "set", "Launcher", "--max-credits-hour", "none"]);
    expect(box.server.apps.get(app.appId)?.maxCreditsPerHour).toBeNull();
    const nothing = await cli(["apps", "set", "Launcher"]);
    expect(nothing.code).toBe(2);
  });

  it("stats and problems", async () => {
    box.server.addLog(app.appId);
    box.server.addLog(app.appId, { result: "hwid_mismatch", licenseKey: "AAAA-BBBB-CCCC-DDDD" });
    const stats = await cli(["apps", "stats", "Launcher"], { tty: true });
    expect(stats.stdout).toMatch(/Failed\s+1 \(50\.0%\)/);
    const problems = (await cli(["apps", "problems", "Launcher", "--json"])).json();
    expect(problems.problems).toMatchObject([{ result: "hwid_mismatch", count: 1 }]);
  });

  it("vars: set merges, types values, unset removes", async () => {
    await cli(["apps", "vars", "set", "motd=Hello there", "max_level=40", "beta=true", "-a", "Launcher"]);
    expect(box.server.apps.get(app.appId)?.variables).toEqual({ motd: "Hello there", max_level: 40, beta: true });
    await cli(["apps", "vars", "set", "build=0042", "--string", "-a", "Launcher"]);
    expect(box.server.apps.get(app.appId)?.variables.build).toBe("0042");
    const got = (await cli(["apps", "vars", "get", "-a", "Launcher", "--json"])).json();
    expect(Object.keys(got.variables)).toEqual(["motd", "max_level", "beta", "build"]);
    await cli(["apps", "vars", "unset", "beta", "-a", "Launcher"]);
    expect(box.server.apps.get(app.appId)?.variables).not.toHaveProperty("beta");
    const missing = await cli(["apps", "vars", "unset", "nope", "-a", "Launcher"]);
    expect(missing.code).toBe(4);
  });

  it("vars set says which limit is exceeded instead of sending it", async () => {
    const before = box.server.requests.length;
    const result = await cli(["apps", "vars", "set", `blob=${"x".repeat(5000)}`, "-a", app.appId, "--replace"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("4096");
    expect(box.server.calls("PUT", /variables/)).toHaveLength(0);
    expect(box.server.requests.length).toBe(before);
  });
});

describe("licenses", () => {
  it("create prints only the keys when piped", async () => {
    const result = await cli(["licenses", "create", "-n", "3", "--days", "30", "-a", "Launcher"]);
    expect(result.code).toBe(0);
    const keys = result.stdout.trimEnd().split("\n");
    expect(keys).toHaveLength(3);
    expect(keys.every((line) => /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(line))).toBe(true);
    expect(result.stderr).toBe("");
  });

  it("create sends the expiry, seats, label, email and an idempotency key", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    await cli(
      ["licenses", "create", "--days", "30", "--devices", "3", "--label", "batch-7", "--email", "Sam@Example.com", "-a", app.appId],
      { now: () => now }
    );
    const [call] = box.server.calls("POST", "/v1/licenses");
    expect(call?.body).toEqual({
      appId: app.appId,
      quantity: 1,
      expiresAt: "2027-01-02T12:00:00.000Z",
      maxHwidSlots: 3,
      label: "batch-7",
      email: "Sam@Example.com"
    });
    expect(call?.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("create passes a date on as typed (the API reads a bare date as 00:00 UTC), and never expires by default", async () => {
    await cli(["licenses", "create", "--expires", "2027-06-30", "-a", app.appId]);
    await cli(["licenses", "create", "-a", app.appId]);
    const bodies = box.server.calls("POST", "/v1/licenses").map((call) => call.body as { expiresAt: string | null });
    expect(bodies[0]?.expiresAt).toBe("2027-06-30");
    expect(bodies[1]?.expiresAt).toBeNull();
  });

  it("create checks its input before calling the API", async () => {
    for (const args of [
      ["-n", "101"],
      ["--days", "0"],
      ["--expires", "next tuesday"],
      ["--devices", "17"],
      ["--days", "3", "--expires", "2027-01-01"],
      ["--email", "not-an-address"]
    ]) {
      const result = await cli(["licenses", "create", "-a", app.appId, ...args]);
      expect(result.code, args.join(" ")).toBe(2);
    }
    expect(box.server.calls("POST", "/v1/licenses")).toHaveLength(0);
  });

  it("create on a terminal says what was made", async () => {
    const result = await cli(["licenses", "create", "-n", "2", "-a", "Launcher"], { tty: true });
    expect(result.stdout).toContain("Created 2 licenses for Launcher");
    expect(result.stdout).toContain("expires never");
  });

  it("explains that there are no credits, with where to buy them", async () => {
    box.server.account.creditBalance = 0;
    const result = await cli(["licenses", "create", "-a", app.appId]);
    expect(result.code).toBe(6);
    expect(result.stderr).toContain("no credits left");
    expect(result.stderr).toContain("https://app.authforge.cc/buy-credits");
  });

  it("list follows the cursor up to --limit, and says there are more", async () => {
    for (let i = 0; i < 7; i++) {
      box.server.addLicense(app.appId);
    }
    const result = await cli(["licenses", "list", "--limit", "5", "-a", app.appId]);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(5);
    expect(result.stderr).toContain("--cursor 5");
    const rest = await cli(["licenses", "list", "--cursor", "5", "-a", app.appId, "--json"]);
    expect(rest.json().licenses).toHaveLength(2);
    expect(rest.json().cursor).toBeNull();
  });

  it("list --all reads every page", async () => {
    for (let i = 0; i < 450; i++) {
      box.server.addLicense(app.appId);
    }
    const out = (await cli(["licenses", "list", "--all", "--json", "-a", app.appId])).json();
    expect(out.licenses).toHaveLength(450);
    expect(box.server.calls("GET", "/v1/licenses")).toHaveLength(3);
  });

  it("list shows a license past its date as expired", async () => {
    box.server.addLicense(app.appId, { expiresAt: "2026-01-01T00:00:00.000Z" });
    box.server.addLicense(app.appId, { status: "revoked" });
    const result = await cli(["licenses", "list", "-a", app.appId], { tty: true });
    expect(result.stdout).toMatch(/expired\s+2026-01-01/);
    expect(result.stdout).toMatch(/revoked\s+never/);
  });

  it("show prints the details", async () => {
    const license = box.server.addLicense(app.appId, {
      hwidList: ["hw-1", "hw-2"],
      maxHwidSlots: 3,
      label: "press copy",
      email: "sam@example.com",
      variables: { tier: "gold" }
    });
    const result = await cli(["licenses", "show", license.licenseKey], { tty: true });
    expect(result.stdout).toContain(license.licenseKey);
    expect(result.stdout).toMatch(/Devices\s+2 \/ 3/);
    expect(result.stdout).toContain("hw-2");
    expect(result.stdout).toContain("tier = gold");
  });

  it("show says a key does not exist, with exit 4", async () => {
    const result = await cli(["licenses", "show", "NOPE-NOPE-NOPE-NOPE"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("License not found");
  });

  it("revoke asks first; --yes skips the question", async () => {
    const license = box.server.addLicense(app.appId);
    const refused = await cli(["licenses", "revoke", license.licenseKey]);
    expect(refused.code).toBe(2);
    const declined = await cli(["licenses", "revoke", license.licenseKey], { tty: true, stdin: "n\n" });
    expect(declined.code).toBe(1);
    expect(box.server.licenses.get(license.licenseKey)?.status).toBe("active");
    const agreed = await cli(["licenses", "revoke", license.licenseKey], { tty: true, stdin: "y\n" });
    expect(agreed.code).toBe(0);
    expect(box.server.licenses.get(license.licenseKey)?.status).toBe("revoked");
    expect((await cli(["licenses", "activate", license.licenseKey])).code).toBe(0);
    expect(box.server.licenses.get(license.licenseKey)?.status).toBe("active");
  });

  it("several keys: one that fails does not stop the rest, and the exit code says so", async () => {
    const a = box.server.addLicense(app.appId);
    const b = box.server.addLicense(app.appId);
    const result = await cli(["licenses", "revoke", a.licenseKey, "NOPE-NOPE-NOPE-NOPE", b.licenseKey, "--yes", "--json"]);
    expect(result.code).toBe(4);
    const out = result.json();
    expect(out.ok).toBe(false);
    expect(out.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, false, true]);
    expect(box.server.licenses.get(b.licenseKey)?.status).toBe("revoked");
  });

  it("extend --days adds to the current expiry, or to now when it has passed", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const future = box.server.addLicense(app.appId, { expiresAt: "2026-12-10T00:00:00.000Z" });
    const past = box.server.addLicense(app.appId, { expiresAt: "2026-01-01T00:00:00.000Z" });
    await cli(["licenses", "extend", future.licenseKey, "--days", "30"], { now: () => now });
    await cli(["licenses", "extend", past.licenseKey, "--days", "30"], { now: () => now });
    expect(box.server.licenses.get(future.licenseKey)?.expiresAt).toBe("2027-01-09T00:00:00.000Z");
    expect(box.server.licenses.get(past.licenseKey)?.expiresAt).toBe("2027-01-02T12:00:00.000Z");
  });

  it("extend --until sets a date, and a license that never expires is left alone by --days", async () => {
    const dated = box.server.addLicense(app.appId, { expiresAt: "2026-12-10T00:00:00.000Z" });
    await cli(["licenses", "extend", dated.licenseKey, "--until", "2028-01-01"]);
    expect(box.server.licenses.get(dated.licenseKey)?.expiresAt).toBe("2028-01-01T00:00:00.000Z");
    const lifetime = box.server.addLicense(app.appId);
    const result = await cli(["licenses", "extend", lifetime.licenseKey, "--days", "30"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("never expires");
    expect(box.server.licenses.get(lifetime.licenseKey)?.expiresAt).toBeNull();
    expect((await cli(["licenses", "extend", dated.licenseKey])).code).toBe(2);
  });

  it("sign-out stamps each key and leaves the license active with its devices", async () => {
    const one = box.server.addLicense(app.appId, { hwidList: ["hw-1"] });
    const two = box.server.addLicense(app.appId);

    const result = await cli(["licenses", "sign-out", one.licenseKey, two.licenseKey, "-y"]);

    expect(result.code).toBe(0);
    for (const license of [one, two]) {
      const stored = box.server.licenses.get(license.licenseKey) as { status: string; signedOutAt?: string };
      expect(stored.status).toBe("active");
      expect(typeof stored.signedOutAt).toBe("string");
    }
    expect(box.server.licenses.get(one.licenseKey)?.hwidList).toEqual(["hw-1"]);
  });

  it("reset-hwid, set-devices, set-email and delete", async () => {
    const license = box.server.addLicense(app.appId, { hwidList: ["hw-1"] });
    const k = license.licenseKey;
    expect((await cli(["licenses", "reset-hwid", k, "-y"])).code).toBe(0);
    expect(box.server.licenses.get(k)?.hwidList).toEqual([]);

    expect((await cli(["licenses", "set-devices", k, "4"])).code).toBe(0);
    expect(box.server.licenses.get(k)?.maxHwidSlots).toBe(4);
    expect((await cli(["licenses", "set-devices", k, "40"])).code).toBe(2);

    const email = await cli(["licenses", "set-email", k, "Sam@Example.com"]);
    expect(email.stdout).toContain("sam@example.com");
    expect((await cli(["licenses", "set-email", k, "--clear"])).code).toBe(0);
    expect(box.server.licenses.get(k)?.email).toBeUndefined();
    expect((await cli(["licenses", "set-email", k])).code).toBe(2);

    expect((await cli(["licenses", "delete", k, "--yes"])).code).toBe(0);
    expect(box.server.licenses.has(k)).toBe(false);
  });

  it("vars on a license", async () => {
    const license = box.server.addLicense(app.appId, { variables: { tier: "silver" } });
    await cli(["licenses", "vars", "set", license.licenseKey, "tier=gold", "seats=5"]);
    expect(box.server.licenses.get(license.licenseKey)?.variables).toEqual({ tier: "gold", seats: 5 });
    await cli(["licenses", "vars", "unset", license.licenseKey, "seats"]);
    const got = (await cli(["licenses", "vars", "get", license.licenseKey, "--json"])).json();
    expect(got.variables).toEqual({ tier: "gold" });
  });
});

describe("import and offline files", () => {
  it("import --dry-run checks the file and writes nothing; a real import can be undone", async () => {
    const file = join(box.dir, "keys.csv");
    await writeFile(file, "key,note\nIMPORT-0001\nIMPORT-0002\nbad key!\n");
    const dry = await cli(["licenses", "import", file, "--dry-run", "-a", app.appId], { tty: true });
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("2 would be created");
    expect(dry.stdout).toContain("1 rejected");
    expect(box.server.licenses.size).toBe(0);
    expect(box.server.calls("POST", "/v1/licenses/import")[0]?.body).toMatchObject({ dryRun: true });

    const refused = await cli(["licenses", "import", file, "-a", app.appId]);
    expect(refused.code).toBe(2);

    const real = (await cli(["licenses", "import", file, "-a", app.appId, "--yes", "--json"])).json();
    expect(real.summary.created).toBe(2);
    expect(box.server.licenses.size).toBe(2);

    const undo = await cli(["licenses", "import-undo", real.importId, "-a", app.appId, "--yes"]);
    expect(undo.code).toBe(0);
    expect(undo.stdout).toContain("Deleted 2 licenses");
    expect(box.server.licenses.size).toBe(0);
  });

  it("import says so when the file is missing", async () => {
    const result = await cli(["licenses", "import", join(box.dir, "nope.csv"), "-a", app.appId, "-y"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no such file");
  });

  it("offline mint writes the file byte for byte and reports the cost", async () => {
    const license = box.server.addLicense(app.appId);
    const out = join(box.dir, "customer.authforge");
    const result = await cli(
      ["licenses", "offline", "mint", license.licenseKey, "--hwid", "hw-1", "--hwid", "hw-2", "--days", "90", "--out", out],
      { tty: true }
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("2 devices");
    expect(result.stdout).toContain("1 credit");
    expect(await readFile(out, "utf8")).toMatch(/^AUTHFORGE-OFFLINE-1\n/);
    const [call] = box.server.calls("POST", /offline-files$/);
    expect(call?.body).toMatchObject({ hwidMode: "bound", hwids: ["hw-1", "hw-2"] });
    expect(call?.headers["idempotency-key"]).toBeTruthy();

    const again = await cli(["licenses", "offline", "mint", license.licenseKey, "--any-machine", "--expires", "never", "--out", out]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
    expect(box.server.calls("POST", /offline-files$/)).toHaveLength(1);
  });

  it("offline mint --out - writes the file to stdout and nothing else", async () => {
    const license = box.server.addLicense(app.appId);
    const result = await cli(["licenses", "offline", "mint", license.licenseKey, "--any-machine", "--expires", "never", "--out", "-"]);
    expect(result.rawStdout).toMatch(/^AUTHFORGE-OFFLINE-1\n[A-Za-z0-9+/=]+\n$/);
    expect(box.server.calls("POST", /offline-files$/)[0]?.body).toEqual({ expiresAt: null, hwidMode: "any", allowUnbound: true });
  });

  it("offline mint needs to know the machines and the expiry", async () => {
    const license = box.server.addLicense(app.appId);
    expect((await cli(["licenses", "offline", "mint", license.licenseKey, "--days", "30"])).code).toBe(2);
    expect((await cli(["licenses", "offline", "mint", license.licenseKey, "--any-machine"])).code).toBe(2);
    expect(box.server.calls("POST", /offline-files$/)).toHaveLength(0);
  });

  it("offline list, machines and release", async () => {
    const license = box.server.addLicense(app.appId, { maxHwidSlots: 2 });
    box.server.offlineMachines.set(license.licenseKey, [
      { hwidHash: "aa11bb22cc33", hwid: "hw-1", jti: "j1", kid: "k1", activatedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" },
      { hwidHash: "dd44ee55ff66", hwid: "hw-2", jti: "j2", kid: "k1", activatedAt: "2026-12-02T10:00:00.000Z", updatedAt: "2026-12-02T10:00:00.000Z" }
    ]);
    const machines = await cli(["licenses", "offline", "machines", license.licenseKey], { tty: true });
    expect(machines.stdout).toContain("aa11bb22cc33");
    expect(machines.stderr).toContain("2 of 2 seats used");

    const released = await cli(["licenses", "offline", "release", license.licenseKey, "aa11", "--yes"]);
    expect(released.code).toBe(0);
    expect(box.server.offlineMachines.get(license.licenseKey)).toHaveLength(1);
    expect((await cli(["licenses", "offline", "release", license.licenseKey, "zz", "--yes"])).code).toBe(4);
    expect((await cli(["licenses", "offline", "list", license.licenseKey, "--json"])).json().files).toEqual([]);
  });
});
