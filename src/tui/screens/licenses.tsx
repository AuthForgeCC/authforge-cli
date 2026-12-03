import { usePaste } from "ink";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { License } from "../../api/types.js";
import { licenseColumns } from "../../commands/licenses.js";
import type { CliError } from "../../core/errors.js";
import { renderTable } from "../../core/output.js";
import { sanitizeInline } from "../../core/style.js";
import { formatNumber } from "../../core/time.js";
import { drawInput, editText, insertText, scrollTop, type EditState } from "../text.js";
import { Frame, Lines, listKey, statusLines, useMemory, useScreenKeys, useUi, type AppTarget, type Hint } from "../ui.js";
import { isLicenseAction, LICENSE_HINTS, licenseAction } from "./license-actions.js";

const PAGE = 100;
const STATUS_FILTERS = [null, "active", "revoked"] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number];

const HINTS: Hint[] = [
  { keys: "↑↓", label: "move", help: "Move the selection (also j and k; g and G jump to the ends)" },
  { keys: "⏎", label: "details", help: "Open the license" },
  { keys: "n", label: "new", help: "Create licenses", needs: ["write:licenses"] },
  ...LICENSE_HINTS,
  { keys: "/", label: "filter", help: "Filter what is loaded by key, label or email; enter looks an exact key up" },
  { keys: "f", label: "status", help: "Show all, only active, or only revoked licenses", quiet: true },
  { keys: "o", label: "open key", help: "Open a license by its key", quiet: true },
  { keys: "R", label: "refresh", help: "Load the list again", quiet: true }
];

interface Listing {
  rows: License[];
  cursor: string | null;
}

