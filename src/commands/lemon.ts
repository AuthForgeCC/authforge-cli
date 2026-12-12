// `authforge licenses import-lemon` (beta): reads a Lemon Squeezy store's
// license keys and activations and imports them into an app.
//
// The order is fixed, and nothing in it can be skipped:
//   1. read the store from Lemon Squeezy (any answer of an undocumented shape stops here);
//   2. ask AuthForge to check the import files, which writes nothing;
//   3. show the preview: Lemon Squeezy's counts beside what would be stored;
//   4. import only after that preview was confirmed, with the same text that was checked.
//
// The Lemon Squeezy API key lives in one variable of step 1. It is read from
// LEMON_API_KEY or typed at a prompt that does not echo, given to the client
// that calls api.lemonsqueezy.com, and used for nothing else: it is not a flag
// (flags end up in shell history), not written to the settings file, the
// credential store, the preview file or any output, and not sent to AuthForge.

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ApiError } from "../api/client.js";
import type { Api } from "../api/endpoints.js";
import type { ImportResult, ImportRow, ImportTotals } from "../api/types.js";
import { appLabel, type CommandContext, type Handler } from "../core/command.js";
import { CancelledError, CliError, Exit, UsageError } from "../core/errors.js";
import { printDone, renderTable, type Column } from "../core/output.js";
import { askSecret, confirm } from "../core/prompt.js";
import type { Style } from "../core/style.js";
import { formatNumber, plural } from "../core/time.js";
import { LemonClient } from "../lemon/client.js";
import {
  csvText,
  exportRows,
  LEMON_IMPORT_COLUMNS,
  lemonTotals,
  MAX_INSTANCES_PER_KEY,
  MAX_SEATS,
  readLemonStore,
  splitRows,
  type ExportRow,
  type ListCount,
  type LemonStore,
  type LemonTotals
} from "../lemon/export.js";

/** How many lines of one kind the terminal lists; the preview file has them all. */
const LINES_SHOWN = 50;
/** Extra waits when AuthForge's limit of import requests a minute is reached. */
const MAX_IMPORT_WAITS = 6;

/** One import request: its rows, its text, and what AuthForge's check said about it. */
interface CheckedFile {
  rows: ExportRow[];
  csv: string;
  check: ImportResult & { totals: ImportTotals };
}

/** The Lemon Squeezy API key, from the environment or a prompt. Never from the command line. */
async function lemonApiKey(ctx: CommandContext): Promise<string> {
  const { io, services } = ctx;
  let key = services.env.LEMON_API_KEY?.trim() ?? "";
  if (key === "") {
    if (!io.canPrompt) {
      throw new UsageError("The Lemon Squeezy API key is missing.", {
        hint: "Set LEMON_API_KEY for this command, or run it in a terminal to be asked for the key.\nIt is used to read your store and is not stored anywhere.",
        commandPath: [...ctx.def.path]
      });
    }
    key = await askSecret(io, `${io.err.yellow("?")} Lemon Squeezy API key ${io.err.dim("(not shown, not stored)")}: `);
    if (key === "") {
      throw new CancelledError("No key entered. Nothing was read.");
    }
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new UsageError("That is not a Lemon Squeezy API key: it has a space or a character a key cannot have.", {
      commandPath: [...ctx.def.path]
    });
  }
  return key;
}

function idFlag(ctx: CommandContext, name: string): string | undefined {
  const value = ctx.flags.str(name)?.trim();
  if (value !== undefined && !/^\d{1,15}$/.test(value)) {
    throw new UsageError(`--${name}: "${value}" is not a Lemon Squeezy ID. It is a number, shown in the address of the page in Lemon Squeezy.`, {
      commandPath: [...ctx.def.path]
    });
  }
  return value;
}

/** `lemon-squeezy-preview-20261212-153000.json` */
export function defaultPreviewName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `lemon-squeezy-preview-${stamp}.json`;
}

