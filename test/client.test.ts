import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient, ApiError, type RetryInfo } from "../src/api/client.js";
import { Api } from "../src/api/endpoints.js";
import { FakeServer, startFakeServer } from "./fake-server.js";

let server: FakeServer;
let waits: RetryInfo[];

function client(apiKey: string | null, options: { maxRetryAfterMs?: number; timeoutMs?: number } = {}): ApiClient {
  return new ApiClient({
    baseUrl: server.url,
    apiKey,
    userAgent: "authforge-cli/test",
    sleep: async () => undefined,
    onRetry: (info) => waits.push(info),
    ...options
  });
}

async function failure(work: Promise<unknown>): Promise<ApiError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected the request to fail");
}

beforeEach(async () => {
  server = await startFakeServer();
  waits = [];
});

afterEach(async () => {
  await server.close();
});

describe("ApiClient", () => {
  it("sends the key as a bearer token, with a user agent, and reads JSON", async () => {
    const key = server.addKey();
    server.addApp("Launcher");
    const apps = await new Api(client(key)).apps();
    expect(apps.map((app) => app.name)).toEqual(["Launcher"]);
    const [request] = server.calls("GET", "/v1/apps");
    expect(request?.headers.authorization).toBe(`Bearer ${key}`);
    expect(request?.headers["user-agent"]).toBe("authforge-cli/test");
  });

  it("turns the error envelope into an ApiError with the API's code and message", async () => {
    const error = await failure(client("af_live_wrong").get("/v1/apps"));
    expect(error.status).toBe(401);
    expect(error.code).toBe("invalid_api_key");
    expect(error.message).toBe("Invalid API key");
  });

  it("names a code for answers that carry none, as API Gateway's do", async () => {
    server.fail({ path: "/v1/apps", status: 429, body: { message: "Too Many Requests" } });
    const error = await failure(client(server.addKey()).get("/v1/apps"));
    expect(error.code).toBe("rate_limited");
    expect(error.retryAfter).toBeNull();
  });

  it("leaves out query values that are not set", async () => {
    const key = server.addKey();
    const app = server.addApp("Launcher");
    await new Api(client(key)).licenses({ appId: app.appId, limit: 10 });
    expect(server.calls("GET", "/v1/licenses")[0]?.query).toEqual({ appId: app.appId, limit: "10" });
  });

  it("answers null for 204", async () => {
    const key = server.addKey();
    expect(await client(key).delete("/v1/api-key")).toBeNull();
  });

  it("retries a read after 503, then succeeds", async () => {
    const key = server.addKey();
    server.fail({ path: "/v1/apps", status: 503, body: { message: "Service Unavailable" }, times: 2 });
    await expect(new Api(client(key)).apps()).resolves.toEqual([]);
    expect(server.calls("GET", "/v1/apps")).toHaveLength(3);
    expect(waits.map((wait) => wait.reason)).toEqual(["server", "server"]);
  });

  it("retries a read after a dropped connection", async () => {
    const key = server.addKey();
    server.fail({ path: "/v1/apps", status: 0, destroy: true });
    await expect(new Api(client(key)).apps()).resolves.toEqual([]);
    expect(waits[0]?.reason).toBe("network");
  });

  it("gives up after two retries and reports no answer as status 0", async () => {
    const key = server.addKey();
    server.fail({ path: "/v1/apps", status: 0, destroy: true, times: 5 });
    const error = await failure(client(key).get("/v1/apps"));
    expect(error.status).toBe(0);
    expect(error.code).toBe("network_error");
    expect(server.calls("GET", "/v1/apps")).toHaveLength(3);
  });

  it("does not repeat a POST without an idempotency key", async () => {
    const key = server.addKey();
    server.fail({ path: "/v1/apps", status: 503, body: { message: "Service Unavailable" }, times: 3 });
    const error = await failure(client(key).post("/v1/apps", { body: { name: "Launcher" } }));
    expect(error.status).toBe(503);
    expect(server.calls("POST", "/v1/apps")).toHaveLength(1);
  });

  it("repeats a POST that carries an idempotency key, and the license is issued once", async () => {
    const key = server.addKey();
    const app = server.addApp("Launcher");
    server.fail({ method: "POST", path: "/v1/licenses", status: 502, body: { message: "Bad Gateway" } });
    const created = await new Api(client(key)).createLicenses({ appId: app.appId, quantity: 2 }, "idem-1");
    expect(created.licenses).toHaveLength(2);
    const calls = server.calls("POST", "/v1/licenses");
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.headers["idempotency-key"] === "idem-1")).toBe(true);
    expect(server.licenses.size).toBe(2);
  });

  it("waits out a short Retry-After", async () => {
    const key = server.addKey();
    server.fail({
      path: "/v1/apps",
      status: 429,
      body: { error: "rate_limited", message: "Rate limit exceeded" },
      headers: { "retry-after": "2" }
    });
    await expect(new Api(client(key)).apps()).resolves.toEqual([]);
    expect(waits).toMatchObject([{ reason: "rate_limited", waitMs: 2_000 }]);
  });

  it("fails at once on a long Retry-After, and says how long", async () => {
    const key = server.addKey();
    server.fail({
      path: "/v1/apps",
      status: 429,
      body: { error: "rate_limited", message: "Rate limit exceeded" },
      headers: { "retry-after": "60" }
    });
    const error = await failure(client(key).get("/v1/apps"));
    expect(error.retryAfter).toBe(60);
    expect(waits).toHaveLength(0);
  });

  it("waits out a long Retry-After when told to (--wait)", async () => {
    const key = server.addKey();
    server.fail({
      path: "/v1/apps",
      status: 429,
      body: { error: "rate_limited", message: "Rate limit exceeded" },
      headers: { "retry-after": "60" }
    });
    await expect(new Api(client(key, { maxRetryAfterMs: 300_000 })).apps()).resolves.toEqual([]);
    expect(waits[0]?.waitMs).toBe(60_000);
  });

  it("does not retry maintenance", async () => {
    const key = server.addKey();
    server.fail({
      path: "/v1/apps",
      status: 503,
      body: { error: "maintenance", message: "AuthForge is down for maintenance" },
      headers: { "retry-after": "300" },
      times: 3
    });
    const error = await failure(client(key).get("/v1/apps"));
    expect(error.code).toBe("maintenance");
    expect(server.calls("GET", "/v1/apps")).toHaveLength(1);
  });

  it("retries a concurrent-change conflict once", async () => {
    const key = server.addKey();
    const app = server.addApp("Launcher");
    const license = server.addLicense(app.appId);
    const path = `/v1/licenses/${license.licenseKey}`;
    server.fail({ method: "PUT", path, status: 409, body: { error: "conflict", message: "Concurrent change; retry" } });
    const updated = await new Api(client(key)).updateLicense(license.licenseKey, { action: "revoke" });
    expect(updated.status).toBe("revoked");
    expect(server.calls("PUT", path)).toHaveLength(2);
  });

  it("waits for an earlier attempt with the same idempotency key", async () => {
    const key = server.addKey();
    const app = server.addApp("Launcher");
    server.fail({
      method: "POST",
      path: "/v1/licenses",
      status: 409,
      body: { message: "A request with this Idempotency-Key is in progress", retryable: true },
      times: 2
    });
    const created = await new Api(client(key)).createLicenses({ appId: app.appId }, "idem-2");
    expect(created.licenses).toHaveLength(1);
    expect(waits.map((wait) => wait.reason)).toEqual(["in_progress", "in_progress"]);
  });

  it("stops when the caller aborts, without wrapping the abort", async () => {
    const key = server.addKey();
    const controller = new AbortController();
    controller.abort();
    await expect(client(key).get("/v1/apps", { signal: controller.signal })).rejects.not.toBeInstanceOf(ApiError);
  });

  it("refuses an answer that is not JSON", async () => {
    const key = server.addKey();
    const http = new ApiClient({
      baseUrl: server.url,
      apiKey: key,
      userAgent: "t",
      fetch: async () => new Response("<html>captive portal</html>", { status: 200 })
    });
    const error = await failure(http.get("/v1/apps"));
    expect(error.code).toBe("bad_response");
  });

  it("can revoke another key than its own", async () => {
    const old = server.addKey();
    const current = server.addKey();
    await new Api(client(current)).revokeKey(old);
    expect(server.keys.get(old)?.revoked).toBe(true);
    expect(server.keys.get(current)?.revoked).toBe(false);
  });
});
