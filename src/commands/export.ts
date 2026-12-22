// The account export: everything the account holds as one JSON file (the file
// the dashboard's "Download my data" saves), or one app's licenses as the CSV
// that `licenses import` reads back.
//
// The file holds buyers' emails and device IDs, so it is created for the user
// alone, never replaces a file unasked, and appears under its name only once
// it is whole: the pages go to a temporary file beside it first.

import { randomBytes } from "node:crypto";
import { link, open, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ApiError } from "../api/client.js";
import type { ExportCsvPage, ExportCsvWarning, ExportIndex, ExportPage } from "../api/types.js";
import type { AppRef, CommandContext, Handler } from "../core/command.js";
import { CliError, Exit, UsageError } from "../core/errors.js";
import type { Io } from "../core/io.js";
import { printDone } from "../core/output.js";
import { sanitizeInline } from "../core/style.js";
import { formatNumber, plural } from "../core/time.js";
import { padEnd, width } from "../core/width.js";

/**
 * Pages of one section before the export gives up on it: 10 million rows at
 * the API's 500 a page. A guard against a cursor that never ends, far above
 * any real account.
 */
export const MAX_PAGES_PER_SECTION = 20_000;

/** How often in a row one request is waited for before the rate limit is taken for an answer. */
const MAX_WAITS_PER_REQUEST = 10;
/** The API asks for 60 s. A wait longer than this is not an ordinary rate limit. */
const MAX_WAIT_MS = 5 * 60_000;
const DEFAULT_WAIT_MS = 60_000;

const EXPORT_PATH = "/v1/export";

/** The format's name, should the API's index not say it. */
const EXPORT_FORMAT = "authforge-account-export-v1";

/** What the file holds before its sections. */
const FILE_MEMBERS: ReadonlySet<string> = new Set(["format", "exportedAt", "notIncluded"]);

/** The sections the file holds as one object, or null; every other section is an array. */
const SINGLE_SECTIONS: ReadonlySet<string> = new Set(["account", "affiliate"]);

const CSV_WHY = "An import is into one app, so a CSV is of one app.";
const WARNING_LINES = 10;

// --- reading ------------------------------------------------------------------

export interface PagingOptions {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Told when the export waits for the rate limit. */
  notify?: (text: string) => void;
  maxPages?: number;
}

/**
 * One request of the export, repeated after the wait the API names when it
 * answers 429. The route allows 60 requests a minute and a large account is
 * many pages, so a rate limit is part of a long export and not its end.
 */
async function patiently<T>(request: () => Promise<T>, options: PagingOptions): Promise<T> {
  for (let waits = 0; ; waits++) {
    try {
      return await request();
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.path === EXPORT_PATH) {
        // The route itself is missing: an API from before the export.
        throw new CliError({
          code: "export_not_offered",
          message: "This AuthForge API does not have the account export yet.",
          hint: "Until it does, the dashboard's \"Download my data\" saves the same file.",
          status: 404,
          cause: error
        });
      }
      if (!(error instanceof ApiError) || error.status !== 429 || options.signal?.aborted) {
        throw error;
      }
      if (error.code !== "rate_limited" && error.code !== "slow_down") {
        throw error;
      }
      const waitMs = error.retryAfter === null ? DEFAULT_WAIT_MS : Math.max(1_000, error.retryAfter * 1_000);
      if (waits >= MAX_WAITS_PER_REQUEST || waitMs > MAX_WAIT_MS) {
        throw error;
      }
      options.notify?.(`Rate limited; waiting ${Math.round(waitMs / 1_000)} s, then the export goes on.`);
      await options.sleep(waitMs, options.signal);
    }
  }
}

function endlessError(section: string, what: string): CliError {
  return new CliError({
    code: "export_endless",
    message: `The export of ${section} did not end: ${what}.`,
    hint: "Nothing was written. Try again; if it happens again, please report it: https://github.com/AuthForgeCC/authforge-cli/issues"
  });
}

function badAnswer(section: string, what: string): CliError {
  return new CliError({
    code: "bad_response",
    message: `The API's answer for ${section} is not a page of the export: ${what}.`,
    hint: "Nothing was written.",
    exitCode: Exit.unavailable
  });
}

