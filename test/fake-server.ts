// A local stand-in for the AuthForge pairing endpoints and Developer API.
//
// It keeps real state (apps, licenses, logs, webhooks) and enforces what the
// real API enforces where the CLI depends on it: bearer keys, scopes, key
// expiry, idempotency keys, the 403 for an unknown app, the error envelope.

import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fakeImport, ImportFileError } from "./fake-import.js";
import { listenForFetch } from "./listen.js";
import type {
  AppDetail,
  Delivery,
  License,
  LogRow,
  OfflineMachine,
  OfflineMintRecord,
  SecurityLists,
  Variables,
  Webhook
} from "../src/api/types.js";

export interface FakeKey {
  key: string;
  name: string;
  client: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string | null;
  revoked: boolean;
}

export interface FakeApp extends AppDetail {
  variables: Variables;
  security: SecurityLists;
  logs: LogRow[];
  webhooks: (Webhook & { secret: string })[];
  deliveries: Record<string, Delivery[]>;
}

interface Pairing {
  pairingId: string;
  userCode: string;
  pollSecret: string;
  client: string;
  scopes: string[];
  deviceName: string;
  polls: number;
  delivered: boolean;
}

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  status: number;
}

interface Fault {
  method?: string;
  path: string | RegExp;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Drop the connection instead of answering. */
  destroy?: boolean;
  times: number;
}

export interface PairingBehaviour {
  /** What the person on the pair page does. */
  outcome: "approve" | "deny" | "ignore";
  /** Polls answered `pending` before the outcome. */
  afterPolls: number;
  /** Scopes the person leaves ticked; default: all that were asked for. */
  grant?: string[];
  /** Key lifetime chosen on the pair page. */
  days: number;
  /** Seconds until the code expires. */
  expiresIn: number;
  interval: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly headers: Record<string, string> = {},
    readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomFrom(alphabet: string, length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[(bytes[i] as number) % alphabet.length];
  }
  return out;
}

/** A license expiry as the API stores it. */
function storedExpiry(given: string | null | undefined): string | null {
  if (given === null || given === undefined) {
    return null;
  }
  const text = /^\d{4}-\d{2}-\d{2}$/.test(given) ? `${given}T00:00:00Z` : /(?:Z|[+-]\d{2}:?\d{2})$/i.test(given) ? given : `${given}Z`;
  return new Date(text).toISOString();
}

export function newLicenseKey(): string {
  return [4, 4, 4, 4].map((n) => randomFrom(KEY_ALPHABET, n)).join("-");
}

export class FakeServer {
  url = "";
  now: () => Date = () => new Date();
  readonly requests: Recorded[] = [];
  readonly keys = new Map<string, FakeKey>();
  readonly apps = new Map<string, FakeApp>();
  readonly licenses = new Map<string, License>();
  readonly offlineFiles = new Map<string, OfflineMintRecord[]>();
  readonly offlineMachines = new Map<string, OfflineMachine[]>();
  readonly pairings = new Map<string, Pairing>();
  readonly idempotent = new Map<string, unknown>();
  account = {
    email: "dev@example.com",
    creditBalance: 12_400,
    creditsUsedToday: 310,
    avgDailyBurn7d: 295.4,
    runwayDays: 42 as number | null,
    autoRefillEnabled: false
  };
  pairing: PairingBehaviour = { outcome: "approve", afterPolls: 1, days: 30, expiresIn: 600, interval: 5 };
  /** Licenses the account may still import today, and the daily limit. */
  importAllowance = 50_000;
  importDailyCap = 50_000;
  /** A dry run whose answer is larger than this is refused with import_preview_too_large. */
  importPreviewMaxBytes = 5.5 * 1024 * 1024;
  /** Answer as an API that does not know the Lemon Squeezy columns or the preview. */
  importWithoutLemonColumns = false;
  /**
   * What `POST /v1/apps` creates: `key` as the API does since P1-25g, `secret`
   * as it did before, or null for an API that predates the setting and sends no `clientAuth`.
   */
  newAppClientAuth: "secret" | "key" | null = "key";

  private server: Server | null = null;
  private faults: Fault[] = [];

