import { useMemo, type ReactNode } from "react";
import type { Delivery, Webhook } from "../../api/types.js";
import { WEBHOOK_EVENTS } from "../../commands/index.js";
import { webhookState } from "../../commands/webhooks.js";
import { paintStatus, renderFields, renderTable, type Column } from "../../core/output.js";
import { sanitize, sanitizeInline } from "../../core/style.js";
import { formatDateTime, formatNumber, relativeTime } from "../../core/time.js";
import { wrapText } from "../../core/width.js";
import { scrollTop } from "../text.js";
import { Frame, Lines, listKey, statusLines, useLoad, useMemory, useScreenKeys, useUi, type AppTarget, type Hint } from "../ui.js";

const READ = ["read:webhooks"] as const;
const WRITE = ["write:webhooks"] as const;

const HINTS: Hint[] = [
  { keys: "↑↓", label: "move", help: "Move the selection" },
  { keys: "⏎", label: "deliveries", help: "What was sent to the webhook in the last 14 days" },
  { keys: "t", label: "test", help: "Send a test event and show what the endpoint answers", needs: WRITE },
  { keys: "n", label: "new", help: "Create a webhook", needs: WRITE },
  { keys: "e", label: "on/off", help: "Switch the webhook on or off", needs: WRITE },
  { keys: "o", label: "rotate secret", help: "Make a new signing secret; the old one works 24 more hours", needs: WRITE, quiet: true },
  { keys: "d", label: "delete", help: "Delete the webhook", needs: WRITE, quiet: true },
  { keys: "r", label: "refresh", help: "Load the list again", quiet: true }
];

function paintState(webhook: Webhook): string {
  if (!webhook.enabled) {
    return "disabled";
  }
  return webhook.deliveryState === undefined || webhook.deliveryState === "healthy" ? "enabled" : "failed";
}