/**
 * Every page of one section, in order, until the cursor is null. A page can be
 * empty and still have a cursor. Stops with an error when the cursor does not
 * end: when the API answers with the cursor it was sent, or after `maxPages`.
 */
export async function* exportPages<Page extends { cursor: string | null }>(
  section: string,
  fetchPage: (cursor: string | undefined) => Promise<Page>,
  options: PagingOptions
): AsyncGenerator<Page, void, void> {
  const maxPages = options.maxPages ?? MAX_PAGES_PER_SECTION;
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    const sent = cursor;
    const out = await patiently(() => fetchPage(sent), options);
    if (out === null || typeof out !== "object") {
      throw badAnswer(section, "it is not an object");
    }
    yield out;
    const next = typeof out.cursor === "string" && out.cursor !== "" ? out.cursor : null;
    if (next === null) {
      return;
    }
    if (next === cursor) {
      throw endlessError(section, "the API answered with the cursor it was sent");
    }
    if (page >= maxPages) {
      throw endlessError(section, `there was still more after ${plural(maxPages, "page")}`);
    }
    cursor = next;
  }
}

// --- writing ------------------------------------------------------------------

interface Sink {
  /** The file's full path; null for stdout. */
  readonly path: string | null;
  write(text: string): Promise<void>;
  /** Makes what was written the result: the file under its name, or the text on stdout. */
  commit(): Promise<void>;
  /** Drops what was written. Does nothing after `commit`. */
  discard(): Promise<void>;
}

function fileExistsError(target: string): CliError {
  return new CliError({
    code: "file_exists",
    message: `${target} already exists.`,
    hint: "Choose another path with --out, or pass --force to replace it."
  });
}

async function isTaken(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    if (info.isDirectory()) {
      throw new UsageError(`--out: ${target} is a folder. Give the file's name too.`, { commandPath: ["export"] });
    }
    return true;
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    return false;
  }
}

/** Puts the finished temporary file under its name, without replacing a file unless told to. */
async function place(temp: string, target: string, replace: boolean): Promise<void> {
  if (replace) {
    await rename(temp, target);
    return;
  }
  try {
    // A hard link fails when the name is taken, where a rename would replace the file.
    await link(temp, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" || (await isTaken(target))) {
      throw fileExistsError(target);
    }
    // A file system without hard links.
    await rename(temp, target);
    return;
  }
  await unlink(temp).catch(() => undefined);
}

/**
 * A file that is written beside its final name and moved there by `commit`, so
 * an export that fails or is interrupted leaves nothing under that name. Only
 * the user may read it (mode 0600; Windows has no such mode and ignores it).
 */
