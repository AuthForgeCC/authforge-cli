import type { Api } from "../api/endpoints.js";
import type { Delivery, Webhook } from "../api/types.js";
import { appLabel, type AppRef, type CommandContext, type Handler } from "../core/command.js";
import { CliError, Exit, UsageError } from "../core/errors.js";
import { paintStatus, printDone, printFields, printTable, type Column } from "../core/output.js";
import { confirm } from "../core/prompt.js";
import { sanitizeInline } from "../core/style.js";
import { formatDateTime, formatNumber, parsePositiveInt, parseSince, plural, relativeTime } from "../core/time.js";
import { WEBHOOK_EVENTS } from "./index.js";

/** How a webhook is doing, in one word. */
export function webhookState(webhook: Webhook): string {
  if (!webhook.enabled) {
    return webhook.disabledReason === "endpoint_failing" ? "switched off (failing)" : "off";
  }
  return webhook.deliveryState ?? "healthy";
}

function statePaint(webhook: Webhook): string {
  if (!webhook.enabled) {
    return "disabled";
  }
  return webhook.deliveryState === "healthy" || webhook.deliveryState === undefined ? "enabled" : "failed";
}

/** Finds the webhook a user means by its ID or the start of it. */
async function findWebhook(ctx: CommandContext, api: Api, app: AppRef, input: string): Promise<Webhook> {
  const all = await api.webhooks(app.id, ctx.signal);
  const wanted = input.trim().toLowerCase();
  const matches = all.filter((webhook) => webhook.webhookId.toLowerCase().startsWith(wanted));
  if (matches.length === 1) {
    return matches[0] as Webhook;
  }
  if (matches.length > 1) {
    throw new UsageError(`"${input}" matches ${matches.length} webhooks. Give more of the ID.`, {
      commandPath: [...ctx.def.path]
    });
  }
  throw new CliError({
    code: "webhook_not_found",
    message: `No webhook of ${appLabel(app)} has an ID starting with "${input}".`,
    hint: "List them with `authforge webhooks list`.",
    exitCode: Exit.notFound
  });
}

function parseEvents(ctx: CommandContext): string[] | undefined {
  const { flags } = ctx;
  if (flags.bool("all-events")) {
    return [...WEBHOOK_EVENTS];
  }
  const events = [...new Set(flags.list("event").flatMap((value) => value.split(",")).map((e) => e.trim()).filter(Boolean))];
  if (events.length === 0) {
    return undefined;
  }
  const unknown = events.filter((event) => !(WEBHOOK_EVENTS as readonly string[]).includes(event));
  if (unknown.length > 0) {
    throw new UsageError(`Not an event: ${unknown.join(", ")}.`, {
      hint: `The events are: ${WEBHOOK_EVENTS.join(", ")}.`,
      commandPath: [...ctx.def.path]
    });
  }
  return events;
}

export const list: Handler = async (ctx) => {
  const { io, services } = ctx;
  const app = await ctx.app();
  const api = await ctx.api();
  const all = await io.task("Loading webhooks", () => api.webhooks(app.id, ctx.signal));
  if (io.json) {
    io.printJson({ webhooks: all });
    return;
  }
  if (all.length === 0) {
    io.note(`${appLabel(app)} has no webhooks. Create one with \`authforge webhooks create <url> --all-events\`.`);
    return;
  }
  const columns: Column<Webhook>[] = [
    { header: "ID", value: (w) => w.webhookId.slice(0, 8) },
    { header: "URL", value: (w) => w.url, shrink: true, minWidth: 20 },
    { header: "State", value: webhookState, paint: (text, w, style) => paintStatus(statePaint(w), text, style) },
    { header: "Events", value: (w) => (w.events.length === WEBHOOK_EVENTS.length ? "all" : String(w.events.length)), drop: 2 },
    { header: "Format", value: (w) => w.format, drop: 3 },
    {
      header: "Last delivery",
      value: (w) =>
        w.lastDeliveryAt
          ? `${relativeTime(w.lastDeliveryAt, services.now())} (${w.lastDeliveryStatus === 0 ? "no answer" : w.lastDeliveryStatus})`
          : "never",
      drop: 1
    }
  ];
  printTable(io, all, columns);
};