function addTotals(sum: ImportTotals, more: ImportTotals): ImportTotals {
  return {
    licenses: sum.licenses + more.licenses,
    status: {
      active: sum.status.active + more.status.active,
      expired: sum.status.expired + more.status.expired,
      revoked: sum.status.revoked + more.status.revoked
    },
    expiry: {
      withExpiry: sum.expiry.withExpiry + more.expiry.withExpiry,
      withoutExpiry: sum.expiry.withoutExpiry + more.expiry.withoutExpiry
    },
    unlimitedSeats: sum.unlimitedSeats + more.unlimitedSeats,
    devicesBound: sum.devicesBound + more.devicesBound,
    lemon: {
      licenses: sum.lemon.licenses + more.lemon.licenses,
      instances: sum.lemon.instances + more.lemon.instances,
      instancesActive: sum.lemon.instancesActive + more.lemon.instancesActive,
      instancesWithoutSeat: sum.lemon.instancesWithoutSeat + more.lemon.instancesWithoutSeat
    },
    changed: sum.changed + more.changed
  };
}

const NO_TOTALS: ImportTotals = {
  licenses: 0,
  status: { active: 0, expired: 0, revoked: 0 },
  expiry: { withExpiry: 0, withoutExpiry: 0 },
  unlimitedSeats: 0,
  devicesBound: 0,
  lemon: { licenses: 0, instances: 0, instancesActive: 0, instancesWithoutSeat: 0 },
  changed: 0
};

type Summary = ImportResult["summary"];

function addSummary(sum: Summary, more: Summary): Summary {
  return {
    rows: sum.rows + more.rows,
    created: sum.created + more.created,
    skipped: sum.skipped + more.skipped,
    rejected: sum.rejected + more.rejected,
    failed: sum.failed + more.failed
  };
}

/**
 * One import request, sitting out AuthForge's limit of import requests a
 * minute: a store of several files needs a check and an import for each.
 */
async function importRequest(ctx: CommandContext, api: Api, appId: string, csv: string, dryRun: boolean): Promise<ImportResult> {
  for (let waits = 0; ; waits++) {
    try {
      return await api.importLicenses(appId, csv, dryRun, ctx.signal);
    } catch (error) {
      // A refused request did nothing, so it is safe to send again.
      if (!(error instanceof ApiError) || error.status !== 429 || error.code !== "rate_limited" || waits >= MAX_IMPORT_WAITS) {
        throw error;
      }
      const seconds = Math.min(error.retryAfter ?? 60, 300);
      ctx.services.notify(`AuthForge takes 10 import requests a minute; waiting ${seconds} s before the next one.`);
      await ctx.services.sleep(seconds * 1_000, ctx.signal);
    }
  }
}

/** A check that came back without the preview, or that did not read a Lemon Squeezy column: the API is older than this command. */
function checkedByThisApi(result: ImportResult): result is ImportResult & { totals: ImportTotals } {
  const ignored = result.ignoredColumns.map((column) => column.trim().toLowerCase());
  const unread = LEMON_IMPORT_COLUMNS.filter((column) => ignored.includes(column));
  if (result.totals === undefined || unread.length > 0) {
    throw new CliError({
      code: "import_lemon_unsupported",
      message:
        unread.length > 0
          ? `The AuthForge API did not read these columns: ${unread.join(", ")}.`
          : "The AuthForge API answered the check without a preview.",
      hint: "Nothing was written. This command needs the import that reads Lemon Squeezy columns.\nIf AUTHFORGE_API_URL is set, check where it points."
    });
  }
  return true;
}

/**
 * Has AuthForge check every file, which writes nothing. A file whose preview
 * is too large for one answer is split in two and checked again.
 */
async function checkFiles(
  ctx: CommandContext,
  api: Api,
  appId: string,
  files: ExportRow[][],
  progress: (text: string) => void
): Promise<CheckedFile[]> {
  const pending = [...files];
  const checked: CheckedFile[] = [];
  while (pending.length > 0) {
    const rows = pending.shift() as ExportRow[];
    progress(`Checking with AuthForge (file ${checked.length + 1} of ${checked.length + 1 + pending.length})`);
    const csv = csvText(rows);
    let check: ImportResult;
    try {
      check = await importRequest(ctx, api, appId, csv, true);
    } catch (error) {
      if (error instanceof ApiError && error.code === "import_preview_too_large" && rows.length > 1) {
        const half = Math.ceil(rows.length / 2);
        pending.unshift(rows.slice(0, half), rows.slice(half));
        continue;
      }
      throw error;
    }
    if (checkedByThisApi(check)) {
      if (check.rows.length !== rows.length) {
        throw new CliError({
          code: "bad_response",
          message: `AuthForge's check answered ${formatNumber(check.rows.length)} lines for a file of ${formatNumber(rows.length)}.`,
          hint: "Nothing was written.",
          exitCode: Exit.unavailable
        });
      }
      checked.push({ rows, csv, check });
    }
  }
  return checked;
}

