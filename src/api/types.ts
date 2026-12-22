// Shapes of the Developer API, as the CLI uses them. Fields the API may add
// later are ignored; fields marked optional are absent on some rows.

export interface KeyInfo {
  key: {
    prefix: string | null;
    name: string | null;
    client: string | null;
    scopes: string[];
    createdAt: string | null;
    expiresAt: string | null;
  };
  /** Only when the key holds `read:account`. */
  account?: { email: string | null };
}

export interface AccountSummary {
  creditBalance: number;
  creditsUsedToday: number;
  avgDailyBurn7d: number;
  runwayDays: number | null;
  autoRefillEnabled: boolean;
}

export interface AppSummary {
  appId: string;
  name: string;
  paused: boolean;
  createdAt: string | null;
}

/** The app's kill switch: the seller has switched the app off for its users. */
export interface KillSwitch {
  on: boolean;
  /** When it was switched on; null while it is off. */
  since: string | null;
  /** The seller's text for the app's users, sent with the refusal. */
  message: string | null;
}

/**
 * Whether a validation from the app's software must carry the app secret:
 * `secret` (it must) or `key` (the license key is enough). Absent from a
 * server that predates the setting, which means `secret`.
 */
export type ClientAuth = "secret" | "key";

export interface AppDetail extends AppSummary {
  pausedAt: string | null;
  pauseReason: string | null;
  /** Absent from a server that predates the kill switch. */
  killSwitch?: KillSwitch;
  clientAuth?: ClientAuth;
  signingKeyId: string | null;
  signingPublicKey: string | null;
  maxCreditsPerHour: number | null;
  maxCreditsPerDay: number | null;
  offlineSelfServe: { enabled: boolean };
  hasWebhooks: boolean;
  isDemoApp: boolean;
}

export interface CreatedApp extends AppSummary {
  signingKeyId: string;
  signingPublicKey: string;
  clientAuth?: ClientAuth;
  /** Shown once: the API never returns it again. */
  appSecret: string;
  shownOnce: true;
}

/**
 * Whether the app's software must send the app secret. Only an explicit `key`
 * says it need not: an absent or unknown value is the older, stricter rule.
 */
export function appSecretRequired(app: unknown): boolean {
  return !(app !== null && typeof app === "object" && (app as Record<string, unknown>).clientAuth === "key");
}

/** The app's setting as the API means it: an absent or unknown value is `secret`. */
export function clientAuthIn(app: unknown): ClientAuth {
  return appSecretRequired(app) ? "secret" : "key";
}

/** The first SDK release whose client can leave the app secret out. */
export const SDK_WITHOUT_SECRET_VERSION = "3.1.0";

export interface UsageTotals {
  totalAuths: number;
  successCount: number;
  failureCount: number;
  uniqueHwids: number;
}

export interface AppStats extends UsageTotals {
  appId: string;
  period: "24h" | "7d";
}

export interface ProblemGroup {
  licenseKey: string;
  result: string;
  count: number;
  lastSeen: string;
  lastHwid: string | null;
  line: string;
}

export type VariableValue = string | number | boolean;
export type Variables = Record<string, VariableValue>;

export interface License {
  licenseKey: string;
  appId: string;
  /** Stored status. `expired` is derived from `expiresAt`; see `effectiveStatus`. */
  status: string;
  expiresAt: string | null;
  maxHwidSlots?: number;
  unlimitedHwidSlots?: boolean;
  hwid?: string | null;
  hwidList?: string[];
  createdAt?: string;
  label?: string | null;
  email?: string;
  variables?: Variables;
  importId?: string;
  offlineMachineCount?: number;
  [extra: string]: unknown;
}

export interface LicensePage {
  licenses: License[];
  cursor: string | null;
}

export interface CreateLicensesInput {
  appId: string;
  quantity?: number;
  expiresAt?: string | null;
  maxHwidSlots?: number;
  unlimitedHwidSlots?: boolean;
  label?: string;
  email?: string;
}

export interface CreatedLicenses {
  licenses: License[];
  idempotentReplay?: boolean;
}