export const create: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const url = ctx.arg(0);
  if (!/^https:\/\//i.test(url)) {
    throw new UsageError("The URL must start with https://.", { commandPath: [...ctx.def.path] });
  }
  const events = parseEvents(ctx);
  if (!events) {
    throw new UsageError("Say which events to send: --event <name> (repeatable), or --all-events.", {
      hint: `The events are: ${WEBHOOK_EVENTS.join(", ")}.`,
      commandPath: [...ctx.def.path]
    });
  }
  const app = await ctx.app();
  const api = await ctx.api();
  const webhook = await io.task("Creating the webhook", () =>
    api.createWebhook(
      app.id,
      {
        url,
        events,
        enabled: !flags.bool("disabled"),
        ...(flags.str("format") ? { format: flags.str("format") } : {})
      },
      ctx.signal
    )
  );
  if (io.json) {
    // `userId` is the account's internal ID; nobody needs it in a terminal log.
    const { userId: _userId, ...rest } = webhook;
    io.printJson(rest);
    return;
  }
  printDone(io, `Created a webhook for ${appLabel(app)}`);
  printFields(io, [
    ["ID", webhook.webhookId],
    ["URL", sanitizeInline(webhook.url)],
    ["Events", webhook.events.join(", ")],
    ["Format", webhook.format],
    ["Signing secret", webhook.format === "discord" ? null : (webhook.secret ?? null)]
  ]);
  if (webhook.format !== "discord" && webhook.secret) {
    io.warn("The signing secret is shown this once. Store it now; `authforge webhooks rotate-secret` makes a new one.");
  }
};

export const update: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const path = [...ctx.def.path];
  if (flags.bool("enable") && flags.bool("disable")) {
    throw new UsageError("Use --enable or --disable, not both.", { commandPath: path });
  }
  const events = parseEvents(ctx);
  const changes: { url?: string; events?: string[]; enabled?: boolean; format?: string } = {};
  const url = flags.str("url");
  if (url !== undefined) {
    if (!/^https:\/\//i.test(url)) {
      throw new UsageError("--url must start with https://.", { commandPath: path });
    }
    changes.url = url;
  }
  if (events) {
    changes.events = events;
  }
  if (flags.str("format")) {
    changes.format = flags.str("format") as string;
  }
  if (flags.bool("enable")) {
    changes.enabled = true;
  }
  if (flags.bool("disable")) {
    changes.enabled = false;
  }
  if (Object.keys(changes).length === 0) {
    throw new UsageError("Nothing to change. Pass --url, --event, --format, --enable or --disable.", { commandPath: path });
  }
  const app = await ctx.app();
  const api = await ctx.api();
  const webhook = await findWebhook(ctx, api, app, ctx.arg(0));
  await io.task("Saving", () => api.updateWebhook(app.id, webhook.webhookId, changes, ctx.signal));
  if (io.json) {
    io.printJson({ ok: true, webhookId: webhook.webhookId, ...changes });
    return;
  }
  printDone(io, `Webhook ${webhook.webhookId.slice(0, 8)} updated: ${Object.keys(changes).join(", ")}.`);
};

export const remove: Handler = async (ctx) => {
  const { io } = ctx;
  const app = await ctx.app();
  const api = await ctx.api();
  const webhook = await findWebhook(ctx, api, app, ctx.arg(0));
  await confirm(io, `Delete the webhook to ${sanitizeInline(webhook.url)}?`, { yes: ctx.yes });
  await io.task("Deleting", () => api.deleteWebhook(app.id, webhook.webhookId, ctx.signal));
  if (io.json) {
    io.printJson({ ok: true, webhookId: webhook.webhookId });
    return;
  }
  printDone(io, `Deleted the webhook to ${sanitizeInline(webhook.url)}.`);
};

export const test: Handler = async (ctx) => {
  const { io } = ctx;
  const app = await ctx.app();
  const api = await ctx.api();
  const webhook = await findWebhook(ctx, api, app, ctx.arg(0));
  const result = await io.task(`Sending a test event to ${sanitizeInline(webhook.url)}`, () =>
    api.testWebhook(app.id, webhook.webhookId, ctx.signal)
  );
  if (io.json) {
    io.printJson(result);
  } else if (result.ok) {
    printDone(io, `The endpoint answered ${result.status}.`);
  }
  if (!result.ok) {
    throw new CliError({
      code: "webhook_test_failed",
      message:
        result.status === 0
          ? "The endpoint did not answer (timeout after 5 s, connection refused, or a blocked address)."
          : `The endpoint answered ${result.status}; a 2xx was expected.`,
      hint: result.status >= 300 && result.status < 400 ? "Redirects are not followed: use the final URL." : undefined
    });
  }
};

export const rotateSecret: Handler = async (ctx) => {
  const { io } = ctx;
  const app = await ctx.app();
  const api = await ctx.api();
  const webhook = await findWebhook(ctx, api, app, ctx.arg(0));
  await confirm(
    io,
    `Make a new signing secret for the webhook to ${sanitizeInline(webhook.url)}? The old one works for 24 more hours.`,
    { yes: ctx.yes }
  );
  const result = await io.task("Rotating", () => api.rotateWebhookSecret(app.id, webhook.webhookId, ctx.signal));
  if (io.json) {
    io.printJson(result);
    return;
  }
  printDone(io, "New signing secret:");
  printFields(io, [
    ["Signing secret", result.secret],
    ["Old secret works until", formatDateTime(result.previousSecretExpiresAt)]
  ]);
  io.warn("The secret is shown this once. Store it now.");
};