/** What has to be read before confirming. `countsDiffer` marks a read that may be incomplete. */
function thingsToCheck(store: LemonStore, lemon: LemonTotals): { lines: string[]; countsDiffer: boolean } {
  const activationsLeftOut = store.counts.instances === null;
  const lines: string[] = [];
  let countsDiffer = false;
  const { keys, instances, orderItems } = store.counts;
  // A list is read page by page. When something is added or removed meanwhile, an
  // object can slip between two pages: the pages then hold another number than
  // Lemon Squeezy reported, hold one twice, or the reported number itself moved.
  const moved = (count: ListCount, one: string, many: string): void => {
    if (count.read === count.reported && count.repeated === 0 && count.reportedAtStart === count.reported) {
      return;
    }
    countsDiffer = true;
    lines.push(
      `Lemon Squeezy reported ${formatNumber(count.reported)} ${count.reported === 1 ? one : many}` +
        `${count.reportedAtStart !== count.reported ? ` (${formatNumber(count.reportedAtStart)} when the reading began)` : ""}` +
        ` and its pages held ${formatNumber(count.read)}` +
        `${count.repeated > 0 ? `, ${formatNumber(count.repeated)} of them twice` : ""}. ` +
        `The list changed while it was read, so ${one === "order item" ? "a variant" : `${/^[aeiou]/.test(one) ? "an" : "a"} ${one}`} may be missing. Run the command again.`
    );
  };
  moved(keys, "license key", "license keys");
  if (instances !== null) {
    moved(instances, "activation", "activations");
  } else if (lemon.activationsCounted > 0) {
    lines.push(
      `${plural(lemon.activationsCounted, "activation")} ${lemon.activationsCounted === 1 ? "is" : "are"} left out (--no-activations). ` +
        "Every seat is free after the import, and an app that calls activate and validate as it did at Lemon Squeezy has to activate again."
    );
  }
  moved(orderItems, "order item", "order items");
  if (!activationsLeftOut && lemon.keysWithOtherActivationCount > 0) {
    countsDiffer = true;
    lines.push(
      `${plural(lemon.keysWithOtherActivationCount, "key")} ${lemon.keysWithOtherActivationCount === 1 ? "has" : "have"} another number of activations listed than Lemon Squeezy counts for ` +
        `${lemon.keysWithOtherActivationCount === 1 ? "it" : "them"} (${formatNumber(lemon.activationsCounted)} counted on the keys, ${formatNumber(lemon.activationsListed)} listed). ` +
        "Devices were activated or deactivated while the store was read. What was listed is what is imported."
    );
  }
  if (lemon.keysWithMoreActivationsThanRecorded > 0) {
    lines.push(
      `${plural(lemon.keysWithMoreActivationsThanRecorded, "key")} ${lemon.keysWithMoreActivationsThanRecorded === 1 ? "has" : "have"} more than ${MAX_INSTANCES_PER_KEY} activations. ` +
        `A license records ${MAX_INSTANCES_PER_KEY}: the ${MAX_INSTANCES_PER_KEY} created last are imported and ${formatNumber(lemon.activationsNotWritten)} ${lemon.activationsNotWritten === 1 ? "is" : "are"} not. ` +
        "An app that holds one of those has to activate again."
    );
  }
  const noVariant = lemon.keysWithoutOrderItem + lemon.keysWithOrderItemOfOtherProduct;
  if (noVariant > 0) {
    lines.push(
      `${plural(noVariant, "key")} ${noVariant === 1 ? "is" : "are"} imported without a variant and without product and variant names: ` +
        `${lemon.keysWithoutOrderItem > 0 ? `${formatNumber(lemon.keysWithoutOrderItem)} whose order item Lemon Squeezy did not list` : ""}` +
        `${lemon.keysWithoutOrderItem > 0 && lemon.keysWithOrderItemOfOtherProduct > 0 ? ", " : ""}` +
        `${lemon.keysWithOrderItemOfOtherProduct > 0 ? `${formatNumber(lemon.keysWithOrderItemOfOtherProduct)} whose order item names another product` : ""}. ` +
        "An app that compares the variant ID in a reply gets none for these keys."
    );
  }
  return { lines, countsDiffer };
}

