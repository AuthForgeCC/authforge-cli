import { usePaste } from "ink";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../api/client.js";
import type { LogRow } from "../../api/types.js";
import { formatLogRow, isSuccess } from "../../commands/logs.js";
import type { CliError } from "../../core/errors.js";
import { isAbortError } from "../../core/errors.js";
import { renderFields } from "../../core/output.js";
import { sanitizeInline } from "../../core/style.js";
import { formatDateTime, formatNumber } from "../../core/time.js";
import { drawInput, editText, insertText, moveIndex, type EditState } from "../text.js";
import { Frame, Lines, statusLines, useScreenKeys, useSpinner, useUi, type AppTarget, type Hint } from "../ui.js";

const POLL_MS = 3_000;
const KEEP = 2_000;

const HINTS: Hint[] = [
  { keys: "space", label: "pause", help: "Pause or resume the stream; nothing is lost while paused" },
  { keys: "f", label: "failures", help: "Show only failed authentications, or everything" },
  { keys: "/", label: "filter", help: "Filter by license key, device, address or result" },
  { keys: "↑↓", label: "scroll", help: "Select a row (also j and k); the stream holds still while you look" },
  { keys: "⏎", label: "details", help: "Everything about the selected row" },
  { keys: "G", label: "newest", help: "Back to the newest row, following again" },
  { keys: "g", label: "oldest", help: "The oldest row that is loaded", quiet: true },
  { keys: "c", label: "copy key", help: "Copy the selected row's license key", quiet: true }
];

function matches(row: LogRow, needle: string): boolean {
  return [row.licenseKey, row.hwid, row.ip, row.result, row.source, row.sdk, row.detail].some(
    (value) => typeof value === "string" && value.toLowerCase().includes(needle)
  );
}

