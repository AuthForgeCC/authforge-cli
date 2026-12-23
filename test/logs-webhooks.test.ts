import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Delivery } from "../src/api/types.js";
import type { FakeApp } from "./fake-server.js";
import { Sandbox } from "./helpers.js";

let box: Sandbox;
let key: string;
let app: FakeApp;

beforeEach(async () => {
  box = await Sandbox.create();
  key = box.server.addKey({ scopes: ["*"] });
  app = box.server.addApp("Launcher");
});

afterEach(async () => {
  await box.dispose();
});

const cli = (args: string[], options = {}) => box.withKey(key, args, options);

/** A sleep that lets `rounds` polls happen, runs `during` before each, then interrupts. */
function follow(rounds: number, during: (round: number) => void = () => undefined) {
  const controller = new AbortController();
  let round = 0;
  return {
    signal: controller.signal,
    sleep: async (_ms: number, signal?: AbortSignal) => {
      round += 1;
      if (round > rounds) {
        controller.abort();
        signal?.throwIfAborted();
        throw new DOMException("Aborted", "AbortError");
      }
      during(round);
    }
  };
}

describe("logs tail", () => {
  it("--no-follow prints the newest rows, oldest first, and stops", async () => {
    for (let i = 0; i < 30; i++) {
      box.server.addLog(app.appId, { hwid: `hw-${i}` });
    }
    const result = await cli(["logs", "tail", "--no-follow", "--limit", "5", "-a", app.appId]);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(5);
    expect(lines.map((line) => line.split("\t")[4])).toEqual(["hw-25", "hw-26", "hw-27", "hw-28", "hw-29"]);
  });

  it("follows: new rows appear as they arrive, each once, until Ctrl+C", async () => {
    box.server.addLog(app.appId, { hwid: "before" });
    const run = follow(3, (round) => {
      box.server.addLog(app.appId, { hwid: `live-${round}`, result: round === 2 ? "expired" : "success" });
    });
    const result = await cli(["logs", "tail", "-a", app.appId, "--json"], run);
    expect(result.code).toBe(0);
    const rows = result.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(rows.map((row) => row.hwid)).toEqual(["before", "live-1", "live-2", "live-3"]);
    // The second and later requests continue from the cursor of the one before.
    const calls = box.server.calls("GET", /logs\/tail$/);
    expect(calls[0]?.query.since).toBeUndefined();
    expect(calls[1]?.query.since).toBe(rows[0].timestamp);
    expect(calls[2]?.query.since).toBe(rows[1].timestamp);
  });

  it("filters while following", async () => {
    const run = follow(2, (round) => {
      box.server.addLog(app.appId, { hwid: `ok-${round}` });
      box.server.addLog(app.appId, { hwid: `bad-${round}`, result: "hwid_mismatch" });
    });
    const result = await cli(["logs", "tail", "--failures", "-a", app.appId], run);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines.map((line) => line.split("\t")[4])).toEqual(["bad-1", "bad-2"]);
  });

  it("drains a backlog larger than one page", async () => {
    for (let i = 0; i < 1_100; i++) {
      box.server.addLog(app.appId);
    }
    const first = app.logs[0]?.timestamp as string;
    const since = new Date(Date.parse(first) - 1_000).toISOString();
    const result = await cli(["logs", "tail", "--no-follow", "--since", since, "-a", app.appId]);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1_100);
    expect(box.server.calls("GET", /logs\/tail$/)).toHaveLength(3);
  });

  it("keeps following through a dropped connection and a rate limit", async () => {
    // Every wait counts as a round: the two retries inside the client, the
    // back-off of the tail, and the pause between polls.
    const run = follow(7, (round) => {
      if (round === 1) {
        box.server.fail({ path: /logs\/tail$/, status: 0, destroy: true, times: 3 });
      }
      if (round === 5) {
        box.server.fail({
          path: /logs\/tail$/,
          status: 429,
          body: { error: "rate_limited", message: "Rate limit exceeded" },
          headers: { "retry-after": "60" }
        });
      }
      if (round === 7) {
        box.server.addLog(app.appId, { hwid: "after-the-storm" });
      }
    });
    const result = await cli(["logs", "tail", "-a", app.appId], run);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("after-the-storm");
    expect(result.stderr).toContain("Still trying");
    expect(result.stderr).toContain("Connected again");
  });

  it("ends with an explanation when the key stops working mid-tail", async () => {
    const run = follow(5, (round) => {
      if (round === 2) {
        (box.server.keys.get(key) as { revoked: boolean }).revoked = true;
      }
    });
    const result = await cli(["logs", "tail", "-a", app.appId], run);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("The API key is not valid");
  });

  it("renders rows that fit the terminal, marking failures", async () => {
    box.server.addLog(app.appId, { timestamp: "2026-12-03T09:00:04.512Z" });
    box.server.addLog(app.appId, { timestamp: "2026-12-03T09:00:05.100Z", result: "hwid_mismatch", detail: "bound to another device" });
    const wide = await cli(["logs", "tail", "--no-follow", "-a", app.appId], { tty: true, columns: 120 });
    const narrow = await cli(["logs", "tail", "--no-follow", "-a", app.appId], { tty: true, columns: 60 });
    expect(wide.stdout).toContain("203.0.113.9");
    expect(wide.stdout).toContain("hwid_mismatch");
    expect(narrow.stdout).not.toContain("203.0.113.9");
    for (const line of narrow.stdout.trimEnd().split("\n")) {
      expect(line.length).toBeLessThanOrEqual(60);
    }
  });

  it("checks --since, --limit and --interval before any request", async () => {
    expect((await cli(["logs", "tail", "--since", "yesterday-ish", "-a", app.appId])).code).toBe(2);
    expect((await cli(["logs", "tail", "--limit", "501", "-a", app.appId])).code).toBe(2);
    expect((await cli(["logs", "tail", "--interval", "1", "-a", app.appId])).code).toBe(2);
    expect(box.server.calls("GET", /logs\/tail$/)).toHaveLength(0);
  });
});