export function WebhooksScreen({ app }: { app: AppTarget }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const loaded = useLoad(`webhooks:${app.appId}`, (api, signal) => api.webhooks(app.appId, signal), { needs: READ });
  const [index, setIndex] = useMemory(`webhooks.index:${app.appId}`, 0);
  const hooks = loaded.data ?? [];
  const at = Math.min(index, Math.max(0, hooks.length - 1));
  const selected = hooks[at];
  const visible = Math.max(1, ui.bodyHeight - 1);

  const table = useMemo(() => {
    const columns: Column<Webhook>[] = [
      { header: "URL", value: (w) => w.url, shrink: true, minWidth: 20 },
      { header: "State", value: webhookState, paint: (text, w, style) => paintStatus(paintState(w), text, style) },
      { header: "Events", value: (w) => (w.events.length === WEBHOOK_EVENTS.length ? "all" : String(w.events.length)), drop: 2 },
      { header: "Format", value: (w) => w.format, drop: 3 },
      {
        header: "Last delivery",
        value: (w) =>
          w.lastDeliveryAt
            ? `${relativeTime(w.lastDeliveryAt, ui.now())} (${w.lastDeliveryStatus === 0 ? "no answer" : w.lastDeliveryStatus})`
            : "never",
        drop: 1
      }
    ];
    return renderTable(hooks, columns, { columns: Math.max(30, ui.columns - 3), style: theme });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hooks, ui.columns, theme]);

  const showSecret = (title: string, secret: string, extra: string[] = []): Promise<void> =>
    ui.info({
      title,
      lines: [
        ...renderFields([["Signing secret", secret]], theme),
        ...extra,
        "",
        theme.yellow("The secret is shown this once."),
        "Store it now: it cannot be read again, only rotated."
      ],
      copy: { text: secret, what: "the signing secret" }
    });

  const create = async (): Promise<void> => {
    if (!ui.need(...WRITE)) {
      return;
    }
    const url = await ui.prompt({
      title: "New webhook",
      body: ["Where events are sent: an https URL the internet can reach. A Discord webhook URL works too."],
      placeholder: "https://example.com/hooks/authforge",
      validate: (value) => (/^https:\/\/[^\s/]+/i.test(value) ? null : "The URL must start with https://.")
    });
    if (url === null) {
      return;
    }
    const picked = await ui.checklist({
      title: "Which events?",
      items: WEBHOOK_EVENTS.map((event) => ({ label: event, checked: true }))
    });
    if (picked === null) {
      return;
    }
    const events = picked.map((i) => WEBHOOK_EVENTS[i] as string);
    const created = await ui.run("Creating the webhook", (api, signal) => api.createWebhook(app.appId, { url, events }, signal), {
      needs: WRITE
    });
    if (!created) {
      return;
    }
    loaded.reload();
    if (created.format !== "discord" && created.secret) {
      await showSecret("Webhook created", created.secret);
    } else {
      ui.notify("Webhook created.", "ok");
    }
  };

  const act = async (input: string, webhook: Webhook): Promise<void> => {
    const url = sanitizeInline(webhook.url);
    if (input === "t") {
      const result = await ui.run("Sending a test event", (api, signal) => api.testWebhook(app.appId, webhook.webhookId, signal), {
        needs: WRITE
      });
      if (result) {
        ui.notify(
          result.ok
            ? `The endpoint answered ${result.status}.`
            : result.status === 0
              ? "The endpoint did not answer (timeout, refused, or a blocked address)."
              : `The endpoint answered ${result.status}; a 2xx was expected.`,
          result.ok ? "ok" : "error"
        );
        loaded.reload();
      }
    } else if (input === "e") {
      const done = await ui.run(
        webhook.enabled ? "Switching off" : "Switching on",
        (api, signal) => api.updateWebhook(app.appId, webhook.webhookId, { enabled: !webhook.enabled }, signal),
        { needs: WRITE, done: webhook.enabled ? "Switched off: no events are sent." : "Switched on." }
      );
      if (done) {
        loaded.reload();
      }
    } else if (input === "o") {
      if (!ui.need(...WRITE)) {
        return;
      }
      if (webhook.format === "discord") {
        ui.notify("Discord webhooks are not signed, so there is no secret to rotate.", "info");
        return;
      }
      const ok = await ui.confirm({
        title: "Make a new signing secret?",
        body: [`For ${url}. The old secret keeps working for 24 hours, so you can change your endpoint without missing events.`]
      });
      if (!ok) {
        return;
      }
      const rotated = await ui.run("Rotating", (api, signal) => api.rotateWebhookSecret(app.appId, webhook.webhookId, signal), { needs: WRITE });
      if (rotated) {
        await showSecret("New signing secret", rotated.secret, renderFields([["Old secret works until", formatDateTime(rotated.previousSecretExpiresAt)]], theme));
      }
    } else if (input === "d") {
      if (!ui.need(...WRITE)) {
        return;
      }
      const ok = await ui.confirm({ title: "Delete this webhook?", body: [url, "Events stop being sent to it. Its delivery history goes with it."], danger: true });
      if (!ok) {
        return;
      }
      const done = await ui.run("Deleting", (api, signal) => api.deleteWebhook(app.appId, webhook.webhookId, signal), {
        needs: WRITE,
        done: "Webhook deleted."
      });
      if (done) {
        loaded.reload();
      }
    }
  };

  useScreenKeys("Webhooks", HINTS, (input, key) => {
    const moved = listKey(input, key, at, hooks.length, visible);
    if (moved !== null) {
      setIndex(moved);
    } else if (input === "r") {
      loaded.reload();
    } else if (input === "n") {
      void create();
    } else if (!selected) {
      return false;
    } else if (key.return || key.rightArrow) {
      ui.push({ name: "deliveries", app, webhook: selected });
    } else if (["t", "e", "o", "d"].includes(input)) {
      void act(input, selected);
    } else {
      return false;
    }
    return true;
  });

  let lines: string[];
  const waiting = loaded.data === undefined ? statusLines(ui, loaded, "webhooks") : null;
  if (waiting) {
    lines = waiting;
  } else if (hooks.length === 0) {
    lines = [
      "",
      "  This app has no webhooks.",
      "",
      `  ${theme.dim("A webhook tells your server when a license is created, revoked or used. Press")} ${theme.bold("n")} ${theme.dim("to add one.")}`
    ];
  } else {
    const top = scrollTop(at, at - Math.floor(visible / 2), visible, hooks.length);
    lines = [
      `   ${table[0] ?? ""}`,
      ...table.slice(1 + top, 1 + top + visible).map((line, offset) =>
        top + offset === at ? ` ${theme.accent(theme.sym.pointer)} ${theme.bold(line)}` : `   ${line}`
      )
    ];
    if (selected && ui.bodyHeight - lines.length >= 5) {
      lines.push(
        "",
        ...renderFields(
          [
            ["Events", wrapText(selected.events.join(", "), Math.max(20, ui.columns - 16)).join("\n")],
            ["ID", theme.dim(selected.webhookId)],
            ["Failing since", selected.failingSince ? formatDateTime(selected.failingSince) : null]
          ],
          theme,
          "   "
        )
      );
    }
  }

  return (
    <Frame
      crumbs={[sanitizeInline(app.name), "Webhooks"]}
      hints={HINTS}
      status={hooks.length > 0 ? `${hooks.length} ${hooks.length === 1 ? "webhook" : "webhooks"}${loaded.loading ? `  ${theme.sym.middot}  refreshing` : ""}` : ""}
    >
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}

const DELIVERY_HINTS: Hint[] = [
  { keys: "↑↓", label: "move", help: "Move the selection" },
  { keys: "⏎", label: "details", help: "The payload, and what the endpoint answered" },
  { keys: "p", label: "send again", help: "Send the selected delivery again", needs: WRITE },
  { keys: "f", label: "failed only", help: "Show only failed deliveries, or all" },
  { keys: "r", label: "refresh", help: "Load the list again", quiet: true }
];

function answerText(delivery: Delivery): string {
  if (delivery.statusCode !== null && delivery.statusCode !== 0) {
    return String(delivery.statusCode);
  }
  return delivery.error ?? (delivery.attempts === 0 ? "" : "no answer");
}

export function DeliveriesScreen({ app, webhook }: { app: AppTarget; webhook: Webhook }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [failedOnly, setFailedOnly] = useMemory(`deliveries.failed:${webhook.webhookId}`, false);
  const loaded = useLoad(
    `deliveries:${webhook.webhookId}:${failedOnly ? "failed" : "all"}`,
    (api, signal) => api.deliveries(app.appId, webhook.webhookId, { limit: 100, ...(failedOnly ? { status: "failed" } : {}) }, signal),
    { needs: READ }
  );
  const [index, setIndex] = useMemory(`deliveries.index:${webhook.webhookId}`, 0);
  const list = loaded.data?.deliveries ?? [];
  const at = Math.min(index, Math.max(0, list.length - 1));
  const selected = list[at];
  const visible = Math.max(1, ui.bodyHeight - 1);

  const table = useMemo(() => {
    const columns: Column<Delivery>[] = [
      { header: "When", value: (d) => relativeTime(d.eventTimestamp, ui.now()) },
      { header: "Event", value: (d) => d.event },
      { header: "Status", value: (d) => d.status, paint: (text, d, style) => paintStatus(d.status, text, style) },
      { header: "Answer", value: answerText, shrink: true, minWidth: 6 },
      { header: "Tries", value: (d) => String(d.attempts), align: "right", drop: 2 },
      { header: "Took", value: (d) => (d.durationMs === null ? "" : `${formatNumber(d.durationMs)} ms`), align: "right", drop: 1 }
    ];
    return renderTable(list, columns, { columns: Math.max(30, ui.columns - 3), style: theme });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, ui.columns, theme]);

  const showDetails = (delivery: Delivery): void => {
    const body = (text: string | null): string[] => {
      if (!text) {
        return [];
      }
      let pretty = text;
      try {
        pretty = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Not JSON: shown as it came.
      }
      return sanitize(pretty)
        .split("\n")
        .flatMap((line) => wrapText(line, Math.max(30, ui.bodyWidth - 12)));
    };
    void ui.info({
      title: `${delivery.event} ${theme.sym.middot} ${delivery.status}`,
      lines: [
        ...renderFields(
          [
            ["Event time", formatDateTime(delivery.eventTimestamp)],
            ["Last attempt", delivery.lastAttemptAt ? formatDateTime(delivery.lastAttemptAt) : null],
            ["Next attempt", delivery.nextAttemptAt ? formatDateTime(delivery.nextAttemptAt) : null],
            ["Answer", answerText(delivery)],
            ["Attempts", String(delivery.attempts)],
            ["Sent again", delivery.replayedAt ? formatDateTime(delivery.replayedAt) : null],
            ["ID", theme.dim(delivery.id)]
          ],
          theme
        ),
        ...(delivery.payload ? ["", theme.dim("Payload"), ...body(delivery.payload)] : []),
        ...(delivery.responseBody ? ["", theme.dim("The endpoint answered"), ...body(delivery.responseBody)] : [])
      ],
      ...(delivery.payload ? { copy: { text: delivery.payload, what: "the payload" } } : {})
    });
  };

  useScreenKeys("Deliveries", DELIVERY_HINTS, (input, key) => {
    const moved = listKey(input, key, at, list.length, visible);
    if (moved !== null) {
      setIndex(moved);
    } else if (input === "r") {
      loaded.reload();
    } else if (input === "f") {
      setFailedOnly(!failedOnly);
      setIndex(0);
    } else if (key.return && selected) {
      showDetails(selected);
    } else if (input === "p" && selected) {
      void ui
        .run("Queuing", (api, signal) => api.replayDelivery(app.appId, webhook.webhookId, selected.id, signal).then(() => true), {
          needs: WRITE,
          done: "Queued. It goes out within a few seconds; press r to see the result."
        })
        .then(() => undefined);
    } else {
      return false;
    }
    return true;
  });

  let lines: string[];
  const waiting = loaded.data === undefined ? statusLines(ui, loaded, "deliveries") : null;
  if (waiting) {
    lines = waiting;
  } else if (list.length === 0) {
    lines = ["", `  ${theme.dim(failedOnly ? "No failed deliveries in the last 14 days." : "Nothing was sent to this webhook in the last 14 days.")}`];
  } else {
    const top = scrollTop(at, at - Math.floor(visible / 2), visible, list.length);
    lines = [
      `   ${table[0] ?? ""}`,
      ...table.slice(1 + top, 1 + top + visible).map((line, offset) =>
        top + offset === at ? ` ${theme.accent(theme.sym.pointer)} ${theme.bold(line)}` : `   ${line}`
      )
    ];
  }

  return (
    <Frame
      crumbs={[sanitizeInline(app.name), "Webhooks", sanitizeInline(webhook.url.replace(/^https:\/\//, ""))]}
      hints={DELIVERY_HINTS}
      status={[list.length > 0 ? `${list.length} deliveries${loaded.data?.cursor ? ", newest 100" : ""}` : "", failedOnly ? "failed only" : ""]
        .filter(Boolean)
        .join(`  ${theme.sym.middot}  `)}
    >
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
