// Records what the README's screenshots and demo show: the real interactive
// mode and the real commands, run against the fake API with made-up data.
// `npm run media` (scripts/media.mjs) bundles and runs this, then draws what
// it recorded. Nothing here talks to the real service or shows a real account.

import { writeFile } from "node:fs/promises";
import type { LogRow } from "../src/api/types.js";
import { run } from "../src/core/run.js";
import { startFakeServer, type FakeServer } from "./fake-server.js";
import { Capture, fakeStdin } from "./helpers.js";
import { KEY, Tui } from "./tui-harness.js";

const COLUMNS = 100;
const ROWS = 26;
const COLOUR = { NO_COLOR: undefined, FORCE_COLOR: "3" };

/** The same numbers on every run, so a new recording only differs where the CLI does. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}
let random = seeded(1);
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
const chars = (alphabet: string, length: number): string => Array.from({ length }, () => pick([...alphabet])).join("");
const licenseKey = (): string => [0, 1, 2, 3].map(() => chars("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 4)).join("-");
const uuid = (): string => [8, 4, 4, 4, 12].map((n) => chars("0123456789abcdef", n)).join("-");
const deviceId = (): string => `hw-${chars("0123456789abcdef", 6)}`;
const DAY = 86_400_000;

interface Demo {
  server: FakeServer;
  launcher: string;
  keys: string[];
  /** Adds one authentication that has just happened. */
  arrive(row: Partial<LogRow>): LogRow;
}

function seed(server: FakeServer): Demo {
  // From the start each time: the stills, the demo and the commands show the same account.
  random = seeded(20_261_203);
  const now = Date.now();
  const iso = (msAgo: number): string => new Date(now - msAgo).toISOString();
  server.account = { ...server.account, email: "dev@example.com", creditBalance: 48_250, creditsUsedToday: 1_312, avgDailyBurn7d: 1_240.5, runwayDays: 38 };

  const launcher = server.addApp("Nebula Launcher", { appId: uuid(), createdAt: iso(212 * DAY), maxCreditsPerDay: 5_000, signingKeyId: uuid() });
  const editor = server.addApp("Pixel Forge Studio", { appId: uuid(), createdAt: iso(96 * DAY), signingKeyId: uuid(), offlineSelfServe: { enabled: true } });
  const sync = server.addApp("Tidewater Sync", {
    appId: uuid(),
    createdAt: iso(31 * DAY),
    signingKeyId: uuid(),
    paused: true,
    pausedAt: iso(2 * DAY),
    pauseReason: "Moving to the new build"
  });
  server.addWebhook(launcher.appId, { url: "https://hooks.example.com/authforge", lastDeliveryAt: iso(40 * 60_000), lastDeliveryStatus: 200 });

  // Customers of the launcher.
  const customers: [string, string, string, number | null, number, number][] = [
    // label, email, status, expires in days (null: never), device slots, devices bound
    ["Studio plan", "mira@northwind.example", "active", 212, 5, 3],
    ["Studio plan", "tomas@northwind.example", "active", 212, 5, 5],
    ["Indie", "ines.duarte@example.com", "active", 44, 1, 1],
    ["Indie", "kofi@example.org", "active", 9, 1, 1],
    ["Lifetime", "saoirse@example.net", "active", null, 2, 2],
    ["Indie", "yuki.tanaka@example.com", "revoked", 120, 1, 0],
    ["Trial", "", "active", 3, 1, 1],
    ["Trial", "", "active", -4, 1, 1],
    ["Studio plan", "ops@fabrikam.example", "active", 331, 10, 7],
    ["Indie", "lena@example.org", "active", 77, 1, 0],
    ["Lifetime", "amir@example.com", "active", null, 2, 1],
    ["Trial", "", "active", -19, 1, 1],
    ["Indie", "noor@example.net", "active", 158, 1, 1],
    ["Studio plan", "build@contoso.example", "revoked", 19, 5, 2]
  ];
  const keys: string[] = [];
  const devices = new Map<string, string[]>();
  customers.forEach(([label, email, status, days, slots, bound], index) => {
    const key = licenseKey();
    const hwids = Array.from({ length: bound }, deviceId);
    keys.push(key);
    devices.set(key, hwids);
    server.addLicense(launcher.appId, {
      licenseKey: key,
      status,
      label,
      ...(email ? { email } : {}),
      expiresAt: days === null ? null : iso(-days * DAY),
      maxHwidSlots: slots,
      hwidList: hwids,
      hwid: hwids[0] ?? null,
      createdAt: iso((200 - index * 13) * DAY),
      variables: label === "Trial" ? {} : { plan: label.toLowerCase().replace(" plan", "") }
    });
  });
  for (let i = 0; i < 6; i++) {
    server.addLicense(editor.appId, { licenseKey: licenseKey(), label: "Seat", createdAt: iso((90 - i * 9) * DAY) });
  }

  // A day of authentications: mostly fine, a few refused.
  const sdks = ["node/3.0.0", "python/2.4.1", "csharp/2.2.0", "rust/1.3.0"];
  const refused: [string, string | null][] = [
    ["hwid_mismatch", null],
    ["expired", null],
    ["revoked", null],
    ["invalid_key", null]
  ];
  const working = keys.filter((_key, index) => customers[index]?.[2] === "active" && (customers[index]?.[3] ?? 1) > 0);
  const authentication = (at: number): Partial<LogRow> => {
    const failed = random() < 0.02;
    const key = failed ? pick(keys) : pick(working);
    const [result, detail] = failed ? pick(refused) : ["success", null];
    return {
      timestamp: new Date(at).toISOString(),
      licenseKey: result === "invalid_key" ? licenseKey() : key,
      hwid: failed ? deviceId() : (pick(devices.get(key) ?? []) ?? deviceId()),
      ip: `${pick(["203.0.113", "198.51.100", "192.0.2"])}.${1 + Math.floor(random() * 250)}`,
      result,
      source: random() < 0.3 ? "heartbeat" : "validate",
      detail,
      sdk: pick(sdks),
      count: 1
    };
  };
  let at = now - DAY + 60_000;
  for (let i = 0; i < 1_284; i++) {
    at += Math.floor(((DAY - 180_000) / 1_284) * (0.4 + random() * 1.2));
    server.addLog(launcher.appId, authentication(Math.min(at, now - 90_000 + i)));
  }
  for (let i = 0; i < 173; i++) {
    server.addLog(editor.appId, { ...authentication(now - DAY + i * 480_000), licenseKey: licenseKey() });
  }
  void sync;

  // Just before now, so nothing is dated in the future while the recording runs.
  let last = now - 60_000;
  return {
    server,
    launcher: launcher.appId,
    keys,
    arrive(row) {
      last += 900 + Math.floor(random() * 1_400);
      return server.addLog(launcher.appId, { ...authentication(last), ...row });
    }
  };
}

