import { ApiError } from "../api/client.js";
import type { LogRow } from "../api/types.js";
import { explainApiError } from "../core/api-errors.js";
import { appLabel, type Handler } from "../core/command.js";
import { isAbortError, UsageError } from "../core/errors.js";
import type { Io } from "../core/io.js";
import { sanitizeInline, type Style } from "../core/style.js";
import { formatClock, parsePositiveInt, parseSince } from "../core/time.js";
import { padEnd, truncate, truncateMiddle } from "../core/width.js";

/** A row that is not a failure. Sampled heartbeats are logged as `heartbeat_ok`. */
export function isSuccess(row: Pick<LogRow, "result">): boolean {
  return row.result === "success" || row.result === "heartbeat_ok";
}

export interface LogFilter {
  results: readonly string[];
  failuresOnly: boolean;
  license?: string | undefined;
  hwid?: string | undefined;
  ip?: string | undefined;
}

export function matchesFilter(row: LogRow, filter: LogFilter): boolean {
  if (filter.failuresOnly && isSuccess(row)) {
    return false;
  }
  if (filter.results.length > 0 && !filter.results.includes(row.result ?? "")) {
    return false;
  }
  if (filter.license && row.licenseKey !== filter.license) {
    return false;
  }
  if (filter.hwid && row.hwid !== filter.hwid) {
    return false;
  }
  if (filter.ip && row.ip !== filter.ip) {
    return false;
  }
  return true;
}

/** `success ×14`: the result, with how many events the row stands for. */
export function resultText(row: LogRow, style: Style): string {
  const count = typeof row.count === "number" && row.count > 1 ? ` ${style.sym.times}${row.count}` : "";
  return `${row.result ?? "unknown"}${count}`;
}

/**
 * One log row as a line that fits `columns`: the SDK, then the address, then
 * the device are left out as the terminal gets narrower.
 */
export function formatLogRow(row: LogRow, style: Style, columns: number, withDate = false): string {
  const ok = isSuccess(row);
  const paint = ok ? style.green : style.red;
  const time = withDate ? `${row.timestamp.slice(0, 10)} ${formatClock(row.timestamp)}` : formatClock(row.timestamp);
  // "ok" and "x" differ in width when the terminal cannot show the symbols.
  const glyph = Math.max(style.sym.tick.length, style.sym.cross.length);
  const parts: string[] = [
    style.dim(time),
    paint(`${padEnd(ok ? style.sym.tick : style.sym.cross, glyph)} ${padEnd(truncate(resultText(row, style), 18, style.sym.ellipsis), 18)}`),
    padEnd(truncate(sanitizeInline(row.source ?? ""), 10, style.sym.ellipsis), 10)
  ];
  let used = time.length + 2 + (glyph + 1 + 18) + 2 + 10;
  const add = (text: string, width: number, middle = false): void => {
    if (used + 2 + width > columns) {
      return;
    }
    const clean = sanitizeInline(text);
    const cut = middle ? truncateMiddle(clean, width, style.sym.ellipsis) : truncate(clean, width, style.sym.ellipsis);
    parts.push(padEnd(cut, width));
    used += 2 + width;
  };
  add(row.licenseKey ?? "", 19, true);
  add(row.hwid ?? "", 14);
  add(row.ip ?? "", 15);
  if (row.sdk) {
    add(row.sdk, 14);
  }
  let line = parts.join("  ").trimEnd();
  if (row.detail && !ok && used + 4 < columns) {
    line += `  ${style.dim(truncate(sanitizeInline(row.detail), columns - used - 2, style.sym.ellipsis))}`;
  }
  return line;
}

function tsv(row: LogRow): string {
  return [row.timestamp, row.result, row.source, row.licenseKey, row.hwid, row.ip, row.sdk, row.count ?? 1, row.detail]
    .map((value) => (value === null || value === undefined ? "" : sanitizeInline(String(value))))
    .join("\t");
}

function printRow(io: Io, row: LogRow, withDate: boolean): void {
  if (io.json) {
    io.printJsonLine(row);
  } else if (io.stdoutIsTTY) {
    io.print(formatLogRow(row, io.out, io.columns, withDate));
  } else {
    io.print(tsv(row));
  }
}

const TAIL_PAGE = 500;

