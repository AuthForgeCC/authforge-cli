import type { ApiClient } from "./client.js";
import type {
  AccountSummary,
  AppDetail,
  KillSwitch,
  AppStats,
  AppSummary,
  CreatedApp,
  CreatedLicenses,
  CreateLicensesInput,
  DeliveryPage,
  ExportCsvPage,
  ExportIndex,
  ExportPage,
  Glance,
  ImportResult,
  KeyInfo,
  License,
  LicenseAction,
  LicensePage,
  LogSearchPage,
  LogTailPage,
  OfflineHistory,
  OfflineMachines,
  OfflineMintInput,
  OfflineMintResult,
  ProblemGroup,
  RangeReplayResult,
  RemoveImportResult,
  SecurityLists,
  Variables,
  Webhook,
  WebhookTestResult
} from "./types.js";

type Signal = AbortSignal | undefined;

/** A path segment. License keys and IDs are `[A-Za-z0-9._-]`, which this leaves alone. */
const seg = encodeURIComponent;

/**
 * The Developer API, one method per route the CLI uses. Nothing here formats
 * or decides anything: commands and screens do that.
 */
export class Api {
  constructor(readonly http: ApiClient) {}

  // --- the key itself -------------------------------------------------------

  keyInfo(signal?: Signal): Promise<KeyInfo> {
    return this.http.get("/v1/api-key", { signal });
  }

  /** Revokes a key: the client's own, or `apiKey` (the one being replaced). */
  async revokeKey(apiKey?: string, signal?: Signal): Promise<void> {
    await this.http.delete("/v1/api-key", { signal, ...(apiKey ? { apiKey } : {}) });
  }

  account(signal?: Signal): Promise<AccountSummary> {
    return this.http.get("/v1/account", { signal });
  }

  glance(signal?: Signal): Promise<Glance> {
    return this.http.get("/v1/glance", { signal });
  }

  // --- the account export (needs export:account, which no other scope gives) --

  exportIndex(signal?: Signal): Promise<ExportIndex> {
    return this.http.get("/v1/export", { signal });
  }

  /** One page of a section. `appId` is accepted for the sections the index lists under `appSections`. */
  exportPage(query: { section: string; cursor?: string; appId?: string }, signal?: Signal): Promise<ExportPage> {
    return this.http.get("/v1/export", { query, signal });
  }

  /** One page of an app's licenses as the CSV text the license import reads back. */
  exportLicensesCsv(query: { appId: string; cursor?: string }, signal?: Signal): Promise<ExportCsvPage> {
    return this.http.get("/v1/export", { query: { section: "licenses", format: "csv", ...query }, signal });
  }

  // --- apps -----------------------------------------------------------------

  async apps(signal?: Signal): Promise<AppSummary[]> {
    const out = await this.http.get<{ apps: AppSummary[] }>("/v1/apps", { signal });
    return Array.isArray(out.apps) ? out.apps : [];
  }

  app(appId: string, signal?: Signal): Promise<AppDetail> {
    return this.http.get(`/v1/apps/${seg(appId)}`, { signal });
  }

  createApp(name: string, signal?: Signal): Promise<CreatedApp> {
    return this.http.post("/v1/apps", { body: { name }, signal });
  }

  deleteApp(appId: string, signal?: Signal): Promise<{ ok: true; alreadyDeleted?: boolean }> {
    return this.http.delete(`/v1/apps/${seg(appId)}`, { signal });
  }

  updateApp(
    appId: string,
    changes: {
      maxCreditsPerHour?: number | null;
      maxCreditsPerDay?: number | null;
      offlineSelfServe?: { enabled: boolean };
    },
    signal?: Signal
  ): Promise<{ ok: true }> {
    return this.http.put(`/v1/apps/${seg(appId)}`, { body: changes, signal });
  }

  pauseApp(appId: string, reason?: string, signal?: Signal): Promise<{ ok: true; pausedAt: string }> {
    return this.http.post(`/v1/apps/${seg(appId)}/pause`, { body: reason ? { reason } : {}, signal });
  }

  setKillSwitch(
    appId: string,
    body: { on: true; message?: string } | { on: false },
    signal?: Signal
  ): Promise<{ ok: true; killSwitch: KillSwitch }> {
    return this.http.post(`/v1/apps/${seg(appId)}/kill-switch`, { body, signal });
  }