interface ComparisonRow {
  what: string;
  lemon: number | null;
  authforge: number | null;
  note: string;
}

function comparison(
  store: LemonStore,
  lemon: LemonTotals,
  summary: Summary,
  totals: ImportTotals,
  capped: number,
  /** Activations of keys that are left out or already here. */
  activationsOfOtherRows: number
): ComparisonRow[] {
  const out = [
    summary.rejected > 0 ? `${formatNumber(summary.rejected)} left out` : "",
    summary.skipped > 0 ? `${formatNumber(summary.skipped)} already here` : ""
  ].filter(Boolean);
  const activations = [
    store.counts.instances === null && lemon.activationsCounted > 0 ? "left out (--no-activations)" : "",
    lemon.activationsNotWritten > 0 ? `${formatNumber(lemon.activationsNotWritten)} over ${MAX_INSTANCES_PER_KEY} on a key` : "",
    activationsOfOtherRows > 0 ? `${formatNumber(activationsOfOtherRows)} on keys not imported` : ""
  ].filter(Boolean);
  return [
    { what: "License keys", lemon: store.counts.keys.reported, authforge: totals.licenses, note: out.join(", ") },
    { what: "  active, or not activated yet", lemon: lemon.status.active + lemon.status.inactive, authforge: totals.status.active, note: "" },
    { what: "  expired", lemon: lemon.status.expired, authforge: totals.status.expired, note: "" },
    { what: "  disabled", lemon: lemon.status.disabled, authforge: totals.status.revoked, note: totals.status.revoked > 0 ? "imported revoked" : "" },
    { what: "With an expiry date", lemon: lemon.withExpiry, authforge: totals.expiry.withExpiry, note: "" },
    { what: "Without an activation limit", lemon: lemon.noActivationLimit, authforge: totals.unlimitedSeats, note: totals.unlimitedSeats > 0 ? "unlimited seats (permanent)" : "" },
    { what: `Activation limit above ${MAX_SEATS}`, lemon: lemon.limitAboveMaxSeats, authforge: capped, note: capped > 0 ? `imported with ${MAX_SEATS} seats` : "" },
    { what: "Activations", lemon: lemon.activationsCounted, authforge: totals.lemon.instances, note: activations.join(", ") },
    { what: "  that keep working", lemon: null, authforge: totals.lemon.instancesActive, note: "" },
    {
      what: "  recorded without a seat",
      lemon: null,
      authforge: totals.lemon.instancesWithoutSeat,
      note: totals.lemon.instancesWithoutSeat > 0 ? "more activations than seats" : ""
    }
  ];
}

interface LineToRead {
  key: string;
  what: string;
  why: string;
}

/** Notes that the totals already count, and that would otherwise list every expired or disabled key. */
const COUNTED_NOTES: readonly string[] = ["already_expired", "imported_revoked"];

function lineToRead(row: ExportRow, result: ImportRow): LineToRead | null {
  const key = row.key.key;
  const trimmed =
    row.instancesWritten < row.instancesListed
      ? `Lemon Squeezy lists ${formatNumber(row.instancesListed)} activations; the ${formatNumber(row.instancesWritten)} created last are imported. `
      : "";
  switch (result.outcome) {
    case "rejected":
      return { key, what: "left out", why: result.message ?? result.reason ?? "" };
    case "skipped":
      return { key, what: "already here", why: result.message ?? result.reason ?? "" };
    case "failed":
      return { key, what: "not written", why: result.message ?? result.reason ?? "" };
    default: {
      const noted = (result.notes ?? []).some((note) => !COUNTED_NOTES.includes(note));
      if ((result.changes ?? []).length > 0 || noted || trimmed !== "") {
        return { key, what: (result.changes ?? []).length > 0 || trimmed !== "" ? "changed" : "note", why: `${trimmed}${result.message ?? ""}`.trim() };
      }
      return null;
    }
  }
}

/**
 * Where the preview is written: stdout, or with --json stderr, so that stdout
 * stays one JSON document and the preview is still on screen before anything
 * is asked or written.
 */
interface Screen {
  line: (text?: string) => void;
  style: Style;
  table: <Row>(rows: readonly Row[], columns: readonly Column<Row>[]) => void;
}