export function LicensesScreen({ app }: { app: AppTarget }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [statusFilter, setStatusFilter] = useMemory<StatusFilter>(`licenses.status:${app.appId}`, null);
  const cacheKey = `licenses:${app.appId}:${statusFilter ?? "all"}`;
  const [listing, setListing] = useState<Listing | undefined>(() => ui.cache.get(cacheKey) as Listing | undefined);
  const [error, setError] = useState<CliError | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [index, setIndex] = useMemory(`licenses.index:${app.appId}`, 0);
  const [filter, setFilter] = useMemory<EditState>(`licenses.filter:${app.appId}`, { value: "", cursor: 0 });
  const [typing, setTyping] = useState(false);
  const latest = useRef({ ui, listing });
  latest.current = { ui, listing };
  const inFlight = useRef<AbortController | null>(null);

  const store = (next: Listing): void => {
    latest.current.ui.cache.set(cacheKey, next);
    setListing(next);
  };

  const load = (more: boolean): void => {
    if (inFlight.current) {
      if (more) {
        return;
      }
      inFlight.current.abort();
    }
    if (!latest.current.ui.can("read:licenses")) {
      setError(latest.current.ui.explain(Object.assign(new Error("scope"), { scopeRefusal: true }), ["read:licenses"]));
      return;
    }
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setError(null);
    const before = more ? latest.current.listing : undefined;
    latest.current.ui.api
      .licenses(
        {
          appId: app.appId,
          limit: PAGE,
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(before?.cursor ? { cursor: before.cursor } : {})
        },
        controller.signal
      )
      .then(
        (page) => {
          if (controller.signal.aborted) {
            return;
          }
          const known = new Set((before?.rows ?? []).map((row) => row.licenseKey));
          store({ rows: [...(before?.rows ?? []), ...page.licenses.filter((row) => !known.has(row.licenseKey))], cursor: page.cursor });
        },
        (failure: unknown) => {
          if (controller.signal.aborted) {
            return;
          }
          const explained = latest.current.ui.explain(failure, ["read:licenses"]);
          if (!latest.current.ui.authFailed(explained)) {
            setError(explained);
          }
        }
      )
      .finally(() => {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setLoading(false);
        }
      });
  };

  useEffect(() => {
    setListing(latest.current.ui.cache.get(cacheKey) as Listing | undefined);
    load(false);
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey, reloads]);

  const needle = filter.value.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = listing?.rows ?? [];
    if (needle === "") {
      return all;
    }
    return all.filter(
      (row) =>
        row.licenseKey.toLowerCase().includes(needle) ||
        (row.label ?? "").toLowerCase().includes(needle) ||
        (row.email ?? "").toLowerCase().includes(needle)
    );
  }, [listing, needle]);

  const at = Math.min(index, Math.max(0, rows.length - 1));
  const selected = rows[at];
  const visible = Math.max(1, ui.bodyHeight - 1 - (typing || needle !== "" ? 1 : 0));

  // More is fetched as the selection nears the end of what is loaded.
  useEffect(() => {
    if (listing?.cursor && !loading && !error && at >= rows.length - Math.max(visible, 20)) {
      load(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, rows.length, listing?.cursor, loading, error, visible]);

  const table = useMemo(
    () => renderTable(rows, licenseColumns(ui.now(), theme), { columns: Math.max(30, ui.columns - 3), style: theme }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, ui.columns, theme]
  );

  const apply = (key: string, updated: License | null): void => {
    const current = latest.current.listing;
    if (!current) {
      return;
    }
    store({
      cursor: current.cursor,
      rows: updated === null ? current.rows.filter((row) => row.licenseKey !== key) : current.rows.map((row) => (row.licenseKey === key ? updated : row))
    });
    ui.cache.delete(`license:${key}`);
  };

  const openKey = async (): Promise<void> => {
    const key = await ui.prompt({
      title: "Open a license",
      body: ["The whole license key."],
      placeholder: "A3K9-BFWX-7NP2-QHDT",
      validate: (value) => (value === "" ? "Type or paste a license key." : null)
    });
    if (key !== null) {
      ui.push({ name: "license", app, licenseKey: key });
    }
  };

  // A pasted name or key goes into the filter while it is being typed.
  usePaste(
    (text) => {
      setFilter(insertText(filter, text, 128));
      setIndex(0);
    },
    { isActive: typing && ui.modal === null }
  );

  useScreenKeys(
    "Licenses",
    HINTS,
    (input, key) => {
      if (typing) {
        if (key.escape) {
          setFilter({ value: "", cursor: 0 });
          setTyping(false);
        } else if (key.return) {
          setTyping(false);
          // Nothing loaded matches, and it looks like a whole key: look it up.
          if (rows.length === 0 && filter.value.trim().length >= 8 && !/\s/.test(filter.value.trim())) {
            ui.push({ name: "license", app, licenseKey: filter.value.trim() });
          }
        } else if (key.upArrow || key.downArrow) {
          setIndex(listKey(input, key, at, rows.length, visible) ?? at);
        } else {
          setFilter(editText(filter, input, key, 128));
          setIndex(0);
        }
        return true;
      }
      const moved = listKey(input, key, at, rows.length, visible);
      if (moved !== null) {
        setIndex(moved);
        return true;
      }
      if (key.escape && needle !== "") {
        setFilter({ value: "", cursor: 0 });
        return true;
      }
      if (input === "/") {
        setTyping(true);
      } else if (input === "f") {
        setStatusFilter(STATUS_FILTERS[(STATUS_FILTERS.indexOf(statusFilter) + 1) % STATUS_FILTERS.length] ?? null);
        setIndex(0);
      } else if (input === "R") {
        ui.cache.delete(cacheKey);
        setReloads((n) => n + 1);
      } else if (input === "n") {
        if (ui.need("write:licenses")) {
          ui.push({ name: "new-license", app });
        }
      } else if (input === "o") {
        void openKey();
      } else if (key.return && selected) {
        ui.push({ name: "license", app, licenseKey: selected.licenseKey });
      } else if (selected && isLicenseAction(input)) {
        void licenseAction(ui, input, selected).then((updated) => {
          if (updated !== undefined) {
            apply(selected.licenseKey, updated);
          }
        });
      } else if (input === "r" && error) {
        setReloads((n) => n + 1);
      } else {
        return false;
      }
      return true;
    },
    { typing }
  );

  let lines: string[];
  const waiting = listing === undefined ? statusLines(ui, { error, loading: true }, "licenses") : null;
  if (waiting) {
    lines = waiting;
  } else if ((listing?.rows.length ?? 0) === 0) {
    lines = [
      "",
      statusFilter ? `  No ${statusFilter} licenses in this app.` : "  No licenses in this app yet.",
      "",
      `  ${theme.dim("Press")} ${theme.bold("n")} ${theme.dim("to create one")}${statusFilter ? theme.dim(", or f to change the status shown.") : theme.dim(".")}`
    ];
  } else {
    const top = scrollTop(at, at - Math.floor(visible / 2), visible, rows.length);
    lines = [
      `   ${table[0] ?? ""}`,
      ...table.slice(1 + top, 1 + top + visible).map((line, offset) =>
        top + offset === at ? ` ${theme.accent(theme.sym.pointer)} ${theme.bold(line)}` : `   ${line}`
      )
    ];
    if (rows.length === 0) {
      const looksLikeKey = filter.value.trim().length >= 8 && !/\s/.test(filter.value.trim());
      lines.push(
        "",
        `   ${theme.dim(`Nothing loaded matches.${looksLikeKey ? ` Press ${theme.sym.enter} to look "${filter.value.trim()}" up as a key.` : ""}`)}`
      );
    }
  }
  if (typing || needle !== "") {
    while (lines.length < ui.bodyHeight - 1) {
      lines.push("");
    }
    lines[ui.bodyHeight - 1] = typing
      ? ` ${theme.accent("/")} ${drawInput(filter, ui.columns - 6, theme.cursor)}`
      : ` ${theme.dim(`/ ${filter.value}  (esc clears)`)}`;
  }

  const total = listing?.rows.length ?? 0;
  const status = [
    total > 0 ? `${formatNumber(rows.length)}${needle !== "" ? ` of ${formatNumber(total)}` : ""} loaded${listing?.cursor ? ", more below" : ""}` : "",
    statusFilter ? `showing ${statusFilter}` : "",
    loading && listing !== undefined ? "loading" : "",
    error && listing !== undefined ? theme.red(error.message) : ""
  ]
    .filter(Boolean)
    .join(`  ${theme.sym.middot}  `);

  return (
    <Frame crumbs={[sanitizeInline(app.name), "Licenses"]} hints={HINTS} status={status}>
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
