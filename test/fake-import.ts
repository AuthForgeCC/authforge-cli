// The fake server's license import: the rules of the real one that the CLI
// depends on, for a file with or without Lemon Squeezy columns.
//
// The real rules are in the AuthForge backend (common/license-import.ts) and
// described in the docs (guides/import-licenses). The real importer itself is
// tested against the file the exporter must produce, in the backend's own
// tests; this copy exists so that the CLI's tests can look at what was stored.

import type { ImportChange, ImportLicensePreview, ImportResult, ImportRow, ImportTotals } from "../src/api/types.js";

export const FAKE_IMPORT_MAX_ROWS = 5_000;
export const FAKE_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_SEATS = 16;
const MAX_INSTANCES = 100;

const LEMON_COLUMNS: Record<string, string> = {
  lemon_license_key_id: "licenseKeyId",
  lemon_store_id: "storeId",
  lemon_product_id: "productId",
  lemon_variant_id: "variantId",
  lemon_order_id: "orderId",
  lemon_order_item_id: "orderItemId",
  lemon_customer_id: "customerId",
  lemon_product_name: "productName",
  lemon_variant_name: "variantName",
  lemon_customer_name: "customerName",
  lemon_created_at: "keyCreatedAt",
  lemon_instances: "instances"
};
const NUMBER_COLUMNS = ["lemon_license_key_id", "lemon_store_id", "lemon_product_id", "lemon_variant_id", "lemon_order_id", "lemon_order_item_id", "lemon_customer_id"];
const REQUIRED_COLUMNS = ["lemon_license_key_id", "lemon_store_id", "lemon_product_id"];
const OWN_COLUMNS = ["key", "email", "label", "expires", "seats", "status"];

export class ImportFileError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** RFC 4180: commas, quoted fields with doubled quotes, LF or CRLF. */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"' && field === "") {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      record.push(field);
      field = "";
      if (record.some((cell) => cell.trim() !== "")) {
        records.push(record);
      }
      record = [];
    } else {
      field += c;
    }
  }
  if (quoted) {
    throw new ImportFileError("import_bad_csv", "A quoted field is never closed.");
  }
  record.push(field);
  if (record.some((cell) => cell.trim() !== "")) {
    records.push(record);
  }
  return records;
}