function screen(ctx: CommandContext): Screen {
  const { io } = ctx;
  const style = io.json ? io.err : io.out;
  const line = (text = ""): void => (io.json ? io.error(text) : io.print(text));
  // Fitted to a terminal's width; in a pipe or a log nothing is shortened.
  const fitted = io.json ? io.stderrIsTTY : io.stdoutIsTTY;
  return {
    line,
    style,
    table: (rows, columns) => {
      for (const text of renderTable(rows, columns, { columns: fitted ? io.columns : Number.MAX_SAFE_INTEGER, style })) {
        line(text);
      }
    }
  };
}

function showLines(to: Screen, title: string, lines: readonly LineToRead[]): void {
  if (lines.length === 0) {
    return;
  }
  to.line("");
  to.line(to.style.bold(`${title} (${formatNumber(lines.length)})`));
  const columns: Column<LineToRead>[] = [
    { header: "Key", value: (line) => line.key, middle: true, shrink: true, minWidth: 13 },
    { header: "Why", value: (line) => line.why, shrink: true, minWidth: 24 }
  ];
  to.table(lines.slice(0, LINES_SHOWN), columns);
  if (lines.length > LINES_SHOWN) {
    to.line(to.style.dim(`…and ${formatNumber(lines.length - LINES_SHOWN)} more. --dry-run writes every line to a file.`));
  }
}