export const tail: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const limit = parsePositiveInt(flags.str("limit") ?? "20", "--limit", { min: 1, max: 500 });
  const interval = parsePositiveInt(flags.str("interval") ?? "3", "--interval", { min: 2, max: 60 });
  const follow = !flags.negated("follow");
  const since = flags.has("since") ? parseSince(flags.str("since") ?? "", services.now(), "--since") : undefined;
  const filter: LogFilter = {
    results: flags.list("result"),
    failuresOnly: flags.bool("failures"),
    license: flags.str("license"),
    hwid: flags.str("hwid"),
    ip: flags.str("ip")
  };
  const app = await ctx.app();
  const api = await ctx.api();

  let shown = 0;
  const emit = (rows: readonly LogRow[]): void => {
    for (const row of rows) {
      if (matchesFilter(row, filter)) {
        printRow(io, row, false);
        shown += 1;
      }
    }
  };

  // The first screen: the newest rows, or everything since the given time.
  let cursor: string;
  {
    const spinner = io.spinner("Loading the log");
    try {
      let page = await api.tailLogs(app.id, since ? { since, limit: TAIL_PAGE } : { limit }, ctx.signal);
      spinner.stop();
      emit(page.logs);
      while (page.hasMore) {
        page = await api.tailLogs(app.id, { since: page.cursor, limit: TAIL_PAGE }, ctx.signal);
        emit(page.logs);
      }
      cursor = page.cursor;
    } finally {
      spinner.stop();
    }
  }

  if (!follow) {
    if (shown === 0 && !io.json) {
      io.note("No log rows match.");
    }
    return;
  }

  const style = io.err;
  const live = io.liveLine(
    (frame) =>
      `${style.accent(frame)} ${style.dim(`Following ${appLabel(app)} ${style.sym.middot} Ctrl+C to stop`)}`
  );
  let failures = 0;
  try {
    for (;;) {
      await services.sleep(interval * 1_000, ctx.signal);
      try {
        let page;
        do {
          page = await api.tailLogs(app.id, { since: cursor, limit: TAIL_PAGE }, ctx.signal);
          emit(page.logs);
          cursor = page.cursor;
        } while (page.hasMore);
        if (failures > 0) {
          io.note(style.dim("Connected again."));
          failures = 0;
        }
      } catch (error) {
        if (!(error instanceof ApiError) || ctx.signal.aborted) {
          throw error;
        }
        // A tail outlives hiccups: rate limits and dropped connections are
        // waited out. Anything about the key or the app ends it.
        if (error.status === 429) {
          const wait = error.retryAfter ?? 60;
          io.note(style.dim(`Rate limited; continuing in ${wait} s.`));
          await services.sleep(wait * 1_000, ctx.signal);
        } else if (error.status === 0 || error.status >= 500) {
          failures += 1;
          if (failures === 1) {
            io.note(style.dim(`${explainApiError(error).message} Still trying.`));
          }
          await services.sleep(Math.min(30, 2 ** failures) * 1_000, ctx.signal);
        } else {
          throw error;
        }
      }
    }
  } catch (error) {
    // Ctrl+C is how a tail ends; that is not a failure.
    if (ctx.signal.aborted || isAbortError(error)) {
      return;
    }
    throw error;
  } finally {
    live.stop();
  }
};

export const search: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const now = services.now();
  const limit = parsePositiveInt(flags.str("limit") ?? "100", "--limit", { min: 1, max: 500 });
  const all = flags.bool("all");
  const startDate = parseSince(flags.str("from") ?? "24h", now, "--from");
  const endDate = flags.has("to") ? parseSince(flags.str("to") ?? "", now, "--to") : undefined;
  if (endDate !== undefined && endDate < startDate) {
    throw new UsageError("--to is before --from.", { commandPath: [...ctx.def.path] });
  }
  const app = await ctx.app();
  const api = await ctx.api();

  const rows: LogRow[] = [];
  let cursor: string | null = flags.str("cursor") ?? null;
  const spinner = io.spinner("Searching the log");
  try {
    do {
      const page = await api.searchLogs(
        app.id,
        {
          startDate,
          ...(endDate ? { endDate } : {}),
          ...(flags.str("result") ? { result: flags.str("result") } : {}),
          ...(flags.str("license") ? { licenseKey: flags.str("license") } : {}),
          ...(flags.str("ip") ? { ip: flags.str("ip") } : {}),
          ...(flags.str("hwid") ? { hwid: flags.str("hwid") } : {}),
          limit: all ? 500 : Math.min(500, limit - rows.length),
          ...(cursor ? { cursor } : {})
        },
        ctx.signal
      );
      rows.push(...page.logs);
      cursor = page.cursor;
      if (all) {
        spinner.update(`Searching the log (${rows.length} rows so far)`);
      }
    } while (cursor !== null && (all || rows.length < limit));
  } finally {
    spinner.stop();
  }

  if (io.json) {
    io.printJson({ logs: rows, cursor });
    return;
  }
  if (rows.length === 0) {
    io.note("No log rows match.");
    return;
  }
  for (const row of rows) {
    printRow(io, row, true);
  }
  if (cursor !== null) {
    io.note(io.err.dim(`There are more. Next page: add --cursor ${cursor}   Everything: add --all`));
  }
};