/** A date-time with a zone, as a UTC timestamp with milliseconds; null when it is not one. */
function zoned(text: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    return null;
  }
  const at = Date.parse(text.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

interface Instance {
  id: string;
  name: string;
  createdAt: string;
}

interface Checked {
  license: ImportLicensePreview;
  notes: string[];
  changes: ImportChange[];
}

function checkRow(cell: (name: string) => string, now: Date): Checked | { reason: string; message: string } {
  const reject = (reason: string, message: string): { reason: string; message: string } => ({ reason, message });
  const key = cell("key");
  if (key === "") {
    return reject("key_missing", "No key on this line.");
  }
  if (key.length > 64) {
    return reject("key_too_long", "A key can be at most 64 characters.");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)) {
    return reject("key_characters", "A key can contain letters, digits, hyphens, underscores and dots, and must start with a letter or digit.");
  }
  if (key.length < 8) {
    return reject("key_too_short", "A key must be at least 8 characters.");
  }
  const rawEmail = cell("email");
  if (rawEmail !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
    return reject("invalid_email", "The email address is not valid.");
  }
  const rawExpires = cell("expires");
  let expiresAt: string | null = null;
  if (rawExpires !== "") {
    const at = Date.parse(rawExpires.replace(/(\.\d{3})\d+/, "$1"));
    if (Number.isNaN(at)) {
      return reject("invalid_expiry", "The expiry is not a date this import reads.");
    }
    expiresAt = new Date(at).toISOString();
  }
  const isLemon = Object.keys(LEMON_COLUMNS).some((column) => cell(column) !== "");
  const notes: string[] = [];
  const changes: ImportChange[] = [];

  const rawSeats = cell("seats");
  let maxHwidSlots = 1;
  let unlimited = false;
  if (rawSeats.toLowerCase() === "unlimited") {
    unlimited = true;
  } else if (/^\d{1,3}$/.test(rawSeats) && Number(rawSeats) >= 1 && Number(rawSeats) <= MAX_SEATS) {
    maxHwidSlots = Number(rawSeats);
  } else if (isLemon && /^\d{1,9}$/.test(rawSeats) && Number(rawSeats) > MAX_SEATS) {
    maxHwidSlots = MAX_SEATS;
    changes.push({ code: "seats_capped", column: "seats", before: rawSeats, after: String(MAX_SEATS) });
  } else if (rawSeats !== "") {
    return reject("invalid_seats", "Seats must be a whole number from 1 to 16, or the word unlimited.");
  }

  const expired = expiresAt !== null && Date.parse(expiresAt) < now.getTime();
  if (expired) {
    notes.push("already_expired");
  }
  const word = cell("status").toLowerCase();
  let status: "active" | "revoked" = "active";
  if (["revoked", "disabled", "suspended", "banned", "blocked"].includes(word)) {
    status = "revoked";
    notes.push("imported_revoked");
  } else if (word === "expired") {
    if (!expired) {
      return reject("expired_status_without_past_expiry", "The status says expired, and the expires column has no date in the past.");
    }
  } else if (word !== "" && !["active", "enabled", "valid"].includes(word) && !(isLemon && word === "inactive")) {
    return reject("invalid_status", "The status is not one this import reads.");
  }

  let origin: Record<string, unknown> | undefined;
  let hwidList: string[] = [];
  if (isLemon) {
    origin = { source: "lemon" };
    for (const column of REQUIRED_COLUMNS) {
      if (cell(column) === "") {
        return reject("invalid_lemon_origin", `The Lemon Squeezy columns of this line cannot be imported. ${column} is required.`);
      }
    }
    for (const [column, field] of Object.entries(LEMON_COLUMNS)) {
      const value = cell(column);
      if (value === "" || column === "lemon_instances") {
        continue;
      }
      if (NUMBER_COLUMNS.includes(column)) {
        if (!/^\d{1,15}$/.test(value)) {
          return reject("invalid_lemon_origin", `The Lemon Squeezy columns of this line cannot be imported. ${column} must be a whole number.`);
        }
        origin[field] = Number(value);
      } else if (column === "lemon_created_at") {
        const at = zoned(value);
        if (at === null) {
          return reject("invalid_lemon_origin", "The Lemon Squeezy columns of this line cannot be imported. lemon_created_at must be a date-time with a zone.");
        }
        origin[field] = at;
      } else {
        origin[field] = value;
      }
    }
    if (rawEmail !== "") {
      origin.customerEmail = rawEmail;
    }
    const instances: Instance[] = [];
    const rawInstances = cell("lemon_instances");
    if (rawInstances !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawInstances);
      } catch {
        parsed = null;
      }
      if (!Array.isArray(parsed)) {
        return reject("invalid_lemon_instances", "The lemon_instances column must hold a JSON list of the key's activations.");
      }
      if (parsed.length > MAX_INSTANCES) {
        return reject("invalid_lemon_origin", "The Lemon Squeezy columns of this line cannot be imported. lemon_instances must hold at most 100 instances.");
      }
      for (const [index, entry] of parsed.entries()) {
        const one = entry as Record<string, unknown>;
        const createdAt = typeof one?.created_at === "string" ? zoned(one.created_at) : null;
        const names = Object.keys(one ?? {}).sort().join(",");
        if (names !== "created_at,id,name" || typeof one.id !== "string" || typeof one.name !== "string" || createdAt === null) {
          return reject("invalid_lemon_origin", `The Lemon Squeezy columns of this line cannot be imported. lemon_instances, activation ${index + 1} is not valid.`);
        }
        instances.push({ id: one.id, name: one.name, createdAt });
      }
      if (instances.some((instance) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(instance.id))) {
        notes.push("lemon_instance_id_not_uuid");
      }
    }
    origin.instances = instances;
    if (instances.length > 0 && !unlimited) {
      // The most recently created get the seats; slots are bound oldest first.
      const oldestFirst = instances
        .map((instance, index) => ({ instance, index }))
        .sort((a, b) => Date.parse(a.instance.createdAt) - Date.parse(b.instance.createdAt) || a.index - b.index)
        .map((entry) => entry.instance);
      const seated = oldestFirst.slice(Math.max(0, oldestFirst.length - maxHwidSlots));
      hwidList = seated.map((instance) => `lsinst:${instance.id}`);
      if (seated.length < instances.length) {
        changes.push({
          code: "instances_without_seat",
          column: "lemon_instances",
          before: `${instances.length} ${instances.length === 1 ? "activation" : "activations"}`,
          after: `${seated.length} with a seat, ${instances.length - seated.length} without`
        });
      }
    }
  }

  const label = cell("label");
  return {
    notes,
    changes,
    license: {
      status,
      expiresAt,
      maxHwidSlots,
      ...(unlimited ? { unlimitedHwidSlots: true as const } : {}),
      hwidList,
      ...(label !== "" ? { label } : {}),
      ...(rawEmail !== "" ? { email: rawEmail.toLowerCase() } : {}),
      ...(origin ? { origin } : {})
    }
  };
}

