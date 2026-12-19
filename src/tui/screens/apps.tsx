import { Box, usePaste } from "ink";
import { useEffect, useState, type ReactNode } from "react";
import { appSecretRequired, SDK_WITHOUT_SECRET_VERSION, type AppDetail, type AppSummary, type Glance } from "../../api/types.js";
import { paintStatus, renderFields } from "../../core/output.js";
import { sanitizeInline } from "../../core/style.js";
import { formatDate, formatNumber, relativeTime } from "../../core/time.js";
import { padStart, truncate, width, wrapText } from "../../core/width.js";
import { cell, drawInput, editText, insertText, scrollTop, type EditState } from "../text.js";
import {
  Frame,
  Lines,
  listKey,
  statusLines,
  useLoad,
  useMemory,
  useScreenKeys,
  useSettled,
  useUi,
  type Hint,
  type Ui
} from "../ui.js";

const HINTS: Hint[] = [
  { keys: "↑↓", label: "move", help: "Move the selection (also j and k; g and G jump to the ends)" },
  { keys: "⏎", label: "licenses", help: "Open the app's licenses", needs: ["read:licenses"] },
  { keys: "t", label: "live log", help: "Follow the app's authentication log", needs: ["read:logs"] },
  { keys: "w", label: "webhooks", help: "The app's webhooks and their deliveries", needs: ["read:webhooks"] },
  { keys: "n", label: "new app", help: "Create an app", needs: ["write:apps"] },
  { keys: "/", label: "filter", help: "Filter the list by name" },
  { keys: "p", label: "pause", help: "Pause or resume the app: a paused app refuses every validation", needs: ["admin:apps"], quiet: true },
  { keys: "u", label: "default", help: "Make it the default app for `authforge` commands", quiet: true },
  { keys: "c", label: "copy ID", help: "Copy the app ID", quiet: true },
  { keys: "d", label: "delete", help: "Delete the app and stop all its licenses", needs: ["write:apps", "admin:apps"], quiet: true },
  { keys: "r", label: "refresh", help: "Load the list again", quiet: true }
];

function capText(value: number | null, per: string): string {
  return value === null ? "no cap" : `${formatNumber(value)} credits per ${per}`;
}

function detailLines(
  ui: Ui,
  app: AppSummary,
  detail: AppDetail | undefined,
  stats: NonNullable<Glance["apps"]>[number] | undefined,
  isDefault: boolean,
  paneWidth: number
): string[] {
  const { theme } = ui;
  const status = app.paused ? "paused" : "live";
  const lines = [
    theme.bold(truncate(sanitizeInline(app.name), paneWidth, theme.sym.ellipsis)),
    theme.dim(app.appId),
    "",
    ...renderFields(
      [
        ["Status", `${theme.dot(app.paused ? "warn" : "good")} ${paintStatus(status, status, theme)}`],
        ["Paused", detail?.pausedAt ? relativeTime(detail.pausedAt, ui.now()) : null],
        ["Reason", detail?.pauseReason ? sanitizeInline(detail.pauseReason) : null],
        ["Created", formatDate(app.createdAt)],
        ["App secret", detail ? (appSecretRequired(detail) ? "required" : "not required") : null],
        ["Hourly cap", detail ? capText(detail.maxCreditsPerHour, "hour") : null],
        ["Daily cap", detail ? capText(detail.maxCreditsPerDay, "day") : null],
        ["Offline self-serve", detail ? (detail.offlineSelfServe.enabled ? "on" : "off") : null],
        ["Webhooks", detail ? (detail.hasWebhooks ? "yes" : "none") : null],
        ["Signing key", detail?.signingKeyId ?? null],
        ["Default", isDefault ? "yes, for `authforge` commands" : null]
      ],
      theme
    )
  ];
  if (stats) {
    const { totalAuths, failureCount, uniqueHwids } = stats.stats24h;
    const rate = totalAuths > 0 ? ` (${((failureCount / totalAuths) * 100).toFixed(1)}%)` : "";
    lines.push(
      "",
      theme.dim("Last 24 hours"),
      ...renderFields(
        [
          ["Authentications", formatNumber(totalAuths)],
          ["Failed", failureCount > 0 ? theme.yellow(`${formatNumber(failureCount)}${rate}`) : "0"],
          ["Devices", formatNumber(uniqueHwids)],
          ["Problems", stats.problemCount === null ? null : stats.problemCount > 0 ? theme.yellow(formatNumber(stats.problemCount)) : "none"]
        ],
        theme
      )
    );
  }
  return lines;
}

