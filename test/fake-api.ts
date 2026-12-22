// The fake API as a program of its own, with a made-up account in it, for
// trying the CLI or the MCP server by hand: in Claude Code, in Claude Desktop,
// or from a shell. `npm run fake-api` (scripts/fake-api.mjs) bundles and runs
// this. Nothing here talks to the real service, and the two keys below open
// nothing but this program.

import { PORTS_FETCH_REFUSES } from "./listen.js";
import { FakeServer } from "./fake-server.js";

/** May only look. */
export const FAKE_READ_KEY = `af_live_${"read".repeat(10)}`;
/** May do everything the CLI can ask for, the account export included. */
export const FAKE_FULL_KEY = `af_live_${"full".repeat(10)}`;

const READ = ["read:apps", "read:licenses", "read:logs", "read:account", "read:webhooks"];
// `export:account` by name, as a real key must hold it: `authforge export` can be tried against this program.
const ALL = [...READ, "write:apps", "admin:apps", "write:licenses", "write:webhooks", "export:account"];
const DAY = 86_400_000;
const MINUTE = 60_000;

function seed(server: FakeServer): void {
  const now = Date.now();
  const iso = (msAgo: number): string => new Date(now - msAgo).toISOString();
  for (const [key, scopes, name] of [
    [FAKE_READ_KEY, READ, "Fake read-only key"],
    [FAKE_FULL_KEY, ALL, "Fake full key"]
  ] as const) {
    server.keys.set(key, { key, name, client: "dashboard", scopes: [...scopes], createdAt: iso(3 * DAY), expiresAt: null, revoked: false });
  }
  server.account = { ...server.account, email: "dev@example.com", creditBalance: 48_250, creditsUsedToday: 1_312, avgDailyBurn7d: 1_240.5, runwayDays: 38 };

  const launcher = server.addApp("Nebula Launcher", {
    appId: "7c1d0a52-3b9e-4f60-9a1c-2d5e8f7a6b40",
    createdAt: iso(212 * DAY),
    maxCreditsPerDay: 5_000,
    variables: { min_version: "2.4.0", maintenance: false }
  });
  const editor = server.addApp("Pixel Forge Studio", {
    appId: "b83f6e19-5c2a-4d77-8e04-91a3c6d2f5e8",
    createdAt: iso(96 * DAY),
    offlineSelfServe: { enabled: true }
  });
  server.addApp("Tidewater Sync", {
    appId: "e0a94c37-1f58-4b26-a7d3-64c8b2e9f105",
    createdAt: iso(31 * DAY),
    paused: true,
    pausedAt: iso(2 * DAY),
    pauseReason: "Moving to the new build"
  });
  server.addWebhook(launcher.appId, { url: "https://hooks.example.com/authforge", lastDeliveryAt: iso(40 * MINUTE), lastDeliveryStatus: 200 });

  const customers: [key: string, email: string, label: string, days: number | null, devices: string[], status: string][] = [
    ["A3K9-BFWX-7NP2-QHDT", "sam@example.com", "Sam, yearly", 140, ["hw-9c2f11"], "active"],
    ["M7QD-2XVN-KR4H-8TZP", "ines@example.org", "Ines, monthly", 12, ["hw-51ab07", "hw-e3d490"], "active"],
    ["W2HN-6CJY-PB9F-4LGS", "noor@example.net", "Noor, lifetime", null, [], "active"],
    ["T8RV-5KMA-D3XQ-7UJE", "lee@example.com", "Lee, refunded", 200, ["hw-0b77c2"], "revoked"],
    ["F4ZB-9WPL-H6NC-2YKV", "ada@example.org", "Ada, lapsed", -9, ["hw-a41f6e"], "active"]
  ];
  for (const [licenseKey, email, label, days, hwidList, status] of customers) {
    server.addLicense(launcher.appId, {
      licenseKey,
      email,
      label,
      status,
      hwidList,
      maxHwidSlots: 2,
      expiresAt: days === null ? null : iso(-days * DAY),
      createdAt: iso(60 * DAY),
      variables: { tier: label.includes("lifetime") ? "pro" : "standard" }
    });
  }
  server.addLicense(editor.appId, { licenseKey: "P6GT-3DHW-VX8M-5RQA", label: "Studio seat", createdAt: iso(20 * DAY) });

  const rows: [minutesAgo: number, licenseKey: string, hwid: string, result: string][] = [
    [190, "A3K9-BFWX-7NP2-QHDT", "hw-9c2f11", "success"],
    [121, "M7QD-2XVN-KR4H-8TZP", "hw-51ab07", "success"],
    [95, "F4ZB-9WPL-H6NC-2YKV", "hw-a41f6e", "expired"],
    [64, "T8RV-5KMA-D3XQ-7UJE", "hw-0b77c2", "revoked"],
    [41, "M7QD-2XVN-KR4H-8TZP", "hw-77ffee", "hwid_mismatch"],
    [40, "M7QD-2XVN-KR4H-8TZP", "hw-77ffee", "hwid_mismatch"],
    [12, "A3K9-BFWX-7NP2-QHDT", "hw-9c2f11", "success"],
    [3, "ZZZZ-ZZZZ-ZZZZ-ZZZZ", "hw-unknown", "invalid_key"]
  ];
  for (const [minutesAgo, licenseKey, hwid, result] of rows) {
    server.addLog(launcher.appId, { timestamp: iso(minutesAgo * MINUTE), licenseKey, hwid, result });
  }
}

const port = Number(process.argv[2] ?? process.env.PORT ?? 8484);
if (!Number.isInteger(port) || port < 1024 || port > 65_535 || PORTS_FETCH_REFUSES.has(port)) {
  process.stderr.write(`"${process.argv[2] ?? process.env.PORT}" is not a port this can listen on. Give one from 1024 to 65535.\n`);
  process.exit(2);
}

const server = new FakeServer();
seed(server);
try {
  await server.start(port);
} catch (error) {
  process.stderr.write(`Could not listen on port ${port}: ${(error as Error).message}\nGive another port: npm run fake-api -- 8585\n`);
  process.exit(1);
}

process.stdout.write(
  [
    `A fake AuthForge API with a made-up account is listening on ${server.url}. Ctrl+C stops it; it forgets everything then.`,
    "",
    "Point the CLI or the MCP server at it with these environment variables:",
    `  AUTHFORGE_API_URL=${server.url}`,
    `  AUTHFORGE_API_KEY=${FAKE_READ_KEY}   (may only look)`,
    `  AUTHFORGE_API_KEY=${FAKE_FULL_KEY}   (may also change things, and export the account)`,
    "",
    "Each request is printed below.",
    ""
  ].join("\n")
);

// One line a request, so it shows what a client really asked for.
let printed = 0;
setInterval(() => {
  for (const request of server.requests.slice(printed)) {
    if (request.status === 0) {
      // Still being answered.
      break;
    }
    printed += 1;
    process.stdout.write(`${new Date().toISOString().slice(11, 19)}  ${request.status}  ${request.method} ${request.path}\n`);
  }
}, 250);

process.on("SIGINT", () => {
  void server.close().then(() => process.exit(0));
});
