// License import (CSV) and offline license files.

import { access, readFile, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ImportRow, OfflineMachine, OfflineMintRecord } from "../api/types.js";
import { appLabel, type Handler } from "../core/command.js";
import { CliError, Exit, UsageError } from "../core/errors.js";
import { printDone, printFields, printTable, type Column } from "../core/output.js";
import { confirm } from "../core/prompt.js";
import { sanitizeInline } from "../core/style.js";
import { formatDateTime, formatNumber, parsePositiveInt, plural } from "../core/time.js";

const IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const DAY_MS = 86_400_000;

export const importFile: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const file = ctx.arg(0);
  const dryRun = flags.bool("dry-run");

  let csv: string;
  try {
    const info = await stat(file);
    if (info.size > IMPORT_MAX_BYTES) {
      throw new CliError({
        code: "import_too_large",
        message: `${file} is larger than 2 MB.`,
        hint: "Split it into smaller files and import them one after another."
      });
    }
    csv = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError({
      code: "file_unreadable",
      message: `Could not read ${file}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : (error as Error).message}`
    });
  }
  if (csv.trim() === "") {
    throw new CliError({ code: "import_empty", message: `${file} is empty.` });
  }

  const app = await ctx.app();
  const api = await ctx.api();
  if (!dryRun) {
    await confirm(io, `Import the keys in ${basename(file)} into ${appLabel(app)}?`, {
      yes: ctx.yes,
      flagHint: "Pass --yes to import, or --dry-run to only check the file."
    });
  }
  const result = await io.task(dryRun ? "Checking the file" : "Importing", () =>
    api.importLicenses(app.id, csv, dryRun, ctx.signal)
  );

  if (io.json) {
    io.printJson(result);
  } else {
    const { summary } = result;
    const counts = [
      `${formatNumber(summary.created)} ${dryRun ? "would be created" : "created"}`,
      summary.skipped > 0 ? `${formatNumber(summary.skipped)} already in the app` : "",
      summary.rejected > 0 ? `${formatNumber(summary.rejected)} rejected` : "",
      summary.failed > 0 ? `${formatNumber(summary.failed)} not written` : ""
    ].filter(Boolean);
    const headline = `${dryRun ? "Checked" : "Imported"} ${plural(summary.rows, "row")}: ${counts.join(", ")}.`;
    if (dryRun) {
      io.print(headline);
    } else {
      printDone(io, headline);
    }

    const read = Object.entries(result.columns).map(([field, column]) => `${field} from "${column}"`);
    const variables = result.variableColumns.map((v) => `variable ${v.name} (${v.type}) from "${v.column}"`);
    // What the licenses are once stored: the API's own totals over the created rows.
    const { totals } = result;
    const stored =
      totals && totals.licenses > 0
        ? [
            `${formatNumber(totals.status.active)} active`,
            totals.status.expired > 0 ? `${formatNumber(totals.status.expired)} already expired` : "",
            totals.status.revoked > 0 ? `${formatNumber(totals.status.revoked)} revoked` : "",
            totals.expiry.withExpiry > 0 ? `${formatNumber(totals.expiry.withExpiry)} with an expiry date` : "",
            totals.unlimitedSeats > 0 ? `${formatNumber(totals.unlimitedSeats)} with unlimited seats` : "",
            totals.devicesBound > 0 ? `${plural(totals.devicesBound, "device")} bound` : "",
            totals.changed > 0 ? `${formatNumber(totals.changed)} stored differently from the file` : ""
          ]
            .filter(Boolean)
            .join(", ")
        : null;
    const lemon =
      totals && totals.lemon.licenses > 0
        ? `${plural(totals.lemon.licenses, "key")} with ${plural(totals.lemon.instances, "activation")}` +
          (totals.lemon.instances > 0
            ? `: ${formatNumber(totals.lemon.instancesActive)} keep working` +
              (totals.lemon.instancesWithoutSeat > 0 ? `, ${formatNumber(totals.lemon.instancesWithoutSeat)} recorded without a seat` : "")
            : "")
        : null;
    printFields(io, [
      [dryRun ? "Would be stored" : "Stored", stored],
      ["From Lemon Squeezy", lemon],
      ["Columns read", [...read, ...variables].join(", ")],
      ["Columns ignored", result.ignoredColumns.join(", ")],
      ["Import ID", result.importId ?? null]
    ]);

    const noteworthy = result.rows.filter((row) => row.outcome !== "created" || row.message);
    if (noteworthy.length > 0) {
      io.print("");
      const columns: Column<ImportRow>[] = [
        { header: "Line", value: (row) => String(row.line), align: "right" },
        { header: "Key", value: (row) => row.key, middle: true, shrink: true, minWidth: 11 },
        {
          header: "Outcome",
          value: (row) => row.outcome,
          paint: (text, row, style) =>
            row.outcome === "created" ? style.green(text) : row.outcome === "skipped" ? style.dim(text) : style.red(text)
        },
        { header: "Why", value: (row) => row.message ?? "", shrink: true, minWidth: 20 }
      ];
      const shown = noteworthy.slice(0, 50);
      printTable(io, shown, columns);
      if (noteworthy.length > shown.length) {
        io.note(io.err.dim(`…and ${noteworthy.length - shown.length} more. --json lists every row.`));
      }
    }
    if (result.withinDailyLimit === false) {
      io.warn(
        `This file would create more licenses than today's import allowance has left (${formatNumber(result.limits.dailyRemaining)} of ${formatNumber(result.limits.dailyCap)}).`
      );
    }
    if (dryRun && summary.created > 0) {
      io.note(io.err.dim("Nothing was written. Run again without --dry-run to import."));
    }
    if (result.importId && summary.created > 0) {
      io.note(io.err.dim(`To undo: authforge licenses import-undo ${result.importId}`));
    }
  }
  if (!dryRun && result.summary.failed > 0) {
    throw new CliError({
      code: "import_incomplete",
      message: `${formatNumber(result.summary.failed)} rows were not written.`,
      hint: "Import the same file again: rows that were imported are skipped."
    });
  }
};