  unpauseApp(appId: string, signal?: Signal): Promise<{ ok: true }> {
    return this.http.post(`/v1/apps/${seg(appId)}/unpause`, { body: {}, signal });
  }

  appStats(appId: string, period: "24h" | "7d", signal?: Signal): Promise<AppStats> {
    return this.http.get(`/v1/apps/${seg(appId)}/stats`, { query: { period }, signal });
  }

  async appProblems(appId: string, since?: string, signal?: Signal): Promise<ProblemGroup[]> {
    const out = await this.http.get<{ problems: ProblemGroup[] }>(`/v1/apps/${seg(appId)}/problems`, {
      query: { since },
      signal
    });
    return Array.isArray(out.problems) ? out.problems : [];
  }

  async appVariables(appId: string, signal?: Signal): Promise<Variables> {
    return (await this.http.get<{ variables: Variables }>(`/v1/apps/${seg(appId)}/variables`, { signal })).variables ?? {};
  }

  /** Replaces the whole map. */
  async setAppVariables(appId: string, variables: Variables, signal?: Signal): Promise<Variables> {
    const out = await this.http.put<{ variables: Variables }>(`/v1/apps/${seg(appId)}/variables`, {
      body: variables,
      signal
    });
    return out.variables ?? {};
  }

  // --- licenses -------------------------------------------------------------

  licenses(
    query: { appId: string; status?: string; limit?: number; cursor?: string },
    signal?: Signal
  ): Promise<LicensePage> {
    return this.http.get("/v1/licenses", { query, signal });
  }

  license(licenseKey: string, signal?: Signal): Promise<License> {
    return this.http.get(`/v1/licenses/${seg(licenseKey)}`, { signal });
  }

  async createLicenses(
    input: CreateLicensesInput,
    idempotencyKey: string,
    signal?: Signal
  ): Promise<CreatedLicenses> {
    return this.http.post("/v1/licenses", { body: input, idempotencyKey, signal });
  }

  async updateLicense(licenseKey: string, action: LicenseAction, signal?: Signal): Promise<License> {
    const out = await this.http.put<{ ok: true; license: License }>(`/v1/licenses/${seg(licenseKey)}`, {
      body: action,
      signal
    });
    return out.license;
  }

  deleteLicense(licenseKey: string, signal?: Signal): Promise<{ ok: true }> {
    return this.http.delete(`/v1/licenses/${seg(licenseKey)}`, { signal });
  }

  /** Sets the customer email; `null` clears it. Answers the stored (lower-cased) value. */
  async setLicenseEmail(licenseKey: string, email: string | null, signal?: Signal): Promise<string | null> {
    const out = await this.http.put<{ email: string | null }>(`/v1/licenses/${seg(licenseKey)}/email`, {
      body: { email },
      signal
    });
    return out.email;
  }

  async licenseVariables(licenseKey: string, signal?: Signal): Promise<Variables> {
    return (
      (await this.http.get<{ variables: Variables }>(`/v1/licenses/${seg(licenseKey)}/variables`, { signal }))
        .variables ?? {}
    );
  }

  async setLicenseVariables(licenseKey: string, variables: Variables, signal?: Signal): Promise<Variables> {
    const out = await this.http.put<{ variables: Variables }>(`/v1/licenses/${seg(licenseKey)}/variables`, {
      body: variables,
      signal
    });
    return out.variables ?? {};
  }

  importLicenses(appId: string, csv: string, dryRun: boolean, signal?: Signal): Promise<ImportResult> {
    return this.http.post("/v1/licenses/import", { body: { appId, csv, dryRun }, signal });
  }

  removeImport(appId: string, importId: string, signal?: Signal): Promise<RemoveImportResult> {
    return this.http.post("/v1/licenses/import/remove", { body: { appId, importId }, signal });
  }

  // --- offline files --------------------------------------------------------

  mintOfflineFile(
    licenseKey: string,
    input: OfflineMintInput,
    idempotencyKey: string,
    signal?: Signal
  ): Promise<OfflineMintResult> {
    return this.http.post(`/v1/licenses/${seg(licenseKey)}/offline-files`, { body: input, idempotencyKey, signal });
  }

  offlineFiles(licenseKey: string, signal?: Signal): Promise<OfflineHistory> {
    return this.http.get(`/v1/licenses/${seg(licenseKey)}/offline-files`, { signal });
  }