interface Frame {
  ansi: string;
  /** How long the demo stays on this frame. */
  ms: number;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The interactive mode: the stills, and the frames of the demo. */
async function interactive(): Promise<{ shots: Record<string, string>; demo: Frame[] }> {
  const demo = seed(await startFakeServer());
  const t = await Tui.create({ columns: COLUMNS, rows: ROWS, scopes: ["*"], env: COLOUR }, demo.server);
  const shots: Record<string, string> = {};
  const frames: Frame[] = [];
  const settled = (frame: string): boolean => !/refreshing|loading|Loading/.test(frame);
  // The recording runs at the demo's own pace, so what changes by itself (a
  // message that goes away after four seconds, the spinner) is in it as it
  // would be on a real screen.
  const stay = async (ms: number): Promise<void> => {
    const until = Date.now() + ms;
    let shown = t.rawFrame();
    let since = Date.now();
    for (;;) {
      await pause(Math.max(0, Math.min(100, until - Date.now())));
      const now = Date.now();
      const current = t.rawFrame();
      if (current !== shown || now >= until) {
        frames.push({ ansi: shown, ms: now - since });
        shown = current;
        since = now;
      }
      if (now >= until) {
        return;
      }
    }
  };
  const hold = async (ms: number, ready: string | RegExp | ((frame: string) => boolean) = settled, shot?: string): Promise<void> => {
    await t.waitFor(ready, 8_000);
    await t.waitFor(settled, 8_000);
    await pause(40);
    if (shot) {
      shots[shot] = t.rawFrame();
    }
    await stay(ms);
  };
  const typeOut = async (text: string, ms = 90): Promise<void> => {
    for (const char of text) {
      await t.press(char);
      await pause(25);
      await stay(ms);
    }
  };

  t.start();
  try {
    // Apps, and the pane that follows the selection.
    await hold(2_000, (frame) => frame.includes("Daily cap") && /Authentications\s+1,284/.test(frame), "apps");
    await t.press(KEY.down);
    await hold(1_100, (frame) => /│ Pixel Forge Studio/.test(frame) && /Authentications\s+173/.test(frame));
    await t.press(KEY.down);
    await hold(1_300, (frame) => /│ Tidewater Sync/.test(frame) && frame.includes("Moving to the new build"));
    await t.press(KEY.up, KEY.up);
    await hold(700, (frame) => /❯ Nebula Launcher/.test(frame) && /Authentications\s+1,284/.test(frame));

    // Its licenses; find one customer's.
    await t.press(KEY.enter);
    await hold(1_700, "Nebula Launcher › Licenses", "licenses");
    await t.press("/");
    await hold(300, (frame) => frame.includes("/ "));
    await typeOut("northwind");
    await hold(1_400, (frame) => frame.includes("northwind") && !frame.includes("fabrikam"));
    await t.press(KEY.enter, KEY.down);
    await hold(600, /❯ .*tomas@/);
    await t.press("h");
    await hold(1_500, (frame) => /Reset|Forget/i.test(frame) && frame.includes("y yes"));
    await t.press("y");
    await hold(1_600, (frame) => /❯ .*0 \/ 5/.test(frame));
    await t.press(KEY.esc);
    await hold(400, (frame) => frame.includes("fabrikam"));

    // Issue three.
    await t.press("n");
    await hold(900, "Licenses › New");
    await t.press(KEY.backspace);
    await typeOut("3", 250);
    await t.press(KEY.down);
    await hold(250, /❯ Expires/);
    for (let i = 0; i < 5; i++) {
      await t.press(KEY.backspace);
    }
    await typeOut("30d");
    await t.press(KEY.down, KEY.down);
    await hold(250, /❯ Label/);
    await typeOut("Indie", 70);
    await hold(600, (frame) => /Label\s+Indie/.test(frame));
    await t.press(KEY.enter);
    await hold(1_900, "Created 3 licenses");
    await t.press(KEY.enter);
    await hold(900, (frame) => frame.includes("Nebula Launcher › Licenses") && !frame.includes("› New"));

    // Back out, and watch authentications arrive.
    await t.press(KEY.esc);
    await hold(500, (frame) => frame.includes("AuthForge › Apps") && frame.includes("Daily cap"));
    await t.press("t");
    await hold(900, (frame) => frame.includes("Live log") && /\d+ rows/.test(frame));
    const arrivals: Partial<LogRow>[] = [
      {},
      {},
      { result: "hwid_mismatch", detail: null, licenseKey: demo.keys[1] as string },
      {},
      {},
      { result: "success" },
      { result: "expired", detail: null, licenseKey: demo.keys[7] as string },
      {},
      {},
      {}
    ];
    for (const [index, arrival] of arrivals.entries()) {
      demo.arrive(arrival);
      t.tick();
      // The first page holds 200 rows; each arrival is one more.
      await hold(index === arrivals.length - 1 ? 1_600 : 450 + Math.floor(random() * 500), `${201 + index} rows`, "live-log");
    }
    await t.press("f");
    await hold(1_600, (frame) => !/✓ success/.test(frame));
    await t.press("f");
    await hold(400, (frame) => /✓ success/.test(frame));

    // What every key does.
    await t.press("?");
    await hold(2_200, (frame) => frame.includes("Keys") && frame.includes("╭"));
    await t.press(KEY.esc);
    await hold(500, (frame) => !frame.includes("╭"));
  } finally {
    await t.dispose();
  }
  return { shots, demo: frames };
}

/** A few plain commands, as a terminal shows them. */
async function commands(): Promise<{ command: string; ansi: string }[]> {
  const demo = seed(await startFakeServer());
  const key = demo.server.addKey({ scopes: ["*"] });
  const out: { command: string; ansi: string }[] = [];
  try {
    for (const argv of [
      ["status"],
      ["licenses", "create", "--app", "Nebula Launcher", "--quantity", "3", "--days", "30", "--label", "Indie"],
      ["logs", "search", "--app", "nebula", "--from", "6h", "--result", "hwid_mismatch"]
    ]) {
      // One stream for both, so progress and results stay in the order they were written.
      const screen = new Capture(true, COLUMNS);
      const stdin = fakeStdin({ tty: true });
      await run({
        argv,
        env: { AUTHFORGE_API_URL: demo.server.url, AUTHFORGE_API_KEY: key, AUTHFORGE_CONFIG_DIR: "media-demo-unused", LANG: "en_US.UTF-8", ...COLOUR },
        stdout: screen,
        stderr: screen,
        stdin,
        platform: "linux",
        sleep: async () => undefined,
        hostname: () => "demo",
        openBrowser: async () => false,
        loadKeychain: async () => null
      });
      stdin.destroy();
      out.push({ command: `authforge ${argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" ")}`, ansi: screen.raw });
    }
  } finally {
    await demo.server.close();
  }
  return out;
}

const target = process.argv[2];
if (!target) {
  throw new Error("usage: media-demo <output.json>");
}
const recorded = await interactive();
await writeFile(target, JSON.stringify({ columns: COLUMNS, rows: ROWS, ...recorded, commands: await commands() }));
process.exit(0);