export type LicenseAction =
  | { action: "revoke" }
  | { action: "activate" }
  | { action: "reset-hwid" }
  | { action: "sign-out" }
  | { action: "extend"; expiresAt: string }
  | { action: "set-hwid-slots"; maxHwidSlots: number };

export interface LogRow {
  timestamp: string;
  licenseKey: string | null;
  hwid: string | null;
  ip: string | null;
  result: string | null;
  source: string | null;
  detail: string | null;
  sdk: string | null;
  /** Events this row stands for (sampled heartbeats); 1 otherwise. */
  count?: number;
  [extra: string]: unknown;
}

export interface LogTailPage {
  logs: LogRow[];
  cursor: string;
  hasMore: boolean;
  settledUntil: string;
}

export interface LogSearchPage {
  logs: LogRow[];
  cursor: string | null;
}

export interface Webhook {
  webhookId: string;
  appId: string;
  url: string;
  events: string[];
  enabled: boolean;
  format: "raw" | "discord";
  createdAt: string;
  lastDeliveryAt: string | null;
  lastDeliveryStatus: number | null;
  /** Absent on the answer to a create. */
  deliveryState?: "healthy" | "failing" | "holding";
  failingSince?: string;
  failedAttempts?: number;
  disabledAt?: string;
  disabledReason?: string;
  /** Only on the answer to a create. */
  secret?: string;
  [extra: string]: unknown;
}

export interface WebhookTestResult {
  status: number;
  ok: boolean;
  error?: string;
}

export interface Delivery {
  id: string;
  eventId: string;
  event: string;
  eventTimestamp: string;
  status: "delivered" | "retrying" | "waiting" | "failed";
  attempts: number;
  createdAt: string;
  lastAttemptAt: string | null;
  statusCode: number | null;
  durationMs: number | null;
  error: string | null;
  responseBody: string | null;
  nextAttemptAt: string | null;
  replayedAt: string | null;
  payload: string | null;
}

export interface DeliveryPage {
  deliveries: Delivery[];
  cursor: string | null;
}

export interface RangeReplayResult {
  queued: number;
  truncated: boolean;
  nextFrom: string | null;
}

export interface SecurityLists {
  hwidBlacklist: string[];
  hwidWhitelist: string[];
  ipBlacklist: string[];
  ipWhitelist: string[];
}

export interface OfflineMintRecord {
  jti: string;
  licenseKey: string;
  appId: string;
  issuedAt: string;
  expiresAt: string | null;
  hwidPolicy: { mode: "bound"; hwids: string[] } | { mode: "any" };
  kid: string;
  fileSha256: string;
  source: string;
  version: number;
  creditsCharged: number;
  [extra: string]: unknown;
}

export interface OfflineMintResult {
  file: string;
  fileName: string;
  meta: OfflineMintRecord & { idempotentReplay: boolean; historyRecorded: boolean };
  warnings?: string[];
}

export interface OfflineMintInput {
  expiresAt: string | null;
  hwidMode: "bound" | "any";
  hwids?: string[];
  allowUnbound?: boolean;
}

export interface OfflineHistory {
  files: OfflineMintRecord[];
  truncated: boolean;
  limit: number;
}

export interface OfflineMachine {
  hwidHash: string;
  hwid: string;
  jti: string;
  kid: string;
  activatedAt: string;
  updatedAt: string;
}

export interface OfflineMachines {
  machines: OfflineMachine[];
  used: number;
  limit: number | null;
}

/** One thing a created row stores differently from what its line said. */
export interface ImportChange {
  code: string;
  /** The column of the file it is about. */
  column: string;
  before: string;
  after: string;
}

/** A license as the import stores it: every field the file decides. */
export interface ImportLicensePreview {
  status: "active" | "revoked";
  expiresAt: string | null;
  maxHwidSlots: number;
  unlimitedHwidSlots?: true;
  /** Device IDs and, for a Lemon Squeezy key, one `lsinst:<instance id>` entry per activation that holds a seat. */
  hwidList: string[];
  label?: string;
  email?: string;
  variables?: Variables;
  /** The Lemon Squeezy record of an imported Lemon Squeezy key. */
  origin?: Record<string, unknown>;
}