export function AppsScreen(): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const apps = useLoad("apps", (api, signal) => api.apps(signal), { needs: ["read:apps"] });
  // One request for every app's day. Its limit is low, so it is asked once
  // and on refresh, and a refusal just leaves the numbers out.
  const glance = useLoad("glance", (api, signal) => api.glance(signal), { enabled: ui.can("read:apps") });
  const [index, setIndex] = useMemory("apps.index", 0);
  const [filter, setFilter] = useMemory<EditState>("apps.filter", { value: "", cursor: 0 });
  const [typing, setTyping] = useState(false);
  const [defaultId, setDefaultId] = useState<string | null>(null);

  useEffect(() => {
    void ui.services.config.defaultApp().then((saved) => setDefaultId(saved?.id ?? null));
  }, [ui.services]);

  const needle = filter.value.trim().toLowerCase();
  const all = apps.data ?? [];
  const shown = needle === "" ? all : all.filter((app) => app.name.toLowerCase().includes(needle));
  const at = Math.min(index, Math.max(0, shown.length - 1));
  const selected = shown[at];
  const settledId = useSettled(selected?.appId ?? null, 180);
  const detail = useLoad(`app:${settledId ?? "none"}`, (api, signal) => api.app(settledId as string, signal), {
    enabled: settledId !== null
  });

  const wide = ui.columns >= 92;
  const stacked = !wide && ui.bodyHeight >= 22;
  const listWidth = wide ? Math.min(46, Math.max(30, Math.floor(ui.columns * 0.4))) : ui.columns;
  const listHeight = stacked ? ui.bodyHeight - 12 : ui.bodyHeight;
  const rowsVisible = Math.max(1, listHeight - 2 - (typing || needle !== "" ? 1 : 0));

  const target = (): { appId: string; name: string } | null => (selected ? { appId: selected.appId, name: selected.name } : null);
  const reloadAll = (): void => {
    apps.reload();
    glance.reload();
    ui.refreshAccount();
  };

  const createApp = async (): Promise<void> => {
    if (!ui.need("write:apps")) {
      return;
    }
    const name = await ui.prompt({
      title: "New app",
      body: ["The name your customers never see: it is for you."],
      placeholder: "My Game",
      validate: (value) =>
        value === "" ? "Give the app a name." : Buffer.byteLength(value, "utf8") > 256 ? "At most 256 bytes." : null
    });
    if (name === null) {
      return;
    }
    const created = await ui.run("Creating the app", (api, signal) => api.createApp(name, signal), { needs: ["write:apps"] });
    if (!created) {
      return;
    }
    apps.reload();
    if (!appSecretRequired(created)) {
      // The program needs the app ID and the public key; the secret is for a
      // server of the seller's own, under its own heading.
      const wrap = (text: string): string[] => wrapText(text, Math.max(30, Math.min(72, ui.bodyWidth - 10)));
      await ui.info({
        title: `Created ${sanitizeInline(created.name)}`,
        lines: [
          ...renderFields(
            [
              ["App ID", created.appId],
              ["Public key", created.signingPublicKey]
            ],
            theme
          ),
          "",
          ...wrap(
            `Your program needs the App ID and the public key. Neither is a secret. A client without the app secret needs SDK version ${SDK_WITHOUT_SECRET_VERSION} or later.`
          ),
          "",
          theme.bold("App secret, for your own server"),
          ...renderFields([["App secret", created.appSecret]], theme),
          ...wrap(
            "This app does not require it, so leave it out of your program. It is for a server of your own that checks keys, such as a Discord bot. It is shown this once; if you need it later, rotate it in the dashboard, which cuts off no build while it is not required."
          )
        ],
        copy: { text: created.appSecret, what: "the app secret" }
      });
      return;
    }
    await ui.info({
      title: `Created ${sanitizeInline(created.name)}`,
      lines: [
        ...renderFields(
          [
            ["App ID", created.appId],
            ["App secret", created.appSecret],
            ["Public key", created.signingPublicKey]
          ],
          theme
        ),
        "",
        theme.yellow("The app secret is shown this once."),
        "Store it now: it cannot be read again, only rotated in the dashboard."
      ],
      copy: { text: created.appSecret, what: "the app secret" }
    });
  };

  const togglePause = async (): Promise<void> => {
    const app = selected;
    if (!app) {
      return;
    }
    // The row changes with the message, not a request later: a second p
    // straight after the first must act on what the screen says.
    const show = (paused: boolean): void => {
      const list = ui.cache.get("apps") as AppSummary[] | undefined;
      if (list) {
        ui.cache.set(
          "apps",
          list.map((item) => (item.appId === app.appId ? { ...item, paused } : item))
        );
      }
    };
    if (app.paused) {
      const resumed = await ui.run("Resuming", (api, signal) => api.unpauseApp(app.appId, signal).then(() => true), {
        needs: ["admin:apps"],
        done: `${sanitizeInline(app.name)} is live again.`
      });
      if (resumed) {
        show(false);
      }
    } else {
      if (!ui.need("admin:apps")) {
        return;
      }
      const ok = await ui.confirm({
        title: `Pause ${sanitizeInline(app.name)}?`,
        body: ["Every validation is refused until the app is resumed. Customers' software stops working."],
        danger: true
      });
      if (!ok) {
        return;
      }
      const paused = await ui.run("Pausing", (api, signal) => api.pauseApp(app.appId, undefined, signal).then(() => true), {
        needs: ["admin:apps"],
        done: `Paused ${sanitizeInline(app.name)}.`
      });
      if (paused) {
        show(true);
      }
    }
    ui.cache.delete(`app:${app.appId}`);
    reloadAll();
    detail.reload();
  };

  const deleteApp = async (): Promise<void> => {
    const app = selected;
    if (!app) {
      return;
    }
    if (!ui.need("write:apps", "admin:apps")) {
      return;
    }
    const name = sanitizeInline(app.name);
    const ok = await ui.confirm({
      title: `Delete ${name}?`,
      body: [
        "Every one of its licenses stops validating, at once and for every customer. This cannot be undone."
      ],
      danger: true,
      expect: name
    });
    if (!ok) {
      return;
    }
    const done = await ui.run("Deleting the app", (api, signal) => api.deleteApp(app.appId, signal), {
      needs: ["write:apps", "admin:apps"],
      done: `Deleted ${name}.`
    });
    if (done) {
      // Gone from the list with the message, not when the refresh returns.
      const list = ui.cache.get("apps") as AppSummary[] | undefined;
      if (list) {
        ui.cache.set(
          "apps",
          list.filter((item) => item.appId !== app.appId)
        );
      }
      if (defaultId === app.appId) {
        await ui.services.config.setDefaultApp(null);
        setDefaultId(null);
      }
      reloadAll();
    }
  };

  // A pasted name or key goes into the filter while it is being typed.
  usePaste(
    (text) => {
      setFilter(insertText(filter, text, 64));
      setIndex(0);
    },
    { isActive: typing && ui.modal === null }
  );

  useScreenKeys(
    "Apps",
    HINTS,
    (input, key) => {
      if (typing) {
        if (key.return || key.escape) {
          if (key.escape) {
            setFilter({ value: "", cursor: 0 });
          }
          setTyping(false);
        } else if (key.upArrow || key.downArrow) {
          setIndex(listKey(input, key, at, shown.length, rowsVisible) ?? at);
        } else {
          setFilter(editText(filter, input, key, 64));
          setIndex(0);
        }
        return true;
      }
      const moved = listKey(input, key, at, shown.length, rowsVisible);
      if (moved !== null) {
        setIndex(moved);
        return true;
      }
      if (key.escape && needle !== "") {
        setFilter({ value: "", cursor: 0 });
        return true;
      }
      const app = target();
      if (input === "/") {
        setTyping(true);
      } else if (input === "r") {
        reloadAll();
        detail.reload();
      } else if (input === "n") {
        void createApp();
      } else if (!app) {
        return false;
      } else if (key.return || input === "l" || key.rightArrow) {
        ui.push({ name: "licenses", app });
      } else if (input === "t") {
        ui.push({ name: "logs", app });
      } else if (input === "w") {
        ui.push({ name: "webhooks", app });
      } else if (input === "p") {
        void togglePause();
      } else if (input === "d") {
        void deleteApp();
      } else if (input === "c") {
        ui.copy(app.appId, "the app ID");
      } else if (input === "u") {
        void ui.services.config.setDefaultApp({ id: app.appId, name: app.name }).then(() => {
          setDefaultId(app.appId);
          ui.notify(`${sanitizeInline(app.name)} is now the default app for \`authforge\` commands.`, "ok");
        });
      } else {
        return false;
      }
      return true;
    },
    { typing, back: false }
  );

  const waiting = apps.data === undefined ? statusLines(ui, apps, "your apps") : null;
  let listLines: string[];
  if (waiting) {
    listLines = waiting;
  } else if (all.length === 0) {
    listLines = [
      "",
      "  No apps yet.",
      "",
      `  ${theme.dim("An app is one piece of software you license. Press")} ${theme.bold("n")} ${theme.dim("to create your first.")}`
    ];
  } else {
    const byId = new Map((glance.data?.apps ?? []).map((entry) => [entry.appId, entry]));
    const countWidth = Math.max(5, ...shown.map((app) => width(formatNumber(byId.get(app.appId)?.stats24h.totalAuths ?? 0))));
    const withCounts = glance.data?.apps !== undefined && listWidth >= 34;
    const nameWidth = Math.max(8, listWidth - 2 - 2 - 8 - (withCounts ? countWidth + 2 : 0) - 1);
    const top = scrollTop(at, at - Math.floor(rowsVisible / 2), rowsVisible, shown.length);
    listLines = [
      ` ${theme.dim(`  ${cell("App", nameWidth, "")}  ${cell("Status", 6, "")}${withCounts ? `  ${padStart("24 h", countWidth)}` : ""}`)}`,
      ...shown.slice(top, top + rowsVisible).map((app, offset) => {
        const active = top + offset === at;
        const status = app.paused ? "paused" : "live";
        const name = cell(sanitizeInline(app.name), nameWidth, theme.sym.ellipsis);
        const count = withCounts ? `  ${theme.dim(padStart(formatNumber(byId.get(app.appId)?.stats24h.totalAuths ?? 0), countWidth))}` : "";
        return ` ${active ? theme.accent(theme.sym.pointer) : " "} ${active ? theme.bold(name) : name}  ${paintStatus(status, cell(status, 6, ""), theme)}${count}`;
      })
    ];
    if (shown.length === 0) {
      listLines.push("", `   ${theme.dim("No app matches the filter.")}`);
    }
    if (typing || needle !== "") {
      while (listLines.length < listHeight - 1) {
        listLines.push("");
      }
      listLines[listHeight - 1] = typing
        ? ` ${theme.accent("/")} ${drawInput(filter, listWidth - 6, theme.cursor)}`
        : ` ${theme.dim(`/ ${filter.value}  (esc clears)`)}`;
    }
  }

  const paneWidth = wide ? ui.columns - listWidth - 3 : ui.columns - 2;
  const pane = selected
    ? detailLines(
        ui,
        selected,
        detail.data && detail.data.appId === selected.appId ? detail.data : undefined,
        glance.data?.apps?.find((entry) => entry.appId === selected.appId),
        defaultId === selected.appId,
        paneWidth
      )
    : [];

  const status =
    all.length === 0
      ? ""
      : `${formatNumber(shown.length)} ${shown.length === 1 ? "app" : "apps"}${needle !== "" ? ` of ${formatNumber(all.length)}` : ""}${
          apps.loading && apps.data !== undefined ? `  ${theme.sym.middot}  refreshing` : ""
        }`;

  return (
    <Frame crumbs={["Apps"]} hints={HINTS} status={status}>
      {wide ? (
        <Box flexDirection="row" width={ui.columns} height={ui.bodyHeight}>
          <Lines lines={listLines} width={listWidth} height={ui.bodyHeight} />
          <Lines lines={Array.from({ length: ui.bodyHeight }, () => theme.dim(theme.sym.vertical))} width={2} height={ui.bodyHeight} />
          <Lines lines={["", ...pane]} width={paneWidth} height={ui.bodyHeight} />
        </Box>
      ) : (
        <Box flexDirection="column" width={ui.columns} height={ui.bodyHeight}>
          <Lines lines={listLines} width={ui.columns} height={listHeight} />
          {stacked ? (
            <Lines lines={[theme.rule(ui.columns), ...pane.map((line) => ` ${line}`)]} width={ui.columns} height={12} />
          ) : null}
        </Box>
      )}
    </Frame>
  );
}