describe("logs search", () => {
  it("sends the filters and prints newest first", async () => {
    box.server.addLog(app.appId, { ip: "198.51.100.7" });
    box.server.addLog(app.appId, { ip: "198.51.100.7", result: "expired" });
    box.server.addLog(app.appId);
    const result = await cli(
      ["logs", "search", "--ip", "198.51.100.7", "--result", "expired", "--from", "2026-12-01", "-a", app.appId, "--json"]
    );
    expect(result.json().logs).toHaveLength(1);
    expect(box.server.calls("GET", /\/logs$/)[0]?.query).toMatchObject({
      ip: "198.51.100.7",
      result: "expired",
      startDate: "2026-12-01T00:00:00.000Z"
    });
  });
});

describe("webhooks", () => {
  it("create shows the signing secret once, and the list never shows it", async () => {
    const created = await cli(["webhooks", "create", "https://example.com/hook", "--all-events", "-a", app.appId], { tty: true });
    expect(created.code).toBe(0);
    expect(created.stdout).toMatch(/Signing secret\s+[0-9a-f]{64}/);
    expect(created.stderr).toContain("shown this once");
    const listed = await cli(["webhooks", "list", "-a", app.appId, "--json"]);
    expect(JSON.stringify(listed.json())).not.toMatch(/[0-9a-f]{64}/);
  });

  it("--all-events sends every event the API knows, the kill switch and ended updates included", async () => {
    const out = (await cli(["webhooks", "create", "https://example.com/hook", "--all-events", "-a", app.appId, "--json"])).json();
    expect(out.events).toHaveLength(12);
    expect(out.events).toEqual(expect.arrayContaining(["license.updates_ended", "app.kill_switch_on", "app.kill_switch_off"]));
    const one = await cli(["webhooks", "create", "https://example.com/hook2", "--event", "app.kill_switch_on", "-a", app.appId]);
    expect(one.code).toBe(0);
  });

  it("create --json leaves out the internal account ID", async () => {
    const out = (await cli(["webhooks", "create", "https://example.com/hook", "--event", "license.created", "-a", app.appId, "--json"])).json();
    expect(out.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(out).not.toHaveProperty("userId");
  });

  it("create checks the URL and the events first", async () => {
    expect((await cli(["webhooks", "create", "http://example.com/hook", "--all-events", "-a", app.appId])).code).toBe(2);
    expect((await cli(["webhooks", "create", "https://example.com/hook", "-a", app.appId])).code).toBe(2);
    const typo = await cli(["webhooks", "create", "https://example.com/hook", "--event", "license.creatd", "-a", app.appId]);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("license.created");
    expect(box.server.calls("POST", /webhooks$/)).toHaveLength(0);
  });

  it("finds a webhook by the start of its ID for update, test and delete", async () => {
    const webhook = box.server.addWebhook(app.appId);
    const short = webhook.webhookId.slice(0, 6);
    expect((await cli(["webhooks", "update", short, "--disable", "-a", app.appId])).code).toBe(0);
    expect(app.webhooks[0]?.enabled).toBe(false);
    const tested = await cli(["webhooks", "test", short, "-a", app.appId]);
    expect(tested.stdout).toContain("answered 200");
    expect((await cli(["webhooks", "delete", short, "-a", app.appId, "--yes"])).code).toBe(0);
    expect(app.webhooks).toHaveLength(0);
    expect((await cli(["webhooks", "test", short, "-a", app.appId])).code).toBe(4);
  });

  it("a failed test exits non-zero and says what the endpoint answered", async () => {
    const webhook = box.server.addWebhook(app.appId, { url: "https://broken.example.com/hook" });
    const result = await cli(["webhooks", "test", webhook.webhookId, "-a", app.appId]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("answered 500");
  });

  it("rotate-secret prints the new secret and how long the old one works", async () => {
    const webhook = box.server.addWebhook(app.appId);
    const result = await cli(["webhooks", "rotate-secret", webhook.webhookId, "-a", app.appId, "-y"], { tty: true });
    expect(result.stdout).toMatch(/Signing secret\s+[0-9a-f]{64}/);
    expect(result.stdout).toContain("Old secret works until");
  });

  it("deliveries and replay", async () => {
    const webhook = box.server.addWebhook(app.appId);
    const delivery = (id: string, status: Delivery["status"], at: string): Delivery => ({
      id,
      eventId: `evt-${id}`,
      event: "license.created",
      eventTimestamp: at,
      status,
      attempts: status === "delivered" ? 1 : 5,
      createdAt: at,
      lastAttemptAt: at,
      statusCode: status === "delivered" ? 200 : 500,
      durationMs: 120,
      error: null,
      responseBody: null,
      nextAttemptAt: null,
      replayedAt: null,
      payload: null
    });
    app.deliveries[webhook.webhookId] = [
      delivery("d1", "delivered", "2026-12-03T08:00:00.000Z"),
      delivery("d2", "failed", "2026-12-03T08:05:00.000Z")
    ];
    const now = () => new Date("2026-12-03T09:00:00.000Z");
    const listed = await cli(["webhooks", "deliveries", webhook.webhookId, "--status", "failed", "-a", app.appId, "--json"]);
    expect(listed.json().deliveries.map((d: Delivery) => d.id)).toEqual(["d2"]);

    const one = await cli(["webhooks", "replay", webhook.webhookId, "d2", "-a", app.appId]);
    expect(one.stdout).toContain("Queued");

    const range = await cli(["webhooks", "replay", webhook.webhookId, "--from", "2h", "-a", app.appId, "--yes", "--json"], { now });
    expect(range.json()).toMatchObject({ queued: 1 });
    expect(box.server.calls("POST", /deliveries\/replay$/)[0]?.body).toEqual({
      from: "2026-12-03T07:00:00.000Z",
      to: "2026-12-03T09:00:00.000Z"
    });
    expect((await cli(["webhooks", "replay", webhook.webhookId, "-a", app.appId])).code).toBe(2);
  });
});

describe("security lists", () => {
  it("block, list, unblock, allow", async () => {
    expect((await cli(["security", "block", "ip", "203.0.113.50", "-a", app.appId])).code).toBe(0);
    expect((await cli(["security", "block", "hwid", "hw-stolen", "-a", app.appId])).code).toBe(0);
    expect(app.security).toMatchObject({ ipBlacklist: ["203.0.113.50"], hwidBlacklist: ["hw-stolen"] });

    const listed = await cli(["security", "list", "-a", app.appId]);
    expect(listed.stdout).toContain("blocked\tip\t203.0.113.50");

    expect((await cli(["security", "unblock", "ip", "203.0.113.50", "-a", app.appId])).code).toBe(0);
    expect(app.security.ipBlacklist).toEqual([]);
    expect(box.server.calls("DELETE", /security\/blacklist$/)[0]?.body).toEqual({ type: "ip", value: "203.0.113.50" });

    const allowed = await cli(["security", "allow", "hwid", "hw-office", "-a", app.appId]);
    expect(allowed.stderr).toContain("only its entries are let through");
  });

  it("catches a value that is not an IP address, or a type that is not one", async () => {
    expect((await cli(["security", "block", "ip", "hw-stolen", "-a", app.appId])).code).toBe(2);
    expect((await cli(["security", "block", "device", "x", "-a", app.appId])).code).toBe(2);
    expect(box.server.calls("POST", /security/)).toHaveLength(0);
  });
});

describe("api and completion", () => {
  it("api sends a request with the stored key and prints the answer", async () => {
    const result = await cli(["api", "GET", "/v1/apps"]);
    expect(result.json().apps).toHaveLength(1);
    const posted = await cli(["api", "post", "/v1/apps", "--data", '{"name":"Editor"}']);
    expect(posted.json().name).toBe("Editor");
    const piped = await cli(["api", "PUT", `/v1/apps/${app.appId}/variables`, "--data", "@-"], { stdin: '{"motd":"hi"}' });
    expect(piped.json()).toEqual({ variables: { motd: "hi" } });
  });

  it("api passes --query and reports API errors like any command", async () => {
    await cli(["api", "GET", "/v1/licenses", "--query", `appId=${app.appId}`, "--query", "limit=5"]);
    expect(box.server.calls("GET", "/v1/licenses")[0]?.query).toEqual({ appId: app.appId, limit: "5" });
    const missing = await cli(["api", "GET", "/v1/licenses/NOPE"]);
    expect(missing.code).toBe(4);
    expect((await cli(["api", "GET", "/device/pairing"])).code).toBe(2);
    expect((await cli(["api", "POST", "/v1/apps", "--data", "{not json"])).code).toBe(2);
  });

  it("completion prints a script for each shell, built from the command table", async () => {
    for (const shell of ["bash", "zsh", "fish", "powershell"]) {
      const result = await box.cli(["completion", shell]);
      expect(result.code, shell).toBe(0);
      expect(result.stdout).toContain("reset-hwid");
      expect(result.stdout).toContain("rotate-secret");
    }
    expect((await box.cli(["completion", "tcsh"])).code).toBe(2);
  });
});
