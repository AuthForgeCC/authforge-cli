// Turns what Lemon Squeezy's API listed into AuthForge import files.
//
// The columns and every rule the import applies to them are AuthForge's
// (docs: guides/import-licenses, "Lemon Squeezy columns"). This file decides
// only what an exporter has to decide:
//
//   - a key with no activation limit (`null` or `0` there) is written as
//     `unlimited`, because an empty seats cell would mean one seat;
//   - a limit above 16 is written as the number it is: the import stores 16
//     and reports the change;
//   - a disabled key is written `disabled`, whatever its status says; every
//     other status is written as Lemon Squeezy's own word, which the import
//     reads on a line that carries Lemon Squeezy ids;
//   - an activation is written with its `identifier`, the id an app stored
//     when it activated, not with the object's numeric id;
//   - a license records at most 100 activations, so of more than that the 100
//     created last are written and the others are counted;
//   - the variant and the product and variant names are not on the key: they
//     come from the key's order item, and are left empty when the order item
//     is not listed or names another product.
//
// Nothing else is changed, shortened or left out here. A key the import cannot
// take is still written, so that the import's own check names it and says why.

import { formatNumber } from "../core/time.js";
import type { LemonClient, LemonInstance, LemonKey, LemonOrderItem } from "./client.js";

/** The header line, in the order of the import guide. */
export const LEMON_IMPORT_COLUMNS = [
  "key",
  "email",
  "expires",
  "seats",
  "status",
  "lemon_license_key_id",
  "lemon_store_id",
  "lemon_product_id",
  "lemon_variant_id",
  "lemon_order_id",
  "lemon_order_item_id",
  "lemon_customer_id",
  "lemon_product_name",
  "lemon_variant_name",
  "lemon_customer_name",
  "lemon_created_at",
  "lemon_instances"
] as const;

/** What one import request takes. */
export const IMPORT_MAX_ROWS = 5_000;
export const IMPORT_MAX_BYTES = 2 * 1024 * 1024;
/** Activations one license records. */
export const MAX_INSTANCES_PER_KEY = 100;
/** Seats one license can have. */
export const MAX_SEATS = 16;

/** How many were listed, against how many Lemon Squeezy said there are. */
export interface ListCount {
  /** `meta.page.total` of the last page. */
  reported: number;
  /** `meta.page.total` of the first page: the list changed while it was read when this is another number. */
  reportedAtStart: number;
  /** Distinct objects in the pages. */
  read: number;
  /** Objects that came twice: the list moved while it was read. */
  repeated: number;
}

export interface LemonStore {
  keys: LemonKey[];
  /** By license key id, in the order listed. */
  instances: Map<number, LemonInstance[]>;
  orderItems: Map<number, LemonOrderItem>;
  counts: {
    keys: ListCount;
    /** `null` when the activations were left out and their list was not read. */
    instances: (ListCount & { ofOtherKeys: number }) | null;
    orderItems: ListCount;
  };
}

function distinct<T extends { id: number }>(items: readonly T[]): { kept: T[]; repeated: number } {
  const seen = new Set<number>();
  const kept: T[] = [];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      kept.push(item);
    }
  }
  return { kept, repeated: items.length - kept.length };
}