export const importUndo: Handler = async (ctx) => {
  const { io } = ctx;
  const importId = ctx.arg(0);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(importId)) {
    throw new UsageError(`"${importId}" is not an import ID.`, {
      hint: "It is the ID a real `authforge licenses import` printed.",
      commandPath: [...ctx.def.path]
    });
  }
  const app = await ctx.app();
  const api = await ctx.api();
  await confirm(io, `Delete every license that import created in ${appLabel(app)}? This cannot be undone.`, {
    yes: ctx.yes
  });

  // One call works for up to 20 s; the limit of 10 calls a minute is shared
  // with imports, so stop well short of it and say so.
  let removed = 0;
  let last = { removed: 0, failed: 0, more: false };
  const spinner = io.spinner("Deleting imported licenses");
  try {
    for (let call = 0; call < 8; call++) {
      const out = await api.removeImport(app.id, importId, ctx.signal);
      removed += out.removed;
      last = out;
      spinner.update(`Deleting imported licenses (${formatNumber(removed)} so far)`);
      if (!out.more && out.failed === 0) {
        break;
      }
    }
  } finally {
    spinner.stop();
  }
  const unfinished = last.more || last.failed > 0;
  if (io.json) {
    io.printJson({ importId, removed, complete: !unfinished });
  } else if (removed === 0 && !unfinished) {
    io.print("No licenses carry that import ID in this app; nothing was deleted.");
  } else {
    printDone(io, `Deleted ${plural(removed, "license")}.`);
  }
  if (unfinished) {
    throw new CliError({
      code: "import_undo_incomplete",
      message: "Some licenses of that import are still there.",
      hint: "Run the same command again in a minute."
    });
  }
};

function mintExpiry(flags: { str(name: string): string | undefined; has(name: string): boolean }, now: Date): string | null {
  if (flags.has("days") === flags.has("expires")) {
    throw new UsageError("Say when the file stops working: --days <n>, or --expires <date-time|never>.");
  }
  if (flags.has("days")) {
    const days = parsePositiveInt(flags.str("days") ?? "", "--days", { min: 1, max: 36_500 });
    return new Date(now.getTime() + days * DAY_MS).toISOString();
  }
  const raw = (flags.str("expires") ?? "").trim();
  if (raw === "never" || raw === "lifetime") {
    return null;
  }
  const withOffset = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? `${raw}T00:00:00Z`
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
      ? `${raw}Z`
      : raw;
  const at = Date.parse(withOffset);
  if (Number.isNaN(at) || !/^\d{4}-\d{2}-\d{2}T/.test(withOffset)) {
    throw new UsageError(`--expires: "${raw}" is not a date-time.`, {
      hint: "Use 2027-01-31T23:59:59Z, a date such as 2027-01-31 (00:00 UTC), or `never`."
    });
  }
  if (at <= now.getTime()) {
    throw new UsageError("--expires must be in the future.");
  }
  return new Date(at).toISOString();
}

function policyText(record: Pick<OfflineMintRecord, "hwidPolicy">): string {
  return record.hwidPolicy.mode === "any" ? "any machine" : plural(record.hwidPolicy.hwids.length, "device");
}