export const importLemon: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const path = [...ctx.def.path];
  const dryRun = flags.bool("dry-run");
  const activations = !flags.negated("activations");
  const storeId = idFlag(ctx, "store-id");
  const productId = idFlag(ctx, "product-id");
  const out = flags.str("out");
  if (out !== undefined && out.trim() === "") {
    throw new UsageError("--out needs a file name.", { commandPath: path });
  }

  // Signed in and allowed to import, before anything is asked or read.
  const app = await ctx.app();
  const api = await ctx.api();

  io.note(
    io.err.dim(
      "Lemon Squeezy import (beta). It is built from Lemon Squeezy's API documentation. Nothing is written to AuthForge before you have seen the preview and confirmed it."
    )
  );

  // --- 1. Read the store. The key does not leave this block. --------------------
  let store: LemonStore;
  {
    const client = new LemonClient({
      apiKey: await lemonApiKey(ctx),
      fetch: services.fetch,
      userAgent: `authforge-cli/${services.version}`,
      sleep: services.sleep,
      signal: ctx.signal,
      onWait: (seconds) => services.notify(`Lemon Squeezy allows 300 requests a minute; waiting ${seconds} s before the next one.`),
      ...(services.debug
        ? {
            onRequest: (log) =>
              services.debugLog(`${io.err.sym.arrow} GET api.lemonsqueezy.com${log.path} page ${log.page} ${log.status ?? "no answer"} ${log.ms} ms`)
          }
        : {})
    });
    store = await io.task("Reading license keys from Lemon Squeezy", (spinner) =>
      readLemonStore(client, { ...(storeId ? { storeId } : {}), ...(productId ? { productId } : {}) }, (text) => spinner.update(text), { activations })
    );
  }

  const rows = exportRows(store);
  const lemon = lemonTotals(rows, activations);
  const filters = { ...(storeId ? { storeId } : {}), ...(productId ? { productId } : {}) };
  if (rows.length === 0) {
    if (io.json) {
      io.printJson({ beta: true, dryRun, written: false, app: { id: app.id, name: app.name }, filters, lemonSqueezy: { listed: store.counts, totals: lemon } });
    } else {
      io.print(
        `Lemon Squeezy listed no license keys${productId ? ` for product ${productId}` : ""}${storeId ? ` in store ${storeId}` : ""} ` +
          `(it reported ${formatNumber(store.counts.keys.reported)}). Nothing to import.`
      );
    }
    return;
  }

  // --- 2. Have AuthForge check the files. Nothing is written. --------------------
  const files = await io.task("Checking with AuthForge", (spinner) =>
    checkFiles(ctx, api, app.id, splitRows(rows), (text) => spinner.update(text))
  );
  const summary = files.reduce((sum, file) => addSummary(sum, file.check.summary), { rows: 0, created: 0, skipped: 0, rejected: 0, failed: 0 });
  const totals = files.reduce((sum, file) => addTotals(sum, file.check.totals), NO_TOTALS);
  const limits = (files.at(-1) as CheckedFile).check.limits;
  const paired = files.flatMap((file) => file.rows.map((row, index) => ({ row, result: file.check.rows[index] as ImportRow })));
  const capped = paired.filter(({ result }) => (result.changes ?? []).some((change) => change.code === "seats_capped")).length;
  const toRead = paired.map(({ row, result }) => lineToRead(row, result)).filter((line): line is LineToRead => line !== null);
  const activationsOfOtherRows = paired.reduce((sum, { row, result }) => sum + (result.outcome === "created" ? 0 : row.instancesWritten), 0);
  const toCheck = thingsToCheck(store, lemon);
  const withinDailyLimit = summary.created <= limits.dailyRemaining;
  if (!withinDailyLimit) {
    toCheck.lines.push(
      `This would create ${plural(summary.created, "license")}, and the account can import ${formatNumber(limits.dailyRemaining)} more today (the limit is ${formatNumber(limits.dailyCap)} a day).`
    );
  }

  const preview = {
    beta: true,
    generatedAt: services.now().toISOString(),
    written: false,
    app: { id: app.id, name: app.name },
    filters,
    activations: activations ? "imported" : "left_out",
    lemonSqueezy: { listed: store.counts, totals: lemon },
    authforge: { files: files.length, summary, totals, limits, withinDailyLimit },
    toCheck: toCheck.lines,
    countsDiffer: toCheck.countsDiffer
  };

  // --- 3. Show the preview. --------------------------------------------------------
  // Always, and before the question: with --json it goes to stderr.
  {
    const to = screen(ctx);
    to.line(`${to.style.bold(`Lemon Squeezy into ${appLabel(app)}`)} ${to.style.dim("(beta)")}: the preview. Nothing has been written.`);
    to.line("");
    const number = (value: number | null): string => (value === null ? "" : formatNumber(value));
    const columns: Column<ComparisonRow>[] = [
      { header: "", value: (line) => line.what },
      { header: "Lemon Squeezy says", value: (line) => number(line.lemon), align: "right" },
      { header: "AuthForge would store", value: (line) => number(line.authforge), align: "right" },
      { header: "", value: (line) => line.note, paint: (text, _line, style) => style.dim(text), shrink: true, minWidth: 12 }
    ];
    to.table(comparison(store, lemon, summary, totals, capped, activationsOfOtherRows), columns);
    if (files.length > 1) {
      to.line("");
      to.line(`The store is larger than one import takes (5,000 keys, 2 MB), so it goes in as ${formatNumber(files.length)} imports, one after another.`);
    }
    if (toCheck.lines.length > 0) {
      to.line("");
      to.line(to.style.bold("Check before you import"));
      for (const line of toCheck.lines) {
        to.line(`${to.style.yellow(to.style.sym.warning)} ${line}`);
      }
    }
    showLines(to, "Left out", toRead.filter((line) => line.what === "left out"));
    showLines(to, "Stored differently from Lemon Squeezy, or with a note", toRead.filter((line) => line.what === "changed" || line.what === "note"));
    showLines(to, "Already in this app, left as they are", toRead.filter((line) => line.what === "already here"));
    to.line("");
  }

  let previewFile: string | null = null;
  if (dryRun || out !== undefined) {
    previewFile = resolve(out ?? defaultPreviewName(services.now()));
    const document = {
      ...preview,
      rows: paired.map(({ row, result }, index) => ({
        number: index + 1,
        key: row.key.key,
        lemonSqueezy: {
          licenseKeyId: row.key.id,
          status: row.key.status,
          disabled: row.key.disabled,
          activationLimit: row.key.activationLimit,
          expiresAt: row.key.expiresAt,
          instancesCount: row.key.instancesCount,
          activationsListed: row.instancesListed,
          activationsWritten: row.instancesWritten,
          variant: row.variant
        },
        outcome: result.outcome === "created" ? "would_be_created" : result.outcome,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.notes ? { notes: result.notes } : {}),
        ...(result.changes ? { changes: result.changes } : {}),
        ...(result.license ? { license: result.license } : {})
      }))
    };
    try {
      // New files only, readable by this user only: it holds customers' emails and working keys.
      await writeFile(previewFile, `${JSON.stringify(document, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      throw new CliError({
        code: (error as NodeJS.ErrnoException).code === "EEXIST" ? "file_exists" : "file_unwritable",
        message:
          (error as NodeJS.ErrnoException).code === "EEXIST"
            ? `${previewFile} already exists.`
            : `Could not write ${previewFile}: ${(error as Error).message}`,
        hint: "Choose another file with --out. Nothing was written to AuthForge."
      });
    }
  }

  if (dryRun) {
    if (io.json) {
      io.printJson({ ...preview, dryRun: true, previewFile });
    } else {
      io.print(`Every key, as it would be stored, is in ${previewFile}`);
      io.note(io.err.dim("That file holds your customers' email addresses and license keys. Delete it when you are done."));
      io.note(io.err.dim("Nothing was written to AuthForge. Run again without --dry-run to import."));
    }
    return;
  }
  if (previewFile !== null && !io.json) {
    io.print(`Every key, as it would be stored, is in ${previewFile}`);
  }

  if (summary.created === 0) {
    if (io.json) {
      io.printJson({ ...preview, dryRun: false, previewFile, imports: [] });
    } else {
      io.print("Nothing to import: no key of this store would be created.");
    }
    return;
  }
  if (!withinDailyLimit) {
    throw new CliError({
      code: "daily_license_import_quota_exceeded",
      message: `This would create ${plural(summary.created, "license")}, and the account can import ${formatNumber(limits.dailyRemaining)} more today (the limit is ${formatNumber(limits.dailyCap)} a day). Nothing was written.`,
      hint: "Import one product at a time with --product-id, or run the command again after 00:00 UTC.",
      exitCode: Exit.rateLimited
    });
  }

  // --- 4. Import, only after the preview above was confirmed. --------------------
  if (toCheck.countsDiffer && ctx.yes) {
    throw new CliError({
      code: "lemon_counts_differ",
      message: "What was read is not what Lemon Squeezy counted (see above), so --yes does not confirm this import. Nothing was written.",
      hint: "Run the command again; if the counts still differ, run it in a terminal without --yes and confirm it yourself."
    });
  }
  await confirm(
    io,
    `Import ${plural(summary.created, "license")} into ${appLabel(app)}?` +
      `${summary.rejected > 0 ? ` ${plural(summary.rejected, "key")} ${summary.rejected === 1 ? "is" : "are"} left out.` : ""}`,
    { yes: ctx.yes, flagHint: "Read the preview above, then pass --yes to import. --dry-run writes the whole preview to a file." }
  );

  const imports: { importId: string | null; summary: Summary; totals: ImportTotals | null }[] = [];
  let done: Summary = { rows: 0, created: 0, skipped: 0, rejected: 0, failed: 0 };
  const spinner = io.spinner("Importing");
  try {
    for (const [index, file] of files.entries()) {
      spinner.update(files.length > 1 ? `Importing (${index + 1} of ${files.length})` : "Importing");
      // The text that was checked, unchanged.
      const result = await importRequest(ctx, api, app.id, file.csv, false);
      imports.push({ importId: result.importId ?? null, summary: result.summary, totals: result.totals ?? null });
      done = addSummary(done, result.summary);
    }
  } catch (error) {
    spinner.stop();
    if (imports.length > 0) {
      io.warn(
        `Stopped after ${formatNumber(imports.length)} of ${formatNumber(files.length)} imports: ${plural(done.created, "license")} imported ` +
          `(import ${imports.length === 1 ? "ID" : "IDs"} ${imports.map((entry) => entry.importId).join(", ")}). ` +
          "Run the command again to go on: keys that are imported are skipped."
      );
    }
    throw error;
  } finally {
    spinner.stop();
  }

  const importIds = imports.map((entry) => entry.importId).filter((id): id is string => id !== null);
  if (io.json) {
    io.printJson({ ...preview, written: done.created > 0, dryRun: false, previewFile, imported: done, imports });
  } else {
    printDone(io, `Imported ${plural(done.created, "license")} from Lemon Squeezy into ${appLabel(app)} ${io.out.dim("(beta)")}.`);
    if (done.created !== summary.created) {
      io.warn(`The preview said ${formatNumber(summary.created)}. A key was created or taken between the check and the import.`);
    }
    for (const id of importIds) {
      io.note(io.err.dim(`To undo: authforge licenses import-undo ${id}`));
    }
  }
  if (done.failed > 0) {
    throw new CliError({
      code: "import_incomplete",
      message: `${plural(done.failed, "key")} ${done.failed === 1 ? "was" : "were"} not written.`,
      hint: "Run the command again: keys that are imported are skipped."
    });
  }
};