  offlineMachines(licenseKey: string, signal?: Signal): Promise<OfflineMachines> {
    return this.http.get(`/v1/licenses/${seg(licenseKey)}/offline-machines`, { signal });
  }

  releaseOfflineMachine(licenseKey: string, hwidHash: string, signal?: Signal): Promise<{ ok: true }> {
    return this.http.delete(`/v1/licenses/${seg(licenseKey)}/offline-machines/${seg(hwidHash)}`, { signal });
  }

  // --- logs -----------------------------------------------------------------

  tailLogs(appId: string, query: { since?: string; limit?: number }, signal?: Signal): Promise<LogTailPage> {
    return this.http.get(`/v1/apps/${seg(appId)}/logs/tail`, { query, signal });
  }

  searchLogs(
    appId: string,
    query: {
      startDate?: string;
      endDate?: string;
      result?: string;
      licenseKey?: string;
      ip?: string;
      hwid?: string;
      limit?: number;
      cursor?: string;
    },
    signal?: Signal
  ): Promise<LogSearchPage> {
    return this.http.get(`/v1/apps/${seg(appId)}/logs`, { query, signal });
  }

  // --- webhooks -------------------------------------------------------------

  async webhooks(appId: string, signal?: Signal): Promise<Webhook[]> {
    const out = await this.http.get<{ webhooks: Webhook[] }>(`/v1/apps/${seg(appId)}/webhooks`, { signal });
    return Array.isArray(out.webhooks) ? out.webhooks : [];
  }

  createWebhook(
    appId: string,
    input: { url: string; events: string[]; enabled?: boolean; format?: string },
    signal?: Signal
  ): Promise<Webhook> {
    return this.http.post(`/v1/apps/${seg(appId)}/webhooks`, { body: input, signal });
  }

  updateWebhook(
    appId: string,
    webhookId: string,
    changes: { url?: string; events?: string[]; enabled?: boolean; format?: string },
    signal?: Signal
  ): Promise<{ ok: true }> {
    return this.http.put(`/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}`, { body: changes, signal });
  }

  deleteWebhook(appId: string, webhookId: string, signal?: Signal): Promise<{ ok: true }> {
    return this.http.delete(`/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}`, { signal });
  }

  testWebhook(appId: string, webhookId: string, signal?: Signal): Promise<WebhookTestResult> {
    return this.http.post(`/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}/test`, { body: {}, signal });
  }

  rotateWebhookSecret(
    appId: string,
    webhookId: string,
    signal?: Signal
  ): Promise<{ secret: string; previousSecretExpiresAt: string }> {
    return this.http.post(`/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}/rotate-secret`, { body: {}, signal });
  }

  deliveries(
    appId: string,
    webhookId: string,
    query: { status?: string; limit?: number; cursor?: string },
    signal?: Signal
  ): Promise<DeliveryPage> {
    return this.http.get(`/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}/deliveries`, { query, signal });
  }

  async replayDelivery(appId: string, webhookId: string, deliveryId: string, signal?: Signal): Promise<void> {
    await this.http.post(
      `/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}/deliveries/${seg(deliveryId)}/replay`,
      { body: {}, signal }
    );
  }

  replayDeliveries(
    appId: string,
    webhookId: string,
    range: { from: string; to: string; statuses?: string[] },
    signal?: Signal
  ): Promise<RangeReplayResult> {
    return this.http.post(`/v1/apps/${seg(appId)}/webhooks/${seg(webhookId)}/deliveries/replay`, {
      body: range,
      signal
    });
  }

  // --- block and allow lists --------------------------------------------------

  securityLists(appId: string, signal?: Signal): Promise<SecurityLists> {
    return this.http.get(`/v1/apps/${seg(appId)}/security`, { signal });
  }

  addSecurityEntry(
    appId: string,
    list: "blacklist" | "whitelist",
    type: "hwid" | "ip",
    value: string,
    signal?: Signal
  ): Promise<{ ok: true }> {
    return this.http.post(`/v1/apps/${seg(appId)}/security/${list}`, { body: { type, value }, signal });
  }

  removeSecurityEntry(
    appId: string,
    list: "blacklist" | "whitelist",
    type: "hwid" | "ip",
    value: string,
    signal?: Signal
  ): Promise<{ ok: true }> {
    return this.http.delete(`/v1/apps/${seg(appId)}/security/${list}`, { body: { type, value }, signal });
  }
}
