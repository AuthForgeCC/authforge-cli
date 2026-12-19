// The interactive mode, drawn into a fake terminal and driven by key presses.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { width } from "../src/core/width.js";
import { KEY, Tui, type TuiOptions } from "./tui-harness.js";

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

let open: Tui[] = [];

async function tui(options: TuiOptions = {}): Promise<Tui> {
  const created = await Tui.create(options);
  open.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(open.map((each) => each.dispose()));
  open = [];
});

/** Every frame must be exactly the terminal's size: nothing wraps, nothing scrolls. */
function expectFits(t: Tui): void {
  const lines = t.lines();
  expect(lines.length).toBeLessThanOrEqual(t.screen.rows);
  for (const line of lines) {
    expect(width(line), line).toBeLessThanOrEqual(t.screen.columns);
  }
}

describe("apps", () => {
  it("shows the list, a detail pane, the account and the keys", async () => {
    const t = await tui({ columns: 110, rows: 26 });
    const app = t.server.addApp("Launcher");
    t.server.addApp("Level Editor", { paused: true });
    t.start();
    const frame = await t.waitFor("Hourly cap");

    const lines = t.lines();
    expect(lines[0]).toMatch(/^ AuthForge › Apps\s+dev@example\.com · [\d,]+ credits · key expires in \d+ d$/);
    expect(lines[1]).toMatch(/^─+$/);
    expect(frame).toMatch(/❯ Launcher\s+live/);
    expect(frame).toMatch(/Level Editor\s+paused/);
    // The pane describes the selected app.
    expect(frame).toContain(app.appId);
    expect(lines.at(-1)).toContain("⏎ licenses");
    expect(lines.at(-1)).toContain("? help");
    expectFits(t);
  });

  it("moves the selection and remembers it when coming back", async () => {
    const t = await tui();
    t.server.addApp("Alpha");
    const second = t.server.addApp("Bravo");
    t.server.addLicense(second.appId, {});
    t.start();
    await t.waitFor("Bravo");

    await t.press(KEY.down);
    await t.waitFor(/❯ Bravo/);
    await t.press(KEY.enter);
    await t.waitFor("AuthForge › Bravo › Licenses");
    await t.press(KEY.esc);
    await t.waitFor(/❯ Bravo/);
  });

  it("explains the keys with ? and closes on any key", async () => {
    const t = await tui();
    t.server.addApp("Alpha");
    t.start();
    await t.waitFor("Alpha");

    await t.press("?");
    const help = await t.waitFor("Keys · Apps");
    expect(help).toContain("Delete the app and stop all its licenses");
    expect(help).toContain("Quit (Ctrl+C works everywhere)");
    expectFits(t);
    await t.press("x");
    await t.waitFor((frame) => !frame.includes("Keys · Apps"));
  });

  it("deletes an app only after its name is typed", async () => {
    const t = await tui();
    t.server.addApp("Alpha");
    t.server.addApp("Bravo");
    t.start();
    await t.waitFor("Bravo");

    await t.press("d");
    await t.waitFor("Type Alpha to confirm");
    await t.type("alp");
    await t.press(KEY.enter);
    // The wrong text deletes nothing and the question stays.
    expect(t.server.calls("DELETE", /^\/v1\/apps\//)).toHaveLength(0);
    await t.waitFor("Type Alpha to confirm");

    await t.press(KEY.esc);
    await t.waitFor((frame) => !frame.includes("to confirm"));
    await t.press("d");
    await t.waitFor("Type Alpha to confirm");
    await t.type("Alpha");
    // The row goes with the message, before the refreshed list comes back.
    const release = t.server.hold("GET", "/v1/apps");
    await t.press(KEY.enter);
    await t.waitFor((frame) => frame.includes("Deleted Alpha.") && !/Alpha\s+live/.test(frame) && /❯ Bravo/.test(frame));
    expect(t.server.calls("DELETE", /^\/v1\/apps\//)).toHaveLength(1);
    release();
  });

  it("shows a pause at once, so a second p resumes even while the list is still refreshing", async () => {
    const t = await tui();
    t.server.addApp("Alpha");
    t.start();
    await t.waitFor(/Alpha\s+live/);

    await t.press("p");
    await t.waitFor("Pause Alpha?");
    // The refresh after the pause does not come back until the test lets it.
    const release = t.server.hold("GET", "/v1/apps");
    await t.press("y");
    await t.waitFor((frame) => frame.includes("Paused Alpha.") && /Alpha\s+paused/.test(frame));

    await t.press("p");
    await t.waitFor("Alpha is live again.");
    expect(t.frame()).not.toContain("Pause Alpha?");
    expect(t.server.calls("POST", /\/pause$/)).toHaveLength(1);
    expect(t.server.calls("POST", /\/unpause$/)).toHaveLength(1);
    release();
    await t.waitFor(/Alpha\s+live/);
  });

  it("creates an app that does not require its secret, and shows the secret under its own heading", async () => {
    const t = await tui({ rows: 40 });
    t.server.addApp("Alpha");
    t.start();
    await t.waitFor("Alpha");

    await t.press("n");
    await t.waitFor("New app");
    await t.type("Editor");
    await t.press(KEY.enter);
    const created = await t.waitFor("Created Editor");
    const [program = "", own = ""] = created.split("App secret, for your own server");
    expect(own).not.toBe("");
    expect(program).toMatch(/App ID\s+\S+/);
    expect(program).toMatch(/Public key\s+\S+/);
    expect(program).toContain("Neither is a secret");
    expect(program).not.toContain("afs_");
    expect(own).toMatch(/App secret\s+afs_/);
    expect(own).toContain("leave it out of your program");
    await t.press("x");
    const after = await t.waitFor(/Editor\s+live/);
    expect(after).not.toContain("afs_");
  });

  it("creates an app and shows its secret once, in a dialog", async () => {
    const t = await tui();
    t.server.newAppClientAuth = "secret";
    t.server.addApp("Alpha");
    t.start();
    await t.waitFor("Alpha");

    await t.press("n");
    await t.waitFor("New app");
    await t.type("Editor");
    await t.press(KEY.enter);
    const created = await t.waitFor("Created Editor");
    expect(created).toMatch(/App secret\s+afs_/);
    expect(created).toContain("shown this once");
    await t.press("x");
    const after = await t.waitFor(/Editor\s+live/);
    expect(after).not.toContain("afs_");
  });

  it("drops the detail pane when the terminal is narrow, and adapts to a resize", async () => {
    const t = await tui({ columns: 110, rows: 26 });
    t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Hourly cap");

    await t.resize(60, 16);
    await t.waitFor((frame) => !frame.includes("│"));
    expect(t.lines()[1]).toBe("─".repeat(60));
    expectFits(t);

    // Too small to be useful: say so instead of drawing a broken screen.
    await t.resize(30, 8);
    await t.waitFor("Make the window a little");
    expectFits(t);

    await t.resize(120, 30);
    await t.waitFor("Hourly cap");
    expectFits(t);
  });
});

describe("licenses", () => {
  it("lists licenses and opens one", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    const license = t.server.addLicense(app.appId, { label: "press copy", hwidList: ["hw-1"] });
    t.server.addLicense(app.appId, { expiresAt: "2027-03-01T00:00:00.000Z" });
    t.start();
    await t.waitFor("Launcher");

    await t.press(KEY.enter);
    const list = await t.waitFor("2 loaded");
    expect(list).toMatch(/Key\s+Status\s+Expires\s+Devices/);
    expect(list).toContain(`❯ ${license.licenseKey}  active  never`);
    expect(list).toContain("2027-03-01");
    expectFits(t);

    await t.press(KEY.enter);
    const detail = await t.waitFor("Bound to");
    expect(detail).toContain(`Licenses › ${license.licenseKey}`);
    expect(detail).toMatch(/Bound to\s+hw-1/);
    expect(detail).toMatch(/Label\s+press copy/);
  });

  it("loads a long list a page at a time, as the selection nears the end", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    for (let i = 0; i < 230; i++) {
      t.server.addLicense(app.appId, {});
    }
    t.start();
    await t.waitFor("Launcher");
    await t.press(KEY.enter);
    await t.waitFor("100 loaded, more below");
    expect(t.server.calls("GET", "/v1/licenses")).toHaveLength(1);

    await t.press("G");
    await t.waitFor("200 loaded, more below");
    await t.press("G");
    await t.waitFor((frame) => frame.includes("230 loaded") && !frame.includes("more below"));
    expect(t.server.calls("GET", "/v1/licenses")).toHaveLength(3);
    expectFits(t);
  });

  it("asks before revoking, and does nothing on no", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    const license = t.server.addLicense(app.appId, {});
    t.start();
    await t.waitFor("Launcher");
    await t.press(KEY.enter);
    await t.waitFor("1 loaded");

    await t.press("r");
    await t.waitFor(`Revoke ${license.licenseKey}?`);
    await t.press("n");
    await t.waitFor((frame) => !frame.includes("Revoke "));
    expect(t.server.calls("PUT", /^\/v1\/licenses\//)).toHaveLength(0);

    await t.press("r");
    await t.waitFor(`Revoke ${license.licenseKey}?`);
    await t.press("y");
    await t.waitFor(`${license.licenseKey}  revoked`);
    expect(t.server.calls("PUT", /^\/v1\/licenses\//)).toHaveLength(1);
    expect(t.server.licenses.get(license.licenseKey)?.status).toBe("revoked");
  });

  it("extends and deletes a license from its own screen", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    const license = t.server.addLicense(app.appId, { expiresAt: "2027-03-01T00:00:00.000Z" });
    t.start();
    await t.waitFor("Launcher");
    await t.press(KEY.enter);
    await t.waitFor("1 loaded");
    await t.press(KEY.enter);
    await t.waitFor(/Expires\s+2027-03-01/);

    await t.press("e");
    await t.waitFor(`Extend ${license.licenseKey}`);
    await t.type("soon");
    await t.press(KEY.enter);
    // Not a date and not days: the question stays, with the reason.
    await t.waitFor('"soon" is not a date.');
    expect(t.server.calls("PUT", /^\/v1\/licenses\//)).toHaveLength(0);
    await t.press(...Array.from({ length: 4 }, () => KEY.backspace));
    await t.type("30d");
    await t.press(KEY.enter);
    await t.waitFor(/Expires\s+2027-03-31/);
    expect(t.server.licenses.get(license.licenseKey)?.expiresAt).toBe("2027-03-31T00:00:00.000Z");

    await t.press("d");
    await t.waitFor(`Delete ${license.licenseKey}?`);
    await t.press("y");
    // Back on the list, which no longer has it.
    await t.waitFor((frame) => frame.includes("Launcher › Licenses") && !frame.includes(`› ${license.licenseKey}`) && frame.includes("Deleted"));
    expect(t.server.licenses.has(license.licenseKey)).toBe(false);
    await t.waitFor((frame) => !frame.includes(`${license.licenseKey}  active`));
  });

  it("filters the list as you type", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    const first = t.server.addLicense(app.appId, { label: "reviewer" });
    const second = t.server.addLicense(app.appId, { label: "streamer" });
    t.start();
    await t.waitFor("Launcher");
    await t.press(KEY.enter);
    await t.waitFor("2 loaded");

    await t.press("/");
    await t.type("stream");
    const filtered = await t.waitFor((frame) => !frame.includes(first.licenseKey));
    expect(filtered).toContain(second.licenseKey);
    await t.press(KEY.esc);
    await t.waitFor(first.licenseKey);
  });

  it("creates licenses from a form that says what is wrong", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Launcher");
    await t.press(KEY.enter);
    await t.waitFor("AuthForge › Launcher › Licenses");

    await t.press("n");
    await t.waitFor("How many");
    // Three licenses, with an expiry that cannot be read.
    await t.press(KEY.backspace, "3", KEY.down);
    await t.press(...Array.from({ length: 5 }, () => KEY.backspace));
    await t.type("soon");
    await t.press(KEY.enter);
    await t.waitFor("Write never, a number of days such as 30d");
    expect(t.server.calls("POST", "/v1/licenses")).toHaveLength(0);

    await t.press(...Array.from({ length: 4 }, () => KEY.backspace));
    await t.type("30d");
    await t.press(KEY.enter);
    const done = await t.waitFor("Created 3 licenses for Launcher");
    const keys = [...t.server.licenses.values()].filter((license) => license.appId === app.appId);
    expect(keys).toHaveLength(3);
    for (const license of keys) {
      expect(done).toContain(license.licenseKey);
      expect(license.expiresAt).not.toBeNull();
    }

    await t.press(KEY.enter);
    await t.waitFor("3 loaded");
  });
});

describe("live log", () => {
  it("shows what is there, then new rows as they arrive", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    t.server.addLog(app.appId, {});
    t.server.addLog(app.appId, { result: "hwid_mismatch", detail: "bound to another device" });
    t.start();
    await t.waitFor("Launcher");

    await t.press("t");
    const first = await t.waitFor("2 rows");
    expect(first).toContain("✓ success");
    expect(first).toContain("✗ hwid_mismatch");
    expect(first).toContain("live");

    t.server.addLog(app.appId, { result: "license_revoked", licenseKey: "ZZZZ-ZZZZ-ZZZZ-ZZZZ" });
    t.tick();
    const next = await t.waitFor("3 rows");
    expect(next).toContain("ZZZZ-ZZZZ-ZZZZ-ZZZZ");
    expectFits(t);
  });

  it("can show failures only, and the whole row on enter", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    t.server.addLog(app.appId, {});
    t.server.addLog(app.appId, { result: "hwid_mismatch", detail: "bound to another device" });
    t.server.addLog(app.appId, {});
    t.start();
    await t.waitFor("Launcher");
    await t.press("t");
    await t.waitFor("3 rows");

    await t.press("f");
    const failures = await t.waitFor("1 of 3 rows");
    expect(failures).toContain("failures only");
    expect(failures).not.toContain("✓ success");

    await t.press(KEY.up, KEY.enter);
    const detail = await t.waitFor(/Detail\s+bound to another device/);
    expect(detail).toMatch(/SDK\s+node\/2\.1\.0/);
  });

  it("keeps going when the network drops, and says so", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    t.server.addLog(app.appId, {});
    t.start();
    await t.waitFor("Launcher");
    await t.press("t");
    await t.waitFor("1 rows");

    // More faults than the client retries on its own.
    t.server.fail({ method: "GET", path: /\/logs\/tail/, status: 503, body: { error: "maintenance", message: "Back soon." }, times: 4 });
    for (let i = 0; i < 12 && !t.frame().includes("trying again"); i++) {
      t.tick();
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await t.waitFor("connection lost, trying again");

    t.server.addLog(app.appId, { licenseKey: "BACK-BACK-BACK-BACK" });
    for (let i = 0; i < 12 && !t.frame().includes("BACK-BACK"); i++) {
      t.tick();
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const back = await t.waitFor("BACK-BACK-BACK-BACK");
    expect(back).not.toContain("connection lost");
  });
});

describe("webhooks", () => {
  it("creates one, shows its secret once, and tests it", async () => {
    const t = await tui();
    t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Launcher");
    await t.press("w");
    await t.waitFor("This app has no webhooks.");

    await t.press("n");
    await t.waitFor("New webhook");
    await t.type("http://example.com/hook");
    await t.press(KEY.enter);
    await t.waitFor("The URL must start with https://.");
    await t.press(KEY.home, KEY.right, KEY.right, KEY.right, KEY.right);
    await t.type("s");
    await t.press(KEY.enter);
    await t.waitFor("Which events?");
    await t.press(KEY.enter);
    const created = await t.waitFor("Webhook created");
    const secret = /Signing secret\s+(\S+)/.exec(created)?.[1] ?? "";
    expect(secret.length).toBeGreaterThan(20);
    expect(created).toContain("shown this once");

    await t.press("x");
    const list = await t.waitFor(/❯ https:\/\/example\.com\/hook/);
    expect(list).not.toContain(secret);
    expect(t.server.calls("POST", /\/webhooks$/)).toHaveLength(1);

    await t.press("t");
    await t.waitFor(/The endpoint (answered|did not answer)/);
    expect(t.server.calls("POST", /\/webhooks\/[^/]+\/test$/)).toHaveLength(1);
    expectFits(t);
  });

  it("opens a webhook's deliveries", async () => {
    const t = await tui();
    const app = t.server.addApp("Launcher");
    t.server.addWebhook(app.appId);
    t.start();
    await t.waitFor("Launcher");
    await t.press("w");
    await t.waitFor(/❯ https:\/\/example\.com\/hooks\/authforge/);
    await t.press(KEY.enter);
    await t.waitFor("Nothing was sent to this webhook in the last 14 days.");
    await t.press(KEY.esc);
    await t.waitFor("1 webhook");
  });
});

describe("what the key may do", () => {
  it("refuses an action the key has no scope for, without asking the server", async () => {
    const t = await tui({ scopes: ["read:apps", "read:licenses"] });
    t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Launcher");

    await t.press("n");
    const refused = await t.waitFor("This key lacks write:apps");
    expect(refused).toContain("Press a, then s");
    expect(t.server.calls("POST", "/v1/apps")).toHaveLength(0);
  });

  it("shows a screen it cannot load as a scope problem", async () => {
    const t = await tui({ scopes: ["read:apps"] });
    t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Launcher");

    await t.press(KEY.enter);
    await t.waitFor("read:licenses");
    expect(t.server.calls("GET", /^\/v1\/licenses/)).toHaveLength(0);
  });

  it("stops with what to do when AUTHFORGE_API_KEY is refused", async () => {
    const t = await tui({ signedOut: true, env: { AUTHFORGE_API_KEY: "af_live_0000000000000000000000000000000000000000" } });
    t.start();
    const frame = await t.waitFor("AUTHFORGE_API_KEY");
    expect(frame).toContain("✗ The API key is not valid.");
    expect(t.lines().at(-1)).toBe(" q quit");
    expect(frame).not.toContain("af_live_0000000000000000000000000000000000000000");
    await t.press("q");
    expect(await t.exitCode).toBe(3);
  });
});

describe("signing in", () => {
  it("pairs the device, stores the key, and never draws it", async () => {
    const t = await tui({ signedOut: true });
    t.server.addApp("Launcher");
    t.server.pairing.afterPolls = 2;
    t.start();
    const welcome = await t.waitFor("Welcome to AuthForge");
    expect(welcome).toContain("✓ read:licenses");

    await t.press(KEY.enter);
    const waiting = await t.waitFor("Waiting for approval");
    const code = [...t.server.pairings.values()][0]?.userCode ?? "";
    expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(waiting).toContain(code.split("").join(" "));
    expect(waiting).toContain(`https://app.authforge.cc/pair?code=${code}`);
    expect(t.opened).toEqual([`https://app.authforge.cc/pair?code=${code}`]);

    for (let i = 0; i < 10 && !t.frame().includes("Launcher"); i++) {
      t.tick();
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await t.waitFor("Signed in. The key is stored in a file only your user account can read.");
    // The notice can be drawn while the app list is still loading ("Starting…"),
    // as on a slow runner; the list follows.
    await t.waitFor("Launcher");

    const stored = JSON.parse(await readFile(join(t.dir, "credentials.json"), "utf8")) as Record<string, unknown>;
    const key = JSON.stringify(stored).match(/af_live_[A-Za-z0-9]+/)?.[0] ?? "";
    expect(t.server.keys.has(key)).toBe(true);
    // The key reaches the file, and no frame.
    expect(t.screen.frames.some((frame) => frame.includes(key))).toBe(false);
    expect(t.screen.controls.some((chunk) => chunk.includes(key))).toBe(false);
  });

  it("says so when the request is refused, and offers another try", async () => {
    const t = await tui({ signedOut: true });
    t.server.pairing.outcome = "deny";
    t.server.pairing.afterPolls = 1;
    t.start();
    await t.waitFor("Welcome to AuthForge");
    await t.press(KEY.enter);
    await t.waitFor("Waiting for approval");
    for (let i = 0; i < 10 && !t.frame().includes("refused"); i++) {
      t.tick();
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const refused = await t.waitFor("The request was refused on the pairing page. Nothing was stored.");
    expect(refused).toContain("⏎ try again");
  });

  it("lets the scopes be chosen first", async () => {
    const t = await tui({ signedOut: true });
    t.start();
    await t.waitFor("Welcome to AuthForge");

    await t.press("s");
    await t.waitFor("What may this key do?");
    // The first scope is read:apps: untick it.
    await t.press(" ", KEY.enter);
    await t.waitFor((frame) => !frame.includes("What may this key do?") && !frame.includes("✓ read:apps"));
    await t.press(KEY.enter);
    await t.waitFor("Waiting for approval");
    const asked = t.server.calls("POST", "/device/pairing")[0]?.body as { scopes: string[] };
    expect(asked.scopes).not.toContain("read:apps");
    expect(asked.scopes).toContain("read:licenses");
  });
});

describe("the terminal", () => {
  it("draws no colour and no escape codes with NO_COLOR", async () => {
    const t = await tui();
    t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Hourly cap");
    expect(t.rawFrame()).toBe(t.frame());
  });

  it("draws colour when the terminal has it, with the same text", async () => {
    const plain = await tui();
    const coloured = await tui({ env: { NO_COLOR: undefined, FORCE_COLOR: "3" } });
    for (const t of [plain, coloured]) {
      t.server.addApp("Launcher");
      t.start();
      await t.waitFor("Hourly cap");
    }
    expect(coloured.rawFrame()).toContain("\u001b[");
    // Same layout either way: the app ID is the only thing that differs.
    const text = (t: Tui): string => t.frame().replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/127\.0\.0\.1:\d+/g, "<host>");
    expect(text(coloured)).toBe(text(plain));
  });

  it("uses plain ASCII where the terminal cannot draw more", async () => {
    const t = await tui({ env: { AUTHFORGE_ASCII: "1" } });
    t.server.addApp("Launcher");
    t.start();
    await t.waitFor("Hourly cap");
    // eslint-disable-next-line no-control-regex
    expect(t.frame()).toMatch(/^[\u0000-\u007f]*$/);
    expect(t.lines().at(-1)).toContain("enter licenses");
  });

  it("offers to try again when the service cannot be reached", async () => {
    const t = await tui();
    t.server.addApp("Launcher");
    t.server.fail({ method: "GET", path: "/v1/apps", status: 401, body: { error: "invalid_api_key", message: "Invalid API key" } });
    t.start();
    // The key was fine a moment ago (the account answered) and is refused now.
    const frame = await t.waitFor(/Press r to try again|AUTHFORGE_API_KEY/);
    expectFits(t);
    expect(frame).not.toContain("undefined");
  });

  it("never runs pasted text as key presses", async () => {
    const t = await tui();
    t.server.addApp("Alpha");
    t.server.addApp("Bravo");
    t.start();
    await t.waitFor("Bravo");

    // "d" would ask to delete, "q" would quit.
    await t.press(`${PASTE_START}dAlpha\rq${PASTE_END}`);
    await t.press(KEY.down);
    const frame = await t.waitFor(/❯ Bravo/);
    expect(frame).not.toContain("to confirm");
    expect(t.server.calls("DELETE", /^\/v1\/apps\//)).toHaveLength(0);

    // Into a filter that is being typed, a paste is text.
    await t.press("/");
    await t.press(`${PASTE_START}brav${PASTE_END}`);
    await t.waitFor((now) => !/Alpha\s+live/.test(now) && /Bravo\s+live/.test(now));
  });

  it("takes a held key that arrives in one read as one press", async () => {
    const t = await tui();
    for (const name of ["Alpha", "Bravo", "Charlie"]) {
      t.server.addApp(name);
    }
    t.start();
    await t.waitFor("Charlie");
    await t.press("jj");
    await t.waitFor(/❯ Bravo/);
  });

  it("leaves with q, and with Ctrl+C even from a dialog", async () => {
    const first = await tui();
    first.server.addApp("Launcher");
    first.start();
    await first.waitFor("Launcher");
    await first.press("q");
    expect(await first.exitCode).toBe(0);

    const second = await tui();
    second.server.addApp("Launcher");
    second.start();
    await second.waitFor("Launcher");
    await second.press("d");
    await second.waitFor("to confirm");
    await second.press(KEY.ctrlC);
    expect(await second.exitCode).toBe(130);
    expect(second.server.calls("DELETE", /^\/v1\/apps\//)).toHaveLength(0);
  });
});