/** Reads the three lists. Any answer that does not have the documented shape throws before this returns. */
export async function readLemonStore(
  client: LemonClient,
  filters: { storeId?: string; productId?: string },
  progress: (text: string) => void = () => undefined,
  options: { activations: boolean } = { activations: true }
): Promise<LemonStore> {
  const count = (read: number, total: number): string => `${formatNumber(read)} of ${formatNumber(total)}`;

  const keyList = await client.licenseKeys(filters, (read, total) =>
    progress(`Reading license keys from Lemon Squeezy (${count(read, total)})`)
  );
  const keys = distinct(keyList.items);

  const instances = new Map<number, LemonInstance[]>();
  let instanceCount: LemonStore["counts"]["instances"] = null;
  if (options.activations) {
    const instanceList = await client.licenseKeyInstances((read, total) =>
      progress(`Reading activations from Lemon Squeezy (${count(read, total)})`)
    );
    const allInstances = distinct(instanceList.items);
    const keyIds = new Set(keys.kept.map((key) => key.id));
    let ofOtherKeys = 0;
    for (const instance of allInstances.kept) {
      if (!keyIds.has(instance.licenseKeyId)) {
        ofOtherKeys += 1;
        continue;
      }
      const list = instances.get(instance.licenseKeyId) ?? [];
      list.push(instance);
      instances.set(instance.licenseKeyId, list);
    }
    instanceCount = {
      reported: instanceList.reported,
      reportedAtStart: instanceList.reportedAtStart,
      read: allInstances.kept.length,
      repeated: allInstances.repeated,
      ofOtherKeys
    };
  }

  const itemList = await client.orderItems(filters.productId ? { productId: filters.productId } : {}, (read, total) =>
    progress(`Reading order items from Lemon Squeezy (${count(read, total)})`)
  );
  const items = distinct(itemList.items);

  return {
    keys: keys.kept,
    instances,
    orderItems: new Map(items.kept.map((item) => [item.id, item])),
    counts: {
      keys: { reported: keyList.reported, reportedAtStart: keyList.reportedAtStart, read: keys.kept.length, repeated: keys.repeated },
      instances: instanceCount,
      orderItems: { reported: itemList.reported, reportedAtStart: itemList.reportedAtStart, read: items.kept.length, repeated: items.repeated }
    }
  };
}

/** One license key as a line of the import file, with what was decided on the way. */
export interface ExportRow {
  key: LemonKey;
  cells: string[];
  /** Activations Lemon Squeezy listed for the key. */
  instancesListed: number;
  /** Of those, how many the line carries. */
  instancesWritten: number;
  /** Why the line has no variant and no names, when it has none. */
  variant: "from_order_item" | "order_item_not_listed" | "order_item_of_other_product";
}

/** The status cell: Lemon Squeezy's word, except that the disabled flag wins. */
export function statusWord(key: LemonKey): string {
  return key.disabled ? "disabled" : key.status;
}

/** The seats cell. `null` and `0` are Lemon Squeezy's two spellings of no limit. */
export function seatsCell(limit: number | null): string {
  return limit === null || limit === 0 ? "unlimited" : String(limit);
}

/**
 * The activations a line carries: all of them, or the `MAX_INSTANCES_PER_KEY`
 * created last, in the order Lemon Squeezy listed them. Dates are compared as
 * text, which orders ISO 8601 date-times that share a form and a zone.
 */
export function instancesToWrite(listed: readonly LemonInstance[]): LemonInstance[] {
  if (listed.length <= MAX_INSTANCES_PER_KEY) {
    return [...listed];
  }
  const newestFirst = listed
    .map((instance, index) => ({ instance, index }))
    .sort((a, b) =>
      a.instance.createdAt === b.instance.createdAt
        ? b.index - a.index
        : a.instance.createdAt < b.instance.createdAt
          ? 1
          : -1
    );
  const keep = new Set(newestFirst.slice(0, MAX_INSTANCES_PER_KEY).map((entry) => entry.index));
  return listed.filter((_, index) => keep.has(index));
}

export function exportRows(store: LemonStore): ExportRow[] {
  return store.keys.map((key) => {
    const listed = store.instances.get(key.id) ?? [];
    const written = instancesToWrite(listed);
    const item = store.orderItems.get(key.orderItemId);
    const variant: ExportRow["variant"] =
      item === undefined ? "order_item_not_listed" : item.productId !== key.productId ? "order_item_of_other_product" : "from_order_item";
    const sold = variant === "from_order_item" ? item : undefined;
    const cells = [
      key.key,
      key.userEmail,
      key.expiresAt ?? "",
      seatsCell(key.activationLimit),
      statusWord(key),
      String(key.id),
      String(key.storeId),
      String(key.productId),
      sold ? String(sold.variantId) : "",
      String(key.orderId),
      String(key.orderItemId),
      String(key.customerId),
      sold ? sold.productName : "",
      sold ? sold.variantName : "",
      key.userName,
      key.createdAt,
      written.length === 0
        ? ""
        : JSON.stringify(written.map((instance) => ({ id: instance.identifier, name: instance.name, created_at: instance.createdAt })))
    ];
    return { key, cells, instancesListed: listed.length, instancesWritten: written.length, variant };
  });
}