function fileSink(target: string, replace: boolean): Sink {
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  let handle: FileHandle | null = null;
  let finished = false;
  const opened = async (): Promise<FileHandle> => {
    if (handle === null) {
      try {
        handle = await open(temp, "wx", 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new CliError({
          code: "file_unwritable",
          message:
            code === "ENOENT"
              ? `The folder ${dirname(target)} does not exist.`
              : `Could not write in ${dirname(target)}: ${(error as Error).message}`,
          hint: "Choose another place with --out."
        });
      }
    }
    return handle;
  };
  return {
    path: target,
    async write(text) {
      await (await opened()).appendFile(text, "utf8");
    },
    async commit() {
      const file = await opened();
      await file.close();
      handle = null;
      try {
        await place(temp, target, replace);
      } catch (error) {
        if (error instanceof CliError) {
          throw error;
        }
        throw new CliError({ code: "file_unwritable", message: `Could not write ${target}: ${(error as Error).message}` });
      }
      finished = true;
    },
    async discard() {
      if (finished) {
        return;
      }
      finished = true;
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  };
}

/** `--out -`: the text is kept until it is whole, then printed, so stdout never gets half an export. */
function stdoutSink(io: Io): Sink {
  let chunks: string[] = [];
  return {
    path: null,
    async write(text) {
      chunks.push(text);
    },
    async commit() {
      for (const chunk of chunks) {
        io.printRaw(chunk);
      }
      chunks = [];
    },
    async discard() {
      chunks = [];
    }
  };
}

/** Checks `--out` before anything is asked of the API, and says where the export goes. */
async function openSink(ctx: CommandContext, defaultName: string): Promise<Sink> {
  const out = ctx.flags.str("out");
  if (out === "-") {
    if (ctx.io.stdoutIsTTY) {
      // A device ID is whatever a buyer's machine sent, control characters
      // included, and a CSV is written as it is: on a terminal those would run
      // as escape sequences. `-` is for a pipe or a redirect.
      throw new UsageError("--out - writes the export to stdout, and stdout is this terminal.", {
        hint: "Send it somewhere: `authforge export --out - > file`, or a pipe. Without --out the export goes to a file in this folder.",
        commandPath: [...ctx.def.path]
      });
    }
    return stdoutSink(ctx.io);
  }
  if (out !== undefined && out.trim() === "") {
    throw new UsageError("--out needs a path, or `-` for stdout.", { commandPath: [...ctx.def.path] });
  }
  const target = resolve(out ?? defaultName);
  // `--yes` replaces a file too, as it does for `licenses offline mint`.
  const replace = ctx.flags.bool("force") || ctx.yes;
  if ((await isTaken(target)) && !replace) {
    throw fileExistsError(target);
  }
  return fileSink(target, replace);
}

/** `YYYY-MM-DD` in UTC, as the dashboard names its download. */
function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** A value as `JSON.stringify(document, null, 2)` writes it `depth` levels in. */
function pretty(value: unknown, depth: number): string {
  return (JSON.stringify(value, null, 2) ?? "null").replace(/\n/g, `\n${"  ".repeat(depth)}`);
}

// --- the JSON export -------------------------------------------------------------

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** `--section a,b --section c`, checked against the sections the API lists; in the API's order. */
function chosenSections(ctx: CommandContext, all: readonly string[]): string[] {
  const wanted = ctx.flags
    .list("section")
    .flatMap((value) => value.split(","))
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (!ctx.flags.has("section")) {
    return [...all];
  }
  if (wanted.length === 0) {
    throw new UsageError("--section needs a section's name.", {
      hint: `The sections are: ${all.join(", ")}.`,
      commandPath: [...ctx.def.path]
    });
  }
  const unknown = wanted.find((name) => !all.includes(name));
  if (unknown !== undefined) {
    throw new UsageError(`"${unknown}" is not a section of the export.`, {
      hint: `The sections are: ${all.join(", ")}.`,
      commandPath: [...ctx.def.path]
    });
  }
  return all.filter((name) => wanted.includes(name));
}

function sectionLine(io: Io, name: string, rows: number, nameWidth: number): string {
  const style = io.err;
  return `  ${style.green(style.sym.tick)} ${padEnd(sanitizeInline(name), nameWidth)}  ${style.dim(plural(rows, "row"))}`;
}

async function exportJson(ctx: CommandContext): Promise<void> {
  const { io, services, flags } = ctx;
  if (flags.has("app")) {
    throw new UsageError("--app goes with --csv. Without --csv the export is of the whole account.", {
      commandPath: [...ctx.def.path]
    });
  }
  const now = services.now();
  const api = await ctx.api();
  const sink = await openSink(ctx, `authforge-account-export-${utcDate(now)}.json`);
  const paging: PagingOptions = { sleep: services.sleep, signal: ctx.signal, notify: (text) => services.notify(text) };

  const counts = new Map<string, number>();
  let format = EXPORT_FORMAT;
  const spinner = io.spinner("Asking what the export holds");
  try {
    // The sections come from the API, so one it adds later is exported without a new CLI.
    const index: ExportIndex | null = await patiently(() => api.exportIndex(ctx.signal), paging);
    // Once each, and never under a name the file's own first three members have.
    const listed = [...new Set(stringList(index?.sections))].filter((name) => !FILE_MEMBERS.has(name));
    if (listed.length === 0) {
      throw badAnswer("the account", "it lists no sections");
    }
    const sections = chosenSections(ctx, listed);
    format = typeof index?.format === "string" ? index.format : EXPORT_FORMAT;
    const nameWidth = Math.max(...sections.map((name) => width(name)));
    // Progress lines when someone is watching, and whenever the result is not JSON for a program.
    const showProgress = io.stderrIsTTY || !io.json;

    await sink.write(
      `{\n  "format": ${pretty(format, 1)},\n  "exportedAt": ${pretty(now.toISOString(), 1)},\n  "notIncluded": ${pretty(stringList(index?.notIncluded), 1)}`
    );
    for (const section of sections) {
      const single = SINGLE_SECTIONS.has(section);
      let rows = 0;
      let first: unknown = null;
      const shown = sanitizeInline(section);
      spinner.update(`Exporting ${shown}`);
      await sink.write(`,\n  ${JSON.stringify(section)}: `);
      const pages = exportPages<ExportPage>(
        section,
        (cursor) => api.exportPage({ section, ...(cursor ? { cursor } : {}) }, ctx.signal),
        paging
      );
      for await (const page of pages) {
        if (!Array.isArray(page.items)) {
          throw badAnswer(section, "it has no list of items");
        }
        if (page.items.length === 0) {
          continue;
        }
        if (single) {
          first = rows === 0 ? page.items[0] : first;
        } else {
          // One write a page, each item laid out as JSON.stringify(document, null, 2) lays it out.
          const text = page.items.map((item) => pretty(item, 2)).join(",\n    ");
          await sink.write(rows === 0 ? `[\n    ${text}` : `,\n    ${text}`);
        }
        rows += page.items.length;
        spinner.update(`Exporting ${shown} (${plural(rows, "row")} so far)`);
      }
      if (single) {
        await sink.write(pretty(first ?? null, 1));
      } else {
        await sink.write(rows === 0 ? "[]" : "\n  ]");
      }
      counts.set(section, rows);
      if (showProgress) {
        io.note(sectionLine(io, section, rows, nameWidth));
      }
    }
    await sink.write("\n}\n");
    spinner.stop();
    await sink.commit();
  } finally {
    spinner.stop();
    await sink.discard();
  }

  const total = [...counts.values()].reduce((sum, rows) => sum + rows, 0);
  const sectionCount = counts.size;
  if (sink.path === null) {
    // stdout is the export and nothing else.
    io.note(io.err.dim(`Exported ${plural(total, "row")} in ${plural(sectionCount, "section")} to stdout.`));
    return;
  }
  if (io.json) {
    io.printJson({ file: sink.path, format, exportedAt: now.toISOString(), sections: Object.fromEntries(counts), rows: total });
    return;
  }
  printDone(
    io,
    `Wrote ${sink.path} ${io.out.dim(`${io.out.sym.middot} ${plural(sectionCount, "section")} ${io.out.sym.middot} ${plural(total, "row")}`)}`
  );
  io.note(io.err.dim("The file holds your buyers' emails and device IDs. Keep it where only you can read it."));
}

// --- one app's licenses as CSV ------------------------------------------------------

/** The app for `--csv`, by ID or name as every command takes it. */
async function csvApp(ctx: CommandContext): Promise<AppRef> {
  try {
    return await ctx.app(undefined, CSV_WHY);
  } catch (error) {
    if (error instanceof ApiError && error.code === "insufficient_scope") {
      // A key made for exports alone cannot list apps, so it cannot look a name up.
      const given = (ctx.flags.str("app") ?? ctx.services.env.AUTHFORGE_APP ?? "").trim();
      throw new UsageError(
        given !== "" ? `"${sanitizeInline(given)}" is not an app ID.` : `Which app? ${CSV_WHY} Pass --app with the app ID.`,
        {
          hint: "This key cannot list apps (it lacks read:apps), so a name cannot be looked up. Pass the app ID.",
          commandPath: [...ctx.def.path]
        }
      );
    }
    throw error;
  }
}

/** A warning of the CSV export in plain words. */
export function csvWarningText(warning: ExportCsvWarning): string {
  const key = sanitizeInline(warning.licenseKey);
  const count = Number.isInteger(warning.count) && warning.count > 0 ? warning.count : 1;
  switch (warning.code) {
    case "device_id_not_carried":
      return count === 1
        ? `1 device ID of license ${key} could not be written: it contains ; or | or a space at an edge`
        : `${formatNumber(count)} device IDs of license ${key} could not be written: they contain ; or | or a space at an edge`;
    case "key_not_importable":
      return `License ${key} would be refused by an import: its key is not 8 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit`;
    case "status_not_carried":
      return `License ${key} is written as revoked: its stored status is not one a line can say, and it did not validate`;
    case "expiry_not_carried":
      return `License ${key} is written without an expiry: its stored expiry is not a date, so the imported license never expires`;
    default:
      return `License ${key}: ${sanitizeInline(warning.code)}${count > 1 ? ` (${formatNumber(count)})` : ""}`;
  }
}

function printCsvWarnings(io: Io, warnings: readonly ExportCsvWarning[]): void {
  for (const warning of warnings.slice(0, WARNING_LINES)) {
    io.warn(csvWarningText(warning));
  }
  if (warnings.length > WARNING_LINES) {
    io.warn(`${io.err.sym.ellipsis}and ${formatNumber(warnings.length - WARNING_LINES)} more. --json lists every one.`);
  }
}

async function exportCsv(ctx: CommandContext): Promise<void> {
  const { io, services, flags } = ctx;
  if (flags.has("section")) {
    throw new UsageError("--section goes with the JSON export. --csv is always the licenses of one app.", {
      commandPath: [...ctx.def.path]
    });
  }
  // Before the app is looked up: a key that is known to lack the scope is told so without a request.
  const api = await ctx.api();
  const app = await csvApp(ctx);
  const sink = await openSink(ctx, `authforge-licenses-${app.id}-${utcDate(services.now())}.csv`);
  const paging: PagingOptions = { sleep: services.sleep, signal: ctx.signal, notify: (text) => services.notify(text) };

  let rows = 0;
  let columns: string[] = [];
  const warnings: ExportCsvWarning[] = [];
  const spinner = io.spinner("Exporting licenses");
  try {
    const pages = exportPages<ExportCsvPage>(
      "licenses",
      (cursor) => api.exportLicensesCsv({ appId: app.id, ...(cursor ? { cursor } : {}) }, ctx.signal),
      paging
    );
    for await (const page of pages) {
      if (typeof page.csv !== "string") {
        throw badAnswer("licenses", "it has no CSV text");
      }
      // The API's text as it is: the header is in the first page, and the pages in order are the file.
      await sink.write(page.csv);
      rows += typeof page.rows === "number" ? page.rows : 0;
      if (columns.length === 0) {
        columns = stringList(page.columns);
      }
      if (Array.isArray(page.warnings)) {
        warnings.push(
          ...page.warnings.filter(
            (warning): warning is ExportCsvWarning =>
              typeof warning === "object" && warning !== null && typeof warning.licenseKey === "string" && typeof warning.code === "string"
          )
        );
      }
      spinner.update(`Exporting licenses (${formatNumber(rows)} so far)`);
    }
    spinner.stop();
    await sink.commit();
  } catch (error) {
    if (error instanceof ApiError && error.code === "bad_request" && /^appId: not an app/.test(error.message)) {
      throw new CliError({
        code: "app_not_found",
        message: `No app of this account has the ID ${app.id}.`,
        hint: "See the account's apps with `authforge apps list`.",
        exitCode: Exit.notFound,
        status: error.status
      });
    }
    throw error;
  } finally {
    spinner.stop();
    await sink.discard();
  }

  if (io.json && sink.path !== null) {
    io.printJson({ file: sink.path, format: "csv", appId: app.id, columns, rows, warnings });
    return;
  }
  if (sink.path === null) {
    io.note(io.err.dim(`Exported ${plural(rows, "license")} to stdout.`));
  } else {
    printDone(io, `Wrote ${sink.path} ${io.out.dim(`${io.out.sym.middot} ${plural(rows, "license")}`)}`);
    io.note(io.err.dim("The file holds your buyers' emails and device IDs. Keep it where only you can read it."));
  }
  printCsvWarnings(io, warnings);
}

export const exportAccount: Handler = async (ctx) => {
  if (ctx.flags.bool("csv")) {
    await exportCsv(ctx);
  } else {
    await exportJson(ctx);
  }
};