export function LogsScreen({ app }: { app: AppTarget }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [rows, setRows] = useState<LogRow[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<CliError | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [filter, setFilter] = useState<EditState>({ value: "", cursor: 0 });
  const [typing, setTyping] = useState(false);
  /** Null follows the newest row; a number holds the selection on that row. */
  const [selected, setSelected] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef({ ui, paused });
  latest.current = { ui, paused };
  const spinner = useSpinner(ready && !paused && error === null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const sleep = (ms: number): Promise<void> => latest.current.ui.services.sleep(ms, signal);
    let cursor: string | undefined;
    let failures = 0;

    const append = (more: readonly LogRow[]): void => {
      if (more.length > 0) {
        setRows((before) => [...before, ...more].slice(-KEEP));
      }
    };

    void (async () => {
      try {
        if (!latest.current.ui.can("read:logs")) {
          throw Object.assign(new Error("scope"), { scopeRefusal: true });
        }
        const first = await latest.current.ui.api.tailLogs(app.appId, { limit: 200 }, signal);
        append(first.logs);
        cursor = first.cursor;
        setReady(true);
        for (;;) {
          await sleep(POLL_MS);
          // Paused: keep the place, ask for nothing.
          if (latest.current.paused) {
            continue;
          }
          try {
            let page;
            do {
              page = await latest.current.ui.api.tailLogs(app.appId, { since: cursor, limit: 500 }, signal);
              append(page.logs);
              cursor = page.cursor;
            } while (page.hasMore);
            if (failures > 0) {
              failures = 0;
              setNote(null);
            }
          } catch (failure) {
            if (signal.aborted || !(failure instanceof ApiError)) {
              throw failure;
            }
            if (failure.status === 429) {
              const wait = failure.retryAfter ?? 60;
              setNote(`rate limited, continuing in ${wait} s`);
              await sleep(wait * 1_000);
              setNote(null);
            } else if (failure.status === 0 || failure.status >= 500) {
              failures += 1;
              setNote("connection lost, trying again");
              await sleep(Math.min(30, 2 ** failures) * 1_000);
            } else {
              throw failure;
            }
          }
        }
      } catch (failure) {
        if (signal.aborted || isAbortError(failure)) {
          return;
        }
        const explained = latest.current.ui.explain(failure, ["read:logs"]);
        if (!latest.current.ui.authFailed(explained)) {
          setError(explained);
        }
      }
    })();
    return () => controller.abort();
  }, [app.appId, attempt]);

  const needle = filter.value.trim().toLowerCase();
  const shown = useMemo(
    () => rows.filter((row) => (!failuresOnly || !isSuccess(row)) && (needle === "" || matches(row, needle))),
    [rows, failuresOnly, needle]
  );
  const visible = Math.max(1, ui.bodyHeight - (typing || needle !== "" ? 1 : 0));
  const at = selected === null ? shown.length - 1 : Math.min(selected, shown.length - 1);
  const following = selected === null;
  // Following: the newest rows fill the screen. Otherwise the selection stays in view.
  const top = following
    ? Math.max(0, shown.length - visible)
    : Math.max(0, Math.min(at - Math.floor(visible / 2), shown.length - visible));
  const current = at >= 0 ? shown[at] : undefined;
  const newer = following ? 0 : Math.max(0, shown.length - 1 - at);

  const showDetails = (row: LogRow): void => {
    void ui.info({
      title: `${row.result ?? "unknown"} ${theme.sym.middot} ${formatDateTime(row.timestamp)}`,
      lines: renderFields(
        [
          ["Time", row.timestamp],
          ["Result", isSuccess(row) ? theme.green(row.result ?? "") : theme.red(row.result ?? "unknown")],
          ["Source", row.source],
          ["License", row.licenseKey],
          ["Device", row.hwid ? sanitizeInline(row.hwid) : null],
          ["Address", row.ip],
          ["SDK", row.sdk ? sanitizeInline(row.sdk) : null],
          ["Events", typeof row.count === "number" && row.count > 1 ? `${row.count} (sampled heartbeats)` : null],
          ["Detail", row.detail ? sanitizeInline(row.detail) : null]
        ],
        theme
      ),
      ...(row.licenseKey ? { copy: { text: row.licenseKey, what: "the license key" } } : {})
    });
  };

  // A pasted name or key goes into the filter while it is being typed.
  usePaste(
    (text) => {
      setFilter(insertText(filter, text, 128));
      setSelected(null);
    },
    { isActive: typing && ui.modal === null }
  );

  useScreenKeys(
    "Live log",
    HINTS,
    (input, key) => {
      if (typing) {
        if (key.escape) {
          setFilter({ value: "", cursor: 0 });
          setTyping(false);
        } else if (key.return) {
          setTyping(false);
        } else {
          setFilter(editText(filter, input, key, 128));
          setSelected(null);
        }
        return true;
      }
      if (key.escape && (needle !== "" || !following)) {
        if (!following) {
          setSelected(null);
        } else {
          setFilter({ value: "", cursor: 0 });
        }
        return true;
      }
      if (input === " ") {
        setPaused(!paused);
      } else if (input === "f") {
        setFailuresOnly(!failuresOnly);
        setSelected(null);
      } else if (input === "/") {
        setTyping(true);
      } else if (input === "G" || key.end) {
        setSelected(null);
      } else if (input === "g" || key.home) {
        setSelected(0);
      } else if (key.upArrow || input === "k") {
        setSelected(moveIndex(at, -1, shown.length));
      } else if (key.downArrow || input === "j") {
        setSelected(at >= shown.length - 1 ? null : at + 1);
      } else if (key.pageUp) {
        setSelected(moveIndex(at, -(visible - 1), shown.length));
      } else if (key.pageDown) {
        setSelected(at + visible - 1 >= shown.length - 1 ? null : at + visible - 1);
      } else if (key.return && current) {
        showDetails(current);
      } else if (input === "c" && current?.licenseKey) {
        ui.copy(current.licenseKey, "the license key");
      } else if (input === "r" && error) {
        setError(null);
        setReady(false);
        setRows([]);
        setAttempt((n) => n + 1);
      } else {
        return false;
      }
      return true;
    },
    { typing }
  );

  let lines: string[];
  const waiting = error || !ready ? statusLines(ui, { error, loading: !ready }, "the log") : null;
  if (waiting) {
    lines = waiting;
  } else if (shown.length === 0) {
    lines = [
      "",
      rows.length === 0
        ? `  ${theme.dim("Nothing in the log yet. Authentications appear here as they happen.")}`
        : `  ${theme.dim("No row matches. Press f or esc to widen what is shown.")}`
    ];
  } else {
    lines = shown.slice(top, top + visible).map((row, offset) => {
      const line = formatLogRow(row, theme, Math.max(30, ui.columns - 3));
      return !following && top + offset === at ? ` ${theme.accent(theme.sym.pointer)} ${theme.bold(line)}` : `   ${line}`;
    });
  }
  if (typing || needle !== "") {
    while (lines.length < ui.bodyHeight - 1) {
      lines.push("");
    }
    lines[ui.bodyHeight - 1] = typing
      ? ` ${theme.accent("/")} ${drawInput(filter, ui.columns - 6, theme.cursor)}`
      : ` ${theme.dim(`/ ${filter.value}  (esc clears)`)}`;
  }

  const state = error
    ? ""
    : paused
      ? theme.yellow("paused")
      : !ready
        ? ""
        : following
          ? `${theme.accent(spinner)} ${theme.dim("live")}`
          : theme.yellow(`holding${newer > 0 ? `, ${formatNumber(newer)} newer below` : ""} (G follows again)`);
  const status = [
    state,
    ready ? theme.dim(`${formatNumber(shown.length)}${shown.length !== rows.length ? ` of ${formatNumber(rows.length)}` : ""} rows`) : "",
    failuresOnly ? theme.dim("failures only") : "",
    note ? theme.yellow(note) : ""
  ]
    .filter(Boolean)
    .join(theme.dim(`  ${theme.sym.middot}  `));

  return (
    <Frame crumbs={[sanitizeInline(app.name), "Live log"]} hints={HINTS} status={status}>
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