export const mint: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const key = ctx.arg(0);
  const hwids = flags.list("hwid").map((hwid) => hwid.trim()).filter(Boolean);
  const any = flags.bool("any-machine");
  const path = [...ctx.def.path];
  if (any === hwids.length > 0) {
    throw new UsageError("Say which machines the file is for: --hwid <id> (repeatable), or --any-machine.", {
      commandPath: path
    });
  }
  if (hwids.length > 16) {
    throw new UsageError("A file can be bound to at most 16 devices.", { commandPath: path });
  }
  const expiresAt = mintExpiry(flags, services.now());

  const out = flags.str("out");
  const toStdout = out === "-";
  const target = toStdout ? null : resolve(out ?? `${key.replace(/[^A-Za-z0-9._-]/g, "_")}.authforge`);
  if (target !== null && !ctx.yes) {
    // Checked before minting: a mint costs a credit, and must not be wasted on
    // a file that cannot be written.
    const exists = await access(target).then(
      () => true,
      () => false
    );
    if (exists) {
      throw new CliError({
        code: "file_exists",
        message: `${target} already exists.`,
        hint: "Choose another path with --out, or pass --yes to overwrite it."
      });
    }
  }

  const api = await ctx.api();
  const result = await io.task("Minting the offline file", () =>
    api.mintOfflineFile(
      key,
      {
        expiresAt,
        hwidMode: any ? "any" : "bound",
        ...(any ? { allowUnbound: true } : { hwids })
      },
      ctx.newIdempotencyKey(),
      ctx.signal
    )
  );

  let written: string | null = null;
  if (toStdout) {
    if (!io.json) {
      io.printRaw(result.file);
    }
  } else if (target !== null) {
    try {
      // Byte for byte as received: the file's SHA-256 is in the mint record.
      await writeFile(target, result.file, { encoding: "utf8", flag: ctx.yes ? "w" : "wx" });
      written = target;
    } catch (error) {
      io.warn(`The file was minted but could not be written to ${target} (${(error as Error).message}). It follows; save it now.`);
      io.printRaw(result.file);
    }
  }

  if (io.json) {
    io.printJson({ ...result, path: written });
    return;
  }
  if (written !== null) {
    printDone(
      io,
      `Wrote ${written} ${io.out.dim(
        `${io.out.sym.middot} ${policyText(result.meta)} ${io.out.sym.middot} ${
          result.meta.expiresAt ? `expires ${formatDateTime(result.meta.expiresAt)}` : "never expires"
        } ${io.out.sym.middot} ${plural(result.meta.creditsCharged, "credit")}`
      )}`
    );
  }
  if (result.warnings?.includes("history_not_recorded")) {
    io.warn("The file is valid, but it was not added to the license's mint history.");
  }
};

export const files: Handler = async (ctx) => {
  const { io } = ctx;
  const api = await ctx.api();
  const history = await io.task("Loading", () => api.offlineFiles(ctx.arg(0), ctx.signal));
  if (io.json) {
    io.printJson(history);
    return;
  }
  if (history.files.length === 0) {
    io.note("No offline files have been minted for this license.");
    return;
  }
  const columns: Column<OfflineMintRecord>[] = [
    { header: "Issued", value: (f) => formatDateTime(f.issuedAt) },
    { header: "Expires", value: (f) => (f.expiresAt ? formatDateTime(f.expiresAt) : "never") },
    { header: "For", value: policyText },
    { header: "By", value: (f) => f.source, drop: 1 },
    { header: "SHA-256", value: (f) => f.fileSha256.slice(0, 16), paint: (text, _f, style) => style.dim(text), drop: 2 }
  ];
  printTable(io, history.files, columns);
  if (history.truncated) {
    io.note(io.err.dim(`Showing the newest ${history.limit}.`));
  }
};

export const machines: Handler = async (ctx) => {
  const { io } = ctx;
  const api = await ctx.api();
  const out = await io.task("Loading", () => api.offlineMachines(ctx.arg(0), ctx.signal));
  if (io.json) {
    io.printJson(out);
    return;
  }
  if (out.machines.length === 0) {
    io.note("No machine has activated this license offline.");
    return;
  }
  const columns: Column<OfflineMachine>[] = [
    { header: "Machine", value: (m) => m.hwidHash.slice(0, 12) },
    { header: "Device ID", value: (m) => m.hwid, shrink: true, minWidth: 10 },
    { header: "Activated", value: (m) => formatDateTime(m.activatedAt) }
  ];
  printTable(io, out.machines, columns);
  io.note(io.err.dim(`${out.used} of ${out.limit === null ? "unlimited" : out.limit} seats used.`));
};

export const release: Handler = async (ctx) => {
  const { io } = ctx;
  const key = ctx.arg(0);
  const wanted = ctx.arg(1).toLowerCase();
  const api = await ctx.api();
  const { machines: all } = await io.task("Loading", () => api.offlineMachines(key, ctx.signal));
  const matches = all.filter((m) => m.hwidHash.toLowerCase().startsWith(wanted) || m.hwid.toLowerCase() === wanted);
  if (matches.length === 0) {
    throw new CliError({
      code: "machine_not_found",
      message: `No machine on ${key} matches "${ctx.arg(1)}".`,
      hint: `List them with \`authforge licenses offline machines ${key}\`.`,
      exitCode: Exit.notFound
    });
  }
  if (matches.length > 1) {
    throw new UsageError(`"${ctx.arg(1)}" matches ${matches.length} machines. Give more of the ID.`, {
      commandPath: [...ctx.def.path]
    });
  }
  const machine = matches[0] as OfflineMachine;
  await confirm(io, `Free the seat held by ${machine.hwid}? Its file keeps working until it expires.`, { yes: ctx.yes });
  const result = await io.task("Releasing", () => api.releaseOfflineMachine(key, machine.hwidHash, ctx.signal));
  if (io.json) {
    io.printJson({ ...result, hwidHash: machine.hwidHash });
    return;
  }
  printDone(io, `Released ${sanitizeInline(machine.hwid)}.`);
};
