import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "../src/api/client.js";
import {
  cleanDeviceName,
  CLI_SCOPES,
  DEFAULT_SCOPES,
  parseScopes,
  startPairing,
  waitForApproval
} from "../src/auth/pairing.js";
import { FakeServer, startFakeServer } from "./fake-server.js";

let server: FakeServer;

function http(): ApiClient {
  return new ApiClient({ baseUrl: server.url, userAgent: "t", sleep: async () => undefined });
}

beforeEach(async () => {
  server = await startFakeServer();
});

afterEach(async () => {
  await server.close();
});

describe("device pairing", () => {
  it("asks as the cli client, without a key, and returns the code to show", async () => {
    const start = await startPairing(http(), { scopes: ["read:apps"], deviceName: "  my\u0007 laptop ", clientVersion: "2.0.0" });
    expect(start.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(start.interval).toBe(5);
    const [request] = server.calls("POST", "/device/pairing");
    expect(request?.body).toEqual({ client: "cli", clientVersion: "2.0.0", scopes: ["read:apps"], deviceName: "my laptop" });
    expect(request?.headers.authorization).toBeUndefined();
  });

  it("polls until approved and returns the key, scopes and expiry", async () => {
    server.pairing.afterPolls = 3;
    server.pairing.grant = ["read:apps"];
    const start = await startPairing(http(), { scopes: ["read:apps", "write:apps"], clientVersion: "2.0.0" });
    const slept: number[] = [];
    const result = await waitForApproval(http(), start, { sleep: async (ms) => void slept.push(ms) });
    expect(result.status).toBe("approved");
    if (result.status === "approved") {
      expect(server.keys.has(result.apiKey)).toBe(true);
      expect(result.scopes).toEqual(["read:apps"]);
      expect(result.expiresAt).not.toBeNull();
    }
    expect(slept).toEqual([5_000, 5_000, 5_000, 5_000]);
  });

  it("reports a refusal", async () => {
    server.pairing.outcome = "deny";
    const start = await startPairing(http(), { scopes: ["read:apps"], clientVersion: "2.0.0" });
    await expect(waitForApproval(http(), start, { sleep: async () => undefined })).resolves.toEqual({ status: "denied" });
  });

  it("stops by itself when the code runs out", async () => {
    server.pairing.outcome = "ignore";
    const start = await startPairing(http(), { scopes: ["read:apps"], clientVersion: "2.0.0" });
    let clock = 0;
    const result = await waitForApproval(http(), start, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      }
    });
    expect(result).toEqual({ status: "expired" });
    // 600 s at one poll every 5 s, never one past the deadline.
    expect(server.calls("POST", "/device/pairing/poll").length).toBe(119);
  });

  it("keeps waiting through a dropped connection and a slow_down", async () => {
    const start = await startPairing(http(), { scopes: ["read:apps"], clientVersion: "2.0.0" });
    server.fail({ path: "/device/pairing/poll", status: 0, destroy: true });
    server.fail({
      path: "/device/pairing/poll",
      status: 429,
      body: { error: "slow_down", message: "Polling too fast" },
      headers: { "retry-after": "30" }
    });
    const slept: number[] = [];
    const result = await waitForApproval(http(), start, { sleep: async (ms) => void slept.push(ms) });
    expect(result.status).toBe("approved");
    expect(slept).toContain(30_000);
  });

  it("stops when interrupted", async () => {
    server.pairing.outcome = "ignore";
    const start = await startPairing(http(), { scopes: ["read:apps"], clientVersion: "2.0.0" });
    const controller = new AbortController();
    const wait = waitForApproval(http(), start, {
      signal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort();
        signal?.throwIfAborted();
      }
    });
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("cleanDeviceName", () => {
  it("drops control characters and cuts at 40 characters", () => {
    expect(cleanDeviceName("a".repeat(60))).toHaveLength(40);
    expect(cleanDeviceName("\u001b[31mbox")).toBe("[31mbox");
    expect(cleanDeviceName("   ")).toBeUndefined();
  });
});

describe("parseScopes", () => {
  it("reads a list in the canonical order", () => {
    expect(parseScopes("write:apps, read:apps")).toEqual({ scopes: ["read:apps", "write:apps"] });
  });

  it("knows all, default and read", () => {
    expect(parseScopes("all")).toEqual({ scopes: [...CLI_SCOPES] });
    expect(parseScopes("default")).toEqual({ scopes: [...DEFAULT_SCOPES] });
    expect(parseScopes("read")).toEqual({
      scopes: CLI_SCOPES.filter((scope) => scope.startsWith("read:"))
    });
  });

  it("adjusts the scopes held now with + and -", () => {
    expect(parseScopes("+read:webhooks,-write:apps", ["read:apps", "write:apps"])).toEqual({
      scopes: ["read:apps", "read:webhooks"]
    });
    expect(parseScopes("+admin:apps")).toEqual({
      scopes: CLI_SCOPES.filter((scope) => DEFAULT_SCOPES.includes(scope) || scope === "admin:apps")
    });
  });

  it("explains what is wrong", () => {
    expect(parseScopes("read:everything")).toMatchObject({ error: expect.stringContaining("is not a scope") });
    expect(parseScopes("read:apps,+write:apps")).toMatchObject({ error: expect.stringContaining("not both") });
    expect(parseScopes("-read:apps", ["read:apps"])).toMatchObject({ error: "That leaves no scope at all." });
    expect(parseScopes(" ")).toMatchObject({ error: "No scopes given." });
  });
});