  /** Listens on a free port, or on `port` when one is given (to try a client by hand against a fixed address). */
  async start(port?: number): Promise<this> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    if (port === undefined) {
      this.url = await listenForFetch(server);
    } else {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      this.url = `http://127.0.0.1:${port}`;
    }
    return this;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = null;
  }

  // --- test set-up ------------------------------------------------------------

  addKey(options: { scopes?: string[]; expiresAt?: string | null; name?: string; client?: string } = {}): string {
    const key = `af_live_${randomBytes(20).toString("hex")}`;
    this.keys.set(key, {
      key,
      name: options.name ?? "CLI on test-box",
      client: options.client ?? "cli",
      scopes: options.scopes ?? ["read:apps", "write:apps", "read:licenses", "write:licenses", "read:logs", "read:account"],
      createdAt: this.now().toISOString(),
      expiresAt: options.expiresAt === undefined ? new Date(this.now().getTime() + 30 * 86_400_000).toISOString() : options.expiresAt,
      revoked: false
    });
    return key;
  }

  addApp(name: string, overrides: Partial<FakeApp> = {}): FakeApp {
    const app: FakeApp = {
      appId: randomUUID(),
      name,
      paused: false,
      createdAt: "2026-11-02T10:00:00.000Z",
      pausedAt: null,
      pauseReason: null,
      killSwitch: { on: false, since: null, message: null },
      signingKeyId: "k1",
      signingPublicKey: "MCowBQYDK2VwAyEAfakefakefakefakefakefakefakefakefakefakefak=",
      maxCreditsPerHour: null,
      maxCreditsPerDay: null,
      offlineSelfServe: { enabled: false },
      hasWebhooks: false,
      isDemoApp: false,
      clientAuth: "secret",
      variables: {},
      security: { hwidBlacklist: [], hwidWhitelist: [], ipBlacklist: [], ipWhitelist: [] },
      logs: [],
      webhooks: [],
      deliveries: {},
      ...overrides
    };
    this.apps.set(app.appId, app);
    return app;
  }

  addLicense(appId: string, overrides: Partial<License> = {}): License {
    const license: License = {
      licenseKey: newLicenseKey(),
      appId,
      status: "active",
      expiresAt: null,
      maxHwidSlots: 1,
      hwidList: [],
      createdAt: "2026-11-20T08:30:00.000Z",
      label: null,
      variables: {},
      ...overrides
    };
    this.licenses.set(license.licenseKey, license);
    return license;
  }

  addLog(appId: string, row: Partial<LogRow> = {}): LogRow {
    const app = this.apps.get(appId);
    if (!app) {
      throw new Error("no such app");
    }
    const last = app.logs.at(-1);
    const full: LogRow = {
      timestamp: new Date(last ? Date.parse(last.timestamp) + 1_000 : Date.parse("2026-12-03T09:00:00.000Z")).toISOString(),
      licenseKey: "A3K9-BFWX-7NP2-QHDT",
      hwid: "hw-9c2f",
      ip: "203.0.113.9",
      result: "success",
      source: "validate",
      detail: null,
      sdk: "node/2.1.0",
      count: 1,
      ...row
    };
    app.logs.push(full);
    return full;
  }

  addWebhook(appId: string, overrides: Partial<Webhook> = {}): Webhook {
    const app = this.apps.get(appId);
    if (!app) {
      throw new Error("no such app");
    }
    const webhook = {
      webhookId: randomUUID(),
      appId,
      url: "https://example.com/hooks/authforge",
      events: ["license.created", "license.revoked"],
      enabled: true,
      format: "raw" as const,
      createdAt: "2026-11-10T12:00:00.000Z",
      lastDeliveryAt: null,
      lastDeliveryStatus: null,
      deliveryState: "healthy" as const,
      secret: randomBytes(32).toString("hex"),
      ...overrides
    };
    app.webhooks.push(webhook);
    app.hasWebhooks = true;
    return webhook;
  }

  /** The next matching request(s) get this answer instead of the real one. */
  fail(fault: Omit<Fault, "times"> & { times?: number }): void {
    this.faults.push({ ...fault, times: fault.times ?? 1 });
  }

  /**
   * Holds the answers to matching requests until the returned function is
   * called: a slow network, for what the screen does in the meantime.
   */
  hold(method: string, path: string | RegExp): () => void {
    let release: () => void = () => undefined;
    const gate = { method, path, open: new Promise<void>((resolve) => (release = resolve)) };
    this.gates.push(gate);
    return () => {
      this.gates.splice(this.gates.indexOf(gate), 1);
      release();
    };
  }

  private readonly gates: { method: string; path: string | RegExp; open: Promise<void> }[] = [];

  /** Requests to a path, most recent last. */
  calls(method: string, path: string | RegExp): Recorded[] {
    return this.requests.filter(
      (request) => request.method === method && (typeof path === "string" ? request.path === path : path.test(request.path))
    );
  }

  // --- plumbing ---------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = raw === "" ? undefined : JSON.parse(raw);
    } catch {
      body = raw;
    }
    const record: Recorded = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
      status: 0
    };
    this.requests.push(record);

    const gate = this.gates.find(
      (g) => g.method === method && (typeof g.path === "string" ? g.path === url.pathname : g.path.test(url.pathname))
    );
    if (gate) {
      await gate.open;
    }

    const send = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      if (payload === undefined) {
        res.writeHead(status, headers).end();
      } else {
        res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(payload));
      }
    };

    const fault = this.faults.find(
      (f) =>
        f.times > 0 &&
        (f.method === undefined || f.method === method) &&
        (typeof f.path === "string" ? f.path === url.pathname : f.path.test(url.pathname))
    );
    if (fault) {
      fault.times -= 1;
      if (fault.destroy) {
        record.status = -1;
        req.socket.destroy();
        return;
      }
      send(fault.status, fault.body, fault.headers);
      return;
    }

    try {
      const out = this.route(method, url, body, req);
      send(out.status, out.body, out.headers);
    } catch (error) {
      if (error instanceof HttpError) {
        send(
          error.status,
          { ...(error.code ? { error: error.code } : {}), message: error.message, ...error.extra },
          error.headers
        );
      } else {
        send(500, { error: "internal_error", message: (error as Error).message });
      }
    }
  }

  private authenticate(req: IncomingMessage): FakeKey {
    const header = req.headers.authorization ?? "";
    const key = this.keys.get(header.replace(/^Bearer\s+/i, ""));
    if (!key || key.revoked) {
      throw new HttpError(401, "invalid_api_key", "Invalid API key");
    }
    if (key.expiresAt && Date.parse(key.expiresAt) <= this.now().getTime()) {
      throw new HttpError(401, "invalid_api_key", "API key has expired");
    }
    return key;
  }

  private need(key: FakeKey, ...scopes: string[]): void {
    if (key.scopes.includes("*")) {
      return;
    }
    if (scopes.some((scope) => !key.scopes.includes(scope))) {
      throw new HttpError(403, "insufficient_scope", "API key lacks required scope");
    }
  }

  private app(appId: string): FakeApp {
    const app = this.apps.get(appId);
    if (!app) {
      // The real API answers 403, not 404, for an app that is not the account's.
      throw new HttpError(403, "forbidden", "App not found or not owned by this account");
    }
    return app;
  }

  private license(key: string): License {
    const license = this.licenses.get(key);
    if (!license) {
      throw new HttpError(404, "not_found", "License not found");
    }
    return license;
  }

  private route(
    method: string,
    url: URL,
    body: unknown,
    req: IncomingMessage
  ): { status: number; body?: unknown; headers?: Record<string, string> } {
    const path = url.pathname;
    const query = url.searchParams;
    const input = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const ok = (payload: unknown, status = 200): { status: number; body: unknown } => ({ status, body: payload });
    const bad = (message = "Invalid request body"): never => {
      throw new HttpError(400, "bad_request", message);
    };

    // --- pairing: no key ---------------------------------------------------------
    if (method === "POST" && path === "/device/pairing") {
      const scopes = input.scopes;
      if (input.client !== "cli" && input.client !== "even-g2") {
        bad("Unknown client");
      }
      if (!Array.isArray(scopes) || scopes.length === 0 || typeof input.clientVersion !== "string") {
        bad();
      }
      const pairing: Pairing = {
        pairingId: randomUUID(),
        userCode: `${randomFrom(KEY_ALPHABET, 4)}-${randomFrom(KEY_ALPHABET, 4)}`,
        pollSecret: randomBytes(24).toString("hex"),
        client: String(input.client),
        scopes: scopes as string[],
        deviceName: typeof input.deviceName === "string" ? input.deviceName : "a device",
        polls: 0,
        delivered: false
      };
      this.pairings.set(pairing.pairingId, pairing);
      return ok(
        {
          pairingId: pairing.pairingId,
          userCode: pairing.userCode,
          pollSecret: pairing.pollSecret,
          verifyUrl: `https://app.authforge.cc/pair?code=${pairing.userCode}`,
          expiresIn: this.pairing.expiresIn,
          interval: this.pairing.interval
        },
        201
      );
    }
    if (method === "POST" && path === "/device/pairing/poll") {
      const pairing = this.pairings.get(String(input.pairingId));
      if (!pairing || pairing.pollSecret !== input.pollSecret) {
        throw new HttpError(404, "not_found", "Pairing not found");
      }
      pairing.polls += 1;
      if (pairing.delivered) {
        return ok({ status: "expired" });
      }
      if (pairing.polls <= this.pairing.afterPolls || this.pairing.outcome === "ignore") {
        return ok({ status: "pending" });
      }
      if (this.pairing.outcome === "deny") {
        return ok({ status: "denied" });
      }
      pairing.delivered = true;
      const scopes = this.pairing.grant ?? pairing.scopes;
      const expiresAt = new Date(this.now().getTime() + this.pairing.days * 86_400_000).toISOString();
      const apiKey = this.addKey({ scopes, expiresAt, name: `CLI on ${pairing.deviceName}`, client: pairing.client });
      return ok({ status: "approved", apiKey, scopes, expiresAt });
    }

    if (!path.startsWith("/v1/")) {
      throw new HttpError(404, "not_found", "Not found");
    }
    const key = this.authenticate(req);
    const parts = path.split("/").slice(2).map(decodeURIComponent);
    const [root, id, sub, subId, leaf, leafId] = parts;

    // --- the key and the account ---------------------------------------------------
    if (root === "api-key" && parts.length === 1) {
      if (method === "GET") {
        return ok({
          key: {
            prefix: key.key.slice(0, 12),
            name: key.name,
            client: key.client,
            scopes: key.scopes,
            createdAt: key.createdAt,
            expiresAt: key.expiresAt
          },
          ...(key.scopes.includes("read:account") || key.scopes.includes("*") ? { account: { email: this.account.email } } : {})
        });
      }
      if (method === "DELETE") {
        key.revoked = true;
        return { status: 204 };
      }
    }
    if (root === "account" && method === "GET") {
      this.need(key, "read:account");
      const { email: _email, ...summary } = this.account;
      return ok(summary);
    }
    if (root === "glance" && method === "GET") {
      const { email: _email, ...summary } = this.account;
      const has = (scope: string): boolean => key.scopes.includes(scope) || key.scopes.includes("*");
      return ok({
        schemaVersion: 1,
        generatedAt: this.now().toISOString(),
        key: { prefix: key.key.slice(0, 12), scopes: key.scopes, expiresAt: key.expiresAt },
        ...(has("read:account") ? { account: { ...summary, line: `${summary.creditBalance} credits` } } : {}),
        ...(has("read:apps")
          ? {
              apps: [...this.apps.values()].map((app) => {
                const failures = app.logs.filter((row) => row.result !== "success").length;
                return {
                  appId: app.appId,
                  name: app.name,
                  paused: app.paused,
                  stats24h: {
                    totalAuths: app.logs.length,
                    successCount: app.logs.length - failures,
                    failureCount: failures,
                    uniqueHwids: new Set(app.logs.map((row) => row.hwid)).size
                  },
                  problemCount: has("read:logs") ? failures : null,
                  actions: []
                };
              })
            }
          : {})
      });
    }

    // --- apps ----------------------------------------------------------------------
    if (root === "apps") {
      if (parts.length === 1 && method === "GET") {
        this.need(key, "read:apps");
        return ok({
          apps: [...this.apps.values()].map(({ appId, name, paused, createdAt }) => ({ appId, name, paused, createdAt }))
        });
      }
      if (parts.length === 1 && method === "POST") {
        this.need(key, "write:apps");
        if (typeof input.name !== "string" || input.name.trim() === "" || Buffer.byteLength(input.name) > 256) {
          bad();
        }
        if (this.apps.size >= 10) {
          throw new HttpError(409, "app_limit_reached", "This account has reached its app limit");
        }
        const clientAuth = this.newAppClientAuth;
        const app = this.addApp(String(input.name), {
          createdAt: this.now().toISOString(),
          ...(clientAuth === null ? {} : { clientAuth })
        });
        if (clientAuth === null) {
          delete app.clientAuth;
        }
        return ok(
          {
            appId: app.appId,
            name: app.name,
            paused: false,
            createdAt: app.createdAt,
            signingKeyId: app.signingKeyId,
            signingPublicKey: app.signingPublicKey,
            ...(clientAuth === null ? {} : { clientAuth }),
            appSecret: `afs_${randomBytes(24).toString("hex")}`,
            shownOnce: true
          },
          201
        );
      }
      const app = this.app(id as string);
      if (parts.length === 2) {
        if (method === "GET") {
          this.need(key, "read:apps");
          const { variables: _v, security: _s, logs: _l, webhooks: _w, deliveries: _d, ...detail } = app;
          return ok(detail);
        }
        if (method === "DELETE") {
          this.need(key, "write:apps", "admin:apps");
          if (app.isDemoApp) {
            throw new HttpError(409, "demo_app_protected", "The demo app cannot be deleted");
          }
          this.apps.delete(app.appId);
          for (const [licenseKey, license] of this.licenses) {
            if (license.appId === app.appId) {
              this.licenses.delete(licenseKey);
            }
          }
          return ok({ ok: true });
        }
        if (method === "PUT") {
          this.need(key, "write:apps");
          for (const field of ["maxCreditsPerHour", "maxCreditsPerDay"] as const) {
            if (field in input) {
              const value = input[field];
              if (value !== null && !(Number.isInteger(value) && (value as number) > 0)) {
                bad();
              }
              app[field] = value as number | null;
            }
          }
          if (input.offlineSelfServe) {
            app.offlineSelfServe = { enabled: (input.offlineSelfServe as { enabled: boolean }).enabled === true };
          }
          return ok({ ok: true });
        }
      }
      if (sub === "pause" && method === "POST") {
        this.need(key, "admin:apps");
        app.paused = true;
        app.pausedAt = this.now().toISOString();
        app.pauseReason = typeof input.reason === "string" ? input.reason : null;
        return ok({ ok: true, pausedAt: app.pausedAt });
      }
      if (sub === "kill-switch" && method === "POST") {
        this.need(key, "admin:apps");
        if (typeof input.on !== "boolean" || (input.on === false && "message" in input)) {
          bad();
        }
        if ("message" in input && (typeof input.message !== "string" || input.message.length > 200)) {
          bad();
        }
        app.killSwitch = input.on
          ? {
              on: true,
              since: app.killSwitch?.since ?? this.now().toISOString(),
              message: typeof input.message === "string" && input.message !== "" ? input.message : null
            }
          : { on: false, since: null, message: null };
        return ok({ ok: true, killSwitch: app.killSwitch });
      }
      if (sub === "unpause" && method === "POST") {
        this.need(key, "admin:apps");
        app.paused = false;
        app.pausedAt = null;
        app.pauseReason = null;
        return ok({ ok: true });
      }
      if (sub === "stats" && method === "GET") {
        this.need(key, "read:apps");
        const period = query.get("period") ?? "24h";
        if (period !== "24h" && period !== "7d") {
          bad("period must be 24h or 7d");
        }
        const failures = app.logs.filter((row) => row.result !== "success").length;
        return ok({
          appId: app.appId,
          period,
          totalAuths: app.logs.length,
          successCount: app.logs.length - failures,
          failureCount: failures,
          uniqueHwids: new Set(app.logs.map((row) => row.hwid)).size
        });
      }
      if (sub === "problems" && method === "GET") {
        this.need(key, "read:logs");
        const groups = new Map<string, { licenseKey: string; result: string; count: number; lastSeen: string; lastHwid: string | null; line: string }>();
        for (const row of app.logs) {
          if (row.result === "success" || row.result === "heartbeat_ok") {
            continue;
          }
          const name = `${row.licenseKey}|${row.result}`;
          const group = groups.get(name) ?? {
            licenseKey: row.licenseKey ?? "",
            result: row.result ?? "",
            count: 0,
            lastSeen: row.timestamp,
            lastHwid: row.hwid,
            line: ""
          };
          group.count += 1;
          group.lastSeen = row.timestamp;
          group.lastHwid = row.hwid;
          group.line = `${group.result} x${group.count}`;
          groups.set(name, group);
        }
        return ok({ problems: [...groups.values()].slice(0, 20) });
      }
      if (sub === "variables") {
        if (method === "GET") {
          this.need(key, "read:apps");
          return ok({ variables: app.variables });
        }
        if (method === "PUT") {
          this.need(key, "write:apps");
          app.variables = this.checkVariables(body);
          return ok({ variables: app.variables });
        }
      }
      if (sub === "logs" && method === "GET") {
        this.need(key, "read:logs");
        if (subId === "tail") {
          const limit = query.has("limit") ? Number(query.get("limit")) : 100;
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
            bad("limit must be between 1 and 500");
          }
          const since = query.get("since");
          let rows: LogRow[];
          let hasMore = false;
          if (since === null) {
            rows = app.logs.slice(-limit);
          } else {
            if (Number.isNaN(Date.parse(since))) {
              bad("since must be a cursor from a previous page or an ISO 8601 time");
            }
            const after = app.logs.filter((row) => row.timestamp > since);
            rows = after.slice(0, limit);
            hasMore = after.length > limit;
          }
          return ok({
            logs: rows,
            // With nothing to show, the cursor stays where it was (or before every row).
            cursor: rows.at(-1)?.timestamp ?? since ?? app.logs.at(-1)?.timestamp ?? "1970-01-01T00:00:00.000Z",
            hasMore,
            settledUntil: this.now().toISOString()
          });
        }
        const limit = query.has("limit") ? Number(query.get("limit")) : 50;
        const offset = Number(query.get("cursor") ?? 0);
        const matching = [...app.logs]
          .reverse()
          .filter(
            (row) =>
              (!query.get("result") || row.result === query.get("result")) &&
              (!query.get("licenseKey") || row.licenseKey === query.get("licenseKey")) &&
              (!query.get("ip") || row.ip === query.get("ip")) &&
              (!query.get("hwid") || row.hwid === query.get("hwid")) &&
              (!query.get("startDate") || row.timestamp >= (query.get("startDate") as string)) &&
              (!query.get("endDate") || row.timestamp <= (query.get("endDate") as string))
          );
        const page = matching.slice(offset, offset + limit);
        return ok({ logs: page, cursor: offset + limit < matching.length ? String(offset + limit) : null });
      }
      if (sub === "security") {
        if (method === "GET" && parts.length === 3) {
          this.need(key, "read:apps");
          return ok(app.security);
        }
        if ((subId === "blacklist" || subId === "whitelist") && (method === "POST" || method === "DELETE")) {
          this.need(key, "write:apps");
          if ((input.type !== "hwid" && input.type !== "ip") || typeof input.value !== "string" || input.value === "") {
            bad();
          }
          const field = `${input.type}${subId === "blacklist" ? "Blacklist" : "Whitelist"}` as keyof SecurityLists;
          const list = app.security[field];
          const value = String(input.value);
          if (method === "POST") {
            if (!list.includes(value)) {
              if (list.length >= 500) {
                throw new HttpError(409, "list_full", "The list is full");
              }
              list.push(value);
            }
          } else {
            app.security[field] = list.filter((entry) => entry !== value);
          }
          return ok({ ok: true });
        }
      }
      if (sub === "webhooks") {
        return this.webhookRoute(key, app, method, parts.slice(3), input, query);
      }
    }

    // --- licenses --------------------------------------------------------------------
    if (root === "licenses") {
      if (parts.length === 1 && method === "GET") {
        this.need(key, "read:licenses");
        const app = this.app(query.get("appId") ?? "");
        const limit = query.has("limit") ? Number(query.get("limit")) : 50;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          bad("limit must be between 1 and 200");
        }
        const status = query.get("status");
        const all = [...this.licenses.values()].filter(
          (license) => license.appId === app.appId && (!status || license.status === status)
        );
        const offset = Number(query.get("cursor") ?? 0);
        const page = all.slice(offset, offset + limit);
        return ok({ licenses: page, cursor: offset + limit < all.length ? String(offset + limit) : null });
      }
      if (parts.length === 1 && method === "POST") {
        this.need(key, "write:licenses");
        const idempotencyKey = req.headers["idempotency-key"];
        if (typeof idempotencyKey === "string" && this.idempotent.has(idempotencyKey)) {
          return ok({ ...(this.idempotent.get(idempotencyKey) as object), idempotentReplay: true }, 200);
        }
        const app = this.app(String(input.appId ?? ""));
        const quantity = input.quantity === undefined ? 1 : Number(input.quantity);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
          bad();
        }
        if (input.expiresAt !== undefined && input.expiresAt !== null && Number.isNaN(Date.parse(String(input.expiresAt)))) {
          bad();
        }
        if (this.account.creditBalance <= 0) {
          throw new HttpError(402, "no_credits", "Insufficient credits");
        }
        const licenses = Array.from({ length: quantity }, () =>
          this.addLicense(app.appId, {
            // Stored as a full UTC time, as the API does: a bare date is 00:00 UTC, a time without an offset is UTC.
            expiresAt: storedExpiry(input.expiresAt as string | null | undefined),
            maxHwidSlots: (input.maxHwidSlots as number | undefined) ?? 1,
            ...(input.unlimitedHwidSlots ? { unlimitedHwidSlots: true } : {}),
            label: (input.label as string | undefined) ?? null,
            ...(typeof input.email === "string" ? { email: input.email.toLowerCase() } : {}),
            createdAt: this.now().toISOString()
          })
        );
        // The API answers with these fields of each new license and no others: no label, no email, no devices.
        const answer = {
          licenses: licenses.map((license) => ({
            licenseKey: license.licenseKey,
            appId: license.appId,
            status: license.status,
            expiresAt: license.expiresAt,
            maxHwidSlots: license.maxHwidSlots,
            ...(license.unlimitedHwidSlots === true ? { unlimitedHwidSlots: true } : {}),
            createdAt: license.createdAt
          }))
        };
        if (typeof idempotencyKey === "string") {
          this.idempotent.set(idempotencyKey, answer);
        }
        return ok(answer, 201);
      }
      if (id === "import" && method === "POST") {
        this.need(key, "write:licenses");
        const app = this.app(String(input.appId ?? ""));
        if (sub === "remove") {
          let removed = 0;
          for (const [licenseKey, license] of this.licenses) {
            if (license.appId === app.appId && license.importId === input.importId) {
              this.licenses.delete(licenseKey);
              removed += 1;
            }
          }
          return ok({ importId: input.importId, removed, failed: 0, more: false });
        }
        if (typeof input.csv !== "string" || input.csv === "") {
          bad();
        }
        const dryRun = input.dryRun === true;
        const importId = dryRun ? undefined : randomUUID();
        let out;
        try {
          out = fakeImport({
            csv: String(input.csv),
            dryRun,
            now: this.now(),
            importId,
            ownerOf: (licenseKey) => {
              const existing = this.licenses.get(licenseKey);
              return existing === undefined ? null : existing.appId === app.appId ? "this_app" : "elsewhere";
            },
            dailyRemaining: this.importAllowance,
            dailyCap: this.importDailyCap
          });
        } catch (error) {
          if (error instanceof ImportFileError) {
            throw new HttpError(400, error.code, error.message);
          }
          throw error;
        }
        if (this.importWithoutLemonColumns) {
          // An API from before the Lemon Squeezy columns and the preview existed.
          const { totals: _totals, ...older } = out.result;
          return ok({
            ...older,
            ignoredColumns: String(input.csv).split(/\r?\n/, 1)[0]?.split(",").filter((name) => name.startsWith("lemon_")) ?? []
          });
        }
        if (dryRun && Buffer.byteLength(JSON.stringify(out.result)) > this.importPreviewMaxBytes) {
          throw new HttpError(
            400,
            "import_preview_too_large",
            "The preview of this file is too large to send in one answer. Nothing was written. Split the file into smaller files and import them one after another."
          );
        }
        if (!dryRun && out.created.length > this.importAllowance) {
          throw new HttpError(429, "daily_license_import_quota_exceeded", "This file would create more licenses than this account can import today.", {}, {
            remaining: this.importAllowance
          });
        }
        this.importAllowance -= out.created.length;
        for (const { key: licenseKey, license } of out.created) {
          this.addLicense(app.appId, { licenseKey, ...license, createdAt: this.now().toISOString(), ...(importId ? { importId } : {}) });
        }
        return ok(out.result);
      }

      const license = this.license(id as string);
      if (parts.length === 2) {
        if (method === "GET") {
          this.need(key, "read:licenses");
          return ok(license);
        }
        if (method === "DELETE") {
          this.need(key, "write:licenses");
          this.licenses.delete(license.licenseKey);
          return ok({ ok: true });
        }
        if (method === "PUT") {
          this.need(key, "write:licenses");
          switch (input.action) {
            case "revoke":
              license.status = "revoked";
              break;
            case "activate":
              license.status = "active";
              break;
            case "reset-hwid":
              license.hwidList = [];
              license.hwid = null;
              break;
            case "sign-out":
              (license as { signedOutAt?: string }).signedOutAt = this.now().toISOString();
              break;
            case "extend":
              if (typeof input.expiresAt !== "string" || Number.isNaN(Date.parse(input.expiresAt))) {
                bad();
              }
              license.expiresAt = new Date(String(input.expiresAt)).toISOString();
              break;
            case "set-hwid-slots":
              if (!Number.isInteger(input.maxHwidSlots) || (input.maxHwidSlots as number) < 1 || (input.maxHwidSlots as number) > 16) {
                bad();
              }
              license.maxHwidSlots = input.maxHwidSlots as number;
              break;
            default:
              bad();
          }
          return ok({ ok: true, license });
        }
      }
      if (sub === "email" && method === "PUT") {
        this.need(key, "write:licenses");
        if (input.email === null) {
          delete license.email;
          return ok({ email: null });
        }
        if (typeof input.email !== "string" || !input.email.includes("@")) {
          bad();
        }
        license.email = String(input.email).toLowerCase();
        return ok({ email: license.email });
      }
      if (sub === "variables") {
        if (method === "GET") {
          this.need(key, "read:licenses");
          return ok({ variables: license.variables ?? {} });
        }
        if (method === "PUT") {
          this.need(key, "write:licenses");
          license.variables = this.checkVariables(body);
          return ok({ variables: license.variables });
        }
      }
      if (sub === "offline-files") {
        if (method === "GET") {
          this.need(key, "read:licenses");
          return ok({ files: this.offlineFiles.get(license.licenseKey) ?? [], truncated: false, limit: 100 });
        }
        if (method === "POST") {
          this.need(key, "write:licenses");
          if (!("expiresAt" in input) || (input.hwidMode !== "bound" && input.hwidMode !== "any")) {
            bad();
          }
          if (this.account.creditBalance <= 0) {
            throw new HttpError(402, "no_credits", "Insufficient credits");
          }
          this.account.creditBalance -= 1;
          const file = `AUTHFORGE-OFFLINE-1\n${randomBytes(48).toString("base64")}\n`;
          const meta: OfflineMintRecord = {
            jti: randomUUID(),
            licenseKey: license.licenseKey,
            appId: license.appId,
            issuedAt: this.now().toISOString(),
            expiresAt: (input.expiresAt as string | null) ?? null,
            hwidPolicy:
              input.hwidMode === "any" ? { mode: "any" } : { mode: "bound", hwids: (input.hwids as string[] | undefined) ?? [] },
            kid: "k1",
            fileSha256: randomBytes(32).toString("hex"),
            source: "api",
            version: 1,
            creditsCharged: 1
          };
          this.offlineFiles.set(license.licenseKey, [meta, ...(this.offlineFiles.get(license.licenseKey) ?? [])]);
          return ok(
            { file, fileName: `${license.licenseKey}.authforge`, meta: { ...meta, idempotentReplay: false, historyRecorded: true } },
            201
          );
        }
      }
      if (sub === "offline-machines") {
        const machines = this.offlineMachines.get(license.licenseKey) ?? [];
        if (method === "GET") {
          this.need(key, "read:licenses");
          return ok({ machines, used: machines.length, limit: license.maxHwidSlots ?? 1 });
        }
        if (method === "DELETE" && subId) {
          this.need(key, "write:licenses");
          if (!machines.some((machine) => machine.hwidHash === subId)) {
            throw new HttpError(404, "not_found", "Machine not found");
          }
          this.offlineMachines.set(
            license.licenseKey,
            machines.filter((machine) => machine.hwidHash !== subId)
          );
          return ok({ ok: true });
        }
      }
    }

    void leaf;
    void leafId;
    throw new HttpError(404, "not_found", "Not found");
  }

  private checkVariables(body: unknown): Variables {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new HttpError(400, "bad_request", "Invalid request body");
    }
    const entries = Object.entries(body as Record<string, unknown>);
    if (
      entries.length > 50 ||
      Buffer.byteLength(JSON.stringify(body)) > 4096 ||
      entries.some(([name, value]) => name.length > 64 || !["string", "number", "boolean"].includes(typeof value))
    ) {
      throw new HttpError(400, "bad_request", "Invalid request body");
    }
    return body as Variables;
  }

  private webhookRoute(
    key: FakeKey,
    app: FakeApp,
    method: string,
    rest: string[],
    input: Record<string, unknown>,
    query: URLSearchParams
  ): { status: number; body?: unknown } {
    const ok = (payload: unknown, status = 200): { status: number; body: unknown } => ({ status, body: payload });
    const [webhookId, action, deliveryId, deliveryAction] = rest;
    if (webhookId === undefined) {
      if (method === "GET") {
        this.need(key, "read:webhooks");
        return ok({ webhooks: app.webhooks.map(({ secret: _secret, ...webhook }) => webhook) });
      }
      if (method === "POST") {
        this.need(key, "write:webhooks");
        if (typeof input.url !== "string" || !input.url.startsWith("https://") || !Array.isArray(input.events)) {
          throw new HttpError(400, "bad_request", "Invalid request body");
        }
        if (app.webhooks.length >= 5) {
          throw new HttpError(409, "webhook_limit_reached", "This app has reached its webhook limit");
        }
        const created = this.addWebhook(app.appId, {
          url: input.url,
          events: input.events as string[],
          enabled: input.enabled !== false,
          format: input.format === "discord" ? "discord" : "raw",
          createdAt: this.now().toISOString()
        });
        const { deliveryState: _state, ...answer } = created;
        return ok({ ...answer, userId: "user-internal-id" }, 201);
      }
    }
    const webhook = app.webhooks.find((candidate) => candidate.webhookId === webhookId);
    if (!webhook) {
      throw new HttpError(404, "not_found", "Webhook not found");
    }
    if (action === undefined) {
      this.need(key, "write:webhooks");
      if (method === "PUT") {
        Object.assign(webhook, input);
        return ok({ ok: true });
      }
      if (method === "DELETE") {
        app.webhooks = app.webhooks.filter((candidate) => candidate !== webhook);
        return ok({ ok: true });
      }
    }
    if (action === "test" && method === "POST") {
      this.need(key, "write:webhooks");
      return webhook.url.includes("broken")
        ? ok({ status: 500, ok: false })
        : ok({ status: 200, ok: true });
    }
    if (action === "rotate-secret" && method === "POST") {
      this.need(key, "write:webhooks");
      if (webhook.format === "discord") {
        throw new HttpError(400, "not_signed", "Discord webhooks are not signed");
      }
      webhook.secret = randomBytes(32).toString("hex");
      return ok({
        secret: webhook.secret,
        previousSecretExpiresAt: new Date(this.now().getTime() + 86_400_000).toISOString()
      });
    }
    if (action === "deliveries") {
      const all = app.deliveries[webhook.webhookId] ?? [];
      if (deliveryId === undefined && method === "GET") {
        this.need(key, "read:webhooks");
        const status = query.get("status");
        return ok({ deliveries: all.filter((delivery) => !status || delivery.status === status), cursor: null });
      }
      this.need(key, "write:webhooks");
      if (deliveryId === "replay" && method === "POST") {
        const statuses = (input.statuses as string[] | undefined) ?? ["failed", "waiting"];
        const queued = all.filter(
          (delivery) =>
            statuses.includes(delivery.status) &&
            delivery.eventTimestamp >= String(input.from) &&
            delivery.eventTimestamp <= String(input.to)
        ).length;
        return ok({ queued, truncated: false, nextFrom: null }, 202);
      }
      if (deliveryAction === "replay" && method === "POST") {
        const delivery = all.find((candidate) => candidate.id === deliveryId);
        if (!delivery) {
          throw new HttpError(404, "not_found", "Delivery not found");
        }
        return ok({ delivery }, 202);
      }
    }
    throw new HttpError(404, "not_found", "Not found");
  }
}

export async function startFakeServer(): Promise<FakeServer> {
  return new FakeServer().start();
}