/** One CSV cell: quoted only when it has to be. */
export function csvCell(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(cells: readonly string[]): string {
  return cells.map(csvCell).join(",");
}

/** A file's text: the header line and one line per row, each ending in a line feed. */
export function csvText(rows: readonly ExportRow[]): string {
  return [LEMON_IMPORT_COLUMNS.join(","), ...rows.map((row) => csvLine(row.cells))].join("\n") + "\n";
}

/**
 * Splits the rows into files one import request takes: at most `maxRows` rows
 * and `maxBytes` bytes each, in order.
 */
export function splitRows(
  rows: readonly ExportRow[],
  limits: { maxRows: number; maxBytes: number } = { maxRows: IMPORT_MAX_ROWS, maxBytes: IMPORT_MAX_BYTES }
): ExportRow[][] {
  const headerBytes = Buffer.byteLength(LEMON_IMPORT_COLUMNS.join(",")) + 1;
  const files: ExportRow[][] = [];
  let current: ExportRow[] = [];
  let bytes = headerBytes;
  for (const row of rows) {
    const rowBytes = Buffer.byteLength(csvLine(row.cells)) + 1;
    if (current.length > 0 && (current.length >= limits.maxRows || bytes + rowBytes > limits.maxBytes)) {
      files.push(current);
      current = [];
      bytes = headerBytes;
    }
    current.push(row);
    bytes += rowBytes;
  }
  if (current.length > 0) {
    files.push(current);
  }
  return files;
}

/** What Lemon Squeezy's API said about the keys that were read, for the seller to check against their own dashboard. */
export interface LemonTotals {
  licenseKeys: number;
  status: { inactive: number; active: number; expired: number; disabled: number };
  withExpiry: number;
  withoutExpiry: number;
  noActivationLimit: number;
  limitAboveMaxSeats: number;
  /** The sum of the keys' `instances_count`. */
  activationsCounted: number;
  /** Activations listed for those keys. */
  activationsListed: number;
  /** Keys whose `instances_count` is not the number of activations listed for them. 0 when the activations were not read. */
  keysWithOtherActivationCount: number;
  /** Activations not written because their key has more than a license records. */
  activationsNotWritten: number;
  keysWithMoreActivationsThanRecorded: number;
  keysWithoutOrderItem: number;
  keysWithOrderItemOfOtherProduct: number;
}

export function lemonTotals(rows: readonly ExportRow[], activationsRead = true): LemonTotals {
  const totals: LemonTotals = {
    licenseKeys: rows.length,
    status: { inactive: 0, active: 0, expired: 0, disabled: 0 },
    withExpiry: 0,
    withoutExpiry: 0,
    noActivationLimit: 0,
    limitAboveMaxSeats: 0,
    activationsCounted: 0,
    activationsListed: 0,
    keysWithOtherActivationCount: 0,
    activationsNotWritten: 0,
    keysWithMoreActivationsThanRecorded: 0,
    keysWithoutOrderItem: 0,
    keysWithOrderItemOfOtherProduct: 0
  };
  for (const row of rows) {
    const { key } = row;
    totals.status[key.disabled ? "disabled" : key.status] += 1;
    totals[key.expiresAt === null ? "withoutExpiry" : "withExpiry"] += 1;
    if (key.activationLimit === null || key.activationLimit === 0) {
      totals.noActivationLimit += 1;
    } else if (key.activationLimit > MAX_SEATS) {
      totals.limitAboveMaxSeats += 1;
    }
    totals.activationsCounted += key.instancesCount;
    totals.activationsListed += row.instancesListed;
    if (activationsRead && key.instancesCount !== row.instancesListed) {
      totals.keysWithOtherActivationCount += 1;
    }
    if (row.instancesWritten < row.instancesListed) {
      totals.keysWithMoreActivationsThanRecorded += 1;
      totals.activationsNotWritten += row.instancesListed - row.instancesWritten;
    }
    if (row.variant === "order_item_not_listed") {
      totals.keysWithoutOrderItem += 1;
    } else if (row.variant === "order_item_of_other_product") {
      totals.keysWithOrderItemOfOtherProduct += 1;
    }
  }
  return totals;
}