function totalsOf(created: readonly Checked[]): ImportTotals {
  const totals: ImportTotals = {
    licenses: created.length,
    status: { active: 0, expired: 0, revoked: 0 },
    expiry: { withExpiry: 0, withoutExpiry: 0 },
    unlimitedSeats: 0,
    devicesBound: 0,
    lemon: { licenses: 0, instances: 0, instancesActive: 0, instancesWithoutSeat: 0 },
    changed: 0
  };
  for (const { license, notes, changes } of created) {
    totals.status[license.status === "revoked" ? "revoked" : notes.includes("already_expired") ? "expired" : "active"] += 1;
    totals.expiry[license.expiresAt === null ? "withoutExpiry" : "withExpiry"] += 1;
    totals.unlimitedSeats += license.unlimitedHwidSlots ? 1 : 0;
    totals.changed += changes.length > 0 ? 1 : 0;
    if (license.origin) {
      const instances = (license.origin.instances as Instance[]).length;
      const active = license.unlimitedHwidSlots ? instances : license.hwidList.length;
      totals.lemon.licenses += 1;
      totals.lemon.instances += instances;
      totals.lemon.instancesActive += active;
      totals.lemon.instancesWithoutSeat += instances - active;
    }
  }
  return totals;
}

export interface FakeImportInput {
  csv: string;
  dryRun: boolean;
  now: Date;
  importId: string | undefined;
  /** The app a key is in, for every key the server holds. */
  ownerOf: (key: string) => "this_app" | "elsewhere" | null;
  dailyRemaining: number;
  dailyCap: number;
}

export interface FakeImportOutput {
  result: ImportResult;
  /** What a real run stores, by key. Empty for a dry run. */
  created: { key: string; license: ImportLicensePreview }[];
}

export function fakeImport(input: FakeImportInput): FakeImportOutput {
  if (Buffer.byteLength(input.csv) > FAKE_IMPORT_MAX_BYTES) {
    throw new ImportFileError("import_too_large", "The file is larger than 2 MB. Split it into smaller files and import them one after another.");
  }
  const records = parseCsv(input.csv);
  const header = (records.shift() ?? []).map((name) => name.trim());
  if (!header.includes("key")) {
    throw new ImportFileError("import_no_key_column", 'The first line of the file must name its columns, and one of them must be "key".');
  }
  if (records.length === 0) {
    throw new ImportFileError("import_empty", "The file has a header line and no rows under it.");
  }
  if (records.length > FAKE_IMPORT_MAX_ROWS) {
    throw new ImportFileError("import_too_many_rows", "The file has more than 5,000 rows. Split it into smaller files.");
  }
  const known = [...OWN_COLUMNS, ...Object.keys(LEMON_COLUMNS)];
  const seen = new Set<string>();
  const checked: Checked[] = [];
  const created: FakeImportOutput["created"] = [];
  const rows: ImportRow[] = records.map((cells, index) => {
    const cell = (name: string): string => (header.includes(name) ? (cells[header.indexOf(name)] ?? "").trim() : "");
    const line = index + 2;
    const key = cell("key").slice(0, 80);
    const check = checkRow(cell, input.now);
    if ("reason" in check) {
      return { line, key, outcome: "rejected", reason: check.reason, message: check.message };
    }
    if (seen.has(key)) {
      return { line, key, outcome: "rejected", reason: "duplicate_in_file", message: "The same key appears earlier in the file." };
    }
    seen.add(key);
    const owner = input.ownerOf(key);
    if (owner === "this_app") {
      return { line, key, outcome: "skipped", reason: "already_in_app", message: "This app already has this key. It was left as it is." };
    }
    if (owner === "elsewhere") {
      return { line, key, outcome: "rejected", reason: "key_in_use", message: "This key already exists on AuthForge outside this app, so it cannot be imported here." };
    }
    checked.push(check);
    if (!input.dryRun) {
      created.push({ key, license: check.license });
    }
    const said = [
      ...check.notes.map((note) => `Note: ${note}.`),
      ...check.changes.map((change) => `${change.column}: the file says ${change.before}, stored ${change.after}.`)
    ].join(" ");
    return {
      line,
      key,
      outcome: "created",
      ...(said !== "" ? { message: said } : {}),
      ...(check.notes.length > 0 ? { notes: check.notes } : {}),
      ...(check.changes.length > 0 ? { changes: check.changes } : {}),
      ...(input.dryRun ? { license: check.license } : {})
    };
  });
  const count = (outcome: string): number => rows.filter((row) => row.outcome === outcome).length;
  const summary = { rows: rows.length, created: count("created"), skipped: count("skipped"), rejected: count("rejected"), failed: 0 };
  return {
    created,
    result: {
      dryRun: input.dryRun,
      ...(input.importId ? { importId: input.importId } : {}),
      summary,
      totals: totalsOf(checked),
      columns: Object.fromEntries(header.filter((name) => known.includes(name)).map((name) => [name, name])),
      variableColumns: [],
      ignoredColumns: header.filter((name) => name !== "" && !known.includes(name)),
      rows,
      limits: {
        maxRows: FAKE_IMPORT_MAX_ROWS,
        dailyCap: input.dailyCap,
        dailyRemaining: input.dryRun ? input.dailyRemaining : input.dailyRemaining - summary.created
      },
      ...(input.dryRun ? { withinDailyLimit: summary.created <= input.dailyRemaining } : {})
    }
  };
}