/** Counts over the rows that were created, or in a dry run would be. */
export interface ImportTotals {
  licenses: number;
  /** What a validation would answer today. The three add up to `licenses`. */
  status: { active: number; expired: number; revoked: number };
  expiry: { withExpiry: number; withoutExpiry: number };
  unlimitedSeats: number;
  devicesBound: number;
  lemon: { licenses: number; instances: number; instancesActive: number; instancesWithoutSeat: number };
  /** Rows with at least one entry in `changes`. */
  changed: number;
}

export interface ImportRow {
  line: number;
  key: string;
  outcome: "created" | "skipped" | "rejected" | "failed";
  reason?: string;
  message?: string;
  notes?: string[];
  changes?: ImportChange[];
  /** Dry run only, on a row that would be created: the license as the real run stores it. */
  license?: ImportLicensePreview;
}

export interface ImportResult {
  dryRun: boolean;
  importId?: string;
  summary: { rows: number; created: number; skipped: number; rejected: number; failed: number };
  /** Absent from an API that predates the import preview. */
  totals?: ImportTotals;
  columns: Record<string, string>;
  variableColumns: { column: string; name: string; type: string }[];
  ignoredColumns: string[];
  rows: ImportRow[];
  limits: { maxRows: number; dailyCap: number; dailyRemaining: number };
  withinDailyLimit?: boolean;
}

export interface RemoveImportResult {
  importId: string;
  removed: number;
  failed: number;
  more: boolean;
}

export interface Glance {
  schemaVersion: number;
  generatedAt: string;
  key: { prefix: string | null; scopes: string[]; expiresAt: string | null };
  account?: AccountSummary & { line: string };
  apps?: {
    appId: string;
    name: string;
    paused: boolean;
    stats24h: UsageTotals;
    problemCount: number | null;
    actions: string[];
  }[];
}

/** `GET /v1/export` without a section: what an export is made of. No data. */
export interface ExportIndex {
  /** The name of the file format, `authforge-account-export-v1`. */
  format: string;
  /** Every section, in the order the file holds them. */
  sections: string[];
  /** The sections that can be read for one app. */
  appSections?: string[];
  /** What an export does not hold, as sentences for the reader of the file. */
  notIncluded?: string[];
  csv?: { section: string; columns: string[] };
}

/** One page of one section. A page can be empty and still have a cursor. */
export interface ExportPage {
  section: string;
  items: unknown[];
  cursor: string | null;
}

export interface ExportCsvWarning {
  licenseKey: string;
  /** `device_id_not_carried`, `key_not_importable`, `status_not_carried`, `expiry_not_carried`, or a code a later API adds. */
  code: string;
  count: number;
}

/** One page of an app's licenses as CSV text. The header line is in the first page only. */
export interface ExportCsvPage {
  section: string;
  appId: string;
  columns: string[];
  csv: string;
  rows: number;
  warnings: ExportCsvWarning[];
  cursor: string | null;
}

/**
 * The status a license behaves as. Nothing rewrites the stored `status` when a
 * license passes its expiry, so an `active` row can be expired in effect.
 */
export function effectiveStatus(license: Pick<License, "status" | "expiresAt">, now: Date): string {
  if (license.status === "revoked") {
    return "revoked";
  }
  if (typeof license.expiresAt === "string") {
    const at = Date.parse(license.expiresAt);
    if (!Number.isNaN(at) && at <= now.getTime()) {
      return "expired";
    }
  }
  return license.status === "active" ? "active" : String(license.status);
}

/** Device IDs bound to a license, newest binding last. */
export function boundDevices(license: License): string[] {
  if (Array.isArray(license.hwidList) && license.hwidList.length > 0) {
    return license.hwidList.filter((hwid): hwid is string => typeof hwid === "string");
  }
  return typeof license.hwid === "string" && license.hwid.trim() !== "" ? [license.hwid] : [];
}