function deliveryOutcome(delivery: Delivery): string {
  if (delivery.statusCode !== null && delivery.statusCode !== 0) {
    return String(delivery.statusCode);
  }
  return delivery.error ?? (delivery.attempts === 0 ? "" : "no answer");
}

export const deliveries: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const limit = parsePositiveInt(flags.str("limit") ?? "50", "--limit", { min: 1, max: 100 });
  const app = await ctx.app();
  const api = await ctx.api(["read:webhooks"]);
  const webhook = await findWebhook(ctx, api, app, ctx.arg(0));
  const page = await io.task("Loading deliveries", () =>
    api.deliveries(
      app.id,
      webhook.webhookId,
      {
        limit,
        ...(flags.str("status") ? { status: flags.str("status") } : {}),
        ...(flags.str("cursor") ? { cursor: flags.str("cursor") } : {})
      },
      ctx.signal
    )
  );
  if (io.json) {
    io.printJson(page);
    return;
  }
  if (page.deliveries.length === 0 && page.cursor === null) {
    io.note("No deliveries in the last 14 days match.");
    return;
  }
  const columns: Column<Delivery>[] = [
    { header: "When", value: (d) => relativeTime(d.eventTimestamp, services.now()) },
    { header: "Event", value: (d) => d.event },
    { header: "Status", value: (d) => d.status, paint: (text, d, style) => paintStatus(d.status, text, style) },
    { header: "Answer", value: deliveryOutcome },
    { header: "Tries", value: (d) => String(d.attempts), align: "right", drop: 2 },
    { header: "Took", value: (d) => (d.durationMs === null ? "" : `${formatNumber(d.durationMs)} ms`), align: "right", drop: 3 },
    { header: "ID", value: (d) => d.id, paint: (text, _d, style) => style.dim(text), drop: 1 }
  ];
  printTable(io, page.deliveries, columns);
  if (page.cursor !== null) {
    io.note(io.err.dim(`There are more. Next page: add --cursor ${page.cursor}`));
  }
};

export const replay: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const path = [...ctx.def.path];
  const deliveryId = ctx.args[1];
  const ranged = flags.has("from") || flags.has("to") || flags.has("status");
  if ((deliveryId !== undefined) === ranged) {
    throw new UsageError("Give one delivery ID, or a range with --from.", { commandPath: path });
  }
  const app = await ctx.app();
  const api = await ctx.api();
  const webhook = await findWebhook(ctx, api, app, ctx.arg(0));

  if (deliveryId !== undefined) {
    await io.task("Queuing the replay", () => api.replayDelivery(app.id, webhook.webhookId, deliveryId, ctx.signal));
    if (io.json) {
      io.printJson({ ok: true, queued: 1, deliveryId });
    } else {
      printDone(io, "Queued. It goes out within a few seconds.");
    }
    return;
  }

  if (!flags.has("from")) {
    throw new UsageError("A range needs --from.", { commandPath: path });
  }
  const now = services.now();
  const from = parseSince(flags.str("from") ?? "", now, "--from");
  const to = flags.has("to") ? parseSince(flags.str("to") ?? "", now, "--to") : now.toISOString();
  if (to < from) {
    throw new UsageError("--to is before --from.", { commandPath: path });
  }
  if (Date.parse(to) - Date.parse(from) > 14 * 86_400_000) {
    throw new UsageError("A range can span at most 14 days, the time deliveries are kept.", { commandPath: path });
  }
  let statuses: string[] | undefined;
  if (flags.has("status")) {
    statuses = [...new Set((flags.str("status") ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
    if (statuses.length === 0 || statuses.some((s) => s !== "failed" && s !== "waiting")) {
      throw new UsageError("--status takes failed, waiting, or both separated by a comma.", { commandPath: path });
    }
  }
  await confirm(io, `Send again every ${statuses?.join(" and ") ?? "failed and waiting"} delivery in that range?`, {
    yes: ctx.yes
  });
  const result = await io.task("Queuing replays", () =>
    api.replayDeliveries(app.id, webhook.webhookId, { from, to, ...(statuses ? { statuses } : {}) }, ctx.signal)
  );
  if (io.json) {
    io.printJson(result);
    return;
  }
  printDone(io, `Queued ${plural(result.queued, "delivery", "deliveries")}. They go out at about 20 a second.`);
  if (result.truncated && result.nextFrom) {
    io.note(io.err.dim(`That was the most one call queues. Continue with --from ${result.nextFrom}`));
  }
};
