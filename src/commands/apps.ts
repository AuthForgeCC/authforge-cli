import { appSecretRequired, SDK_WITHOUT_SECRET_VERSION, type AppSummary, type KillSwitch, type Variables } from "../api/types.js";
import { appLabel, type CommandContext, type Handler } from "../core/command.js";
import { CliError, UsageError } from "../core/errors.js";
import { paintStatus, printDone, printFields, printTable, type Column } from "../core/output.js";
import { confirm, confirmByTyping } from "../core/prompt.js";
import { sanitizeInline } from "../core/style.js";
import { formatDate, formatDateTime, formatNumber, parsePositiveInt, parseSince, relativeTime } from "../core/time.js";
import { checkVariables, formatValue, parseAssignments, valueType } from "../core/vars.js";

const MAX_CREDITS_CAP = 10_000_000;

export const list: Handler = async (ctx) => {
  const { io } = ctx;
  const api = await ctx.api();
  const apps = await io.task("Loading apps", () => api.apps(ctx.signal));
  if (io.json) {
    io.printJson({ apps });
    return;
  }
  if (apps.length === 0) {
    io.note("No apps yet. Create one with `authforge apps create <name>`.");
    return;
  }
  const defaultApp = await ctx.services.config.defaultApp();
  const columns: Column<AppSummary>[] = [
    { header: "Name", value: (app) => app.name, shrink: true, minWidth: 12 },
    {
      header: "Status",
      value: (app) => (app.paused ? "paused" : "live"),
      paint: (text, app, style) => paintStatus(app.paused ? "paused" : "live", text, style)
    },
    { header: "Created", value: (app) => formatDate(app.createdAt), drop: 1 },
    { header: "ID", value: (app) => app.appId, paint: (text, _app, style) => style.dim(text) },
    { header: "", value: (app) => (app.appId === defaultApp?.id ? "default" : ""), drop: 2 }
  ];
  printTable(io, apps, columns);
};

function capText(value: number | null, per: string): string {
  return value === null ? "no cap" : `${formatNumber(value)} credits per ${per}`;
}

export const show: Handler = async (ctx) => {
  const { io, services } = ctx;
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();
  const app = await io.task("Loading the app", () => api.app(ref.id, ctx.signal));
  if (io.json) {
    io.printJson(app);
    return;
  }
  const status = app.paused ? "paused" : "live";
  printFields(io, [
    ["Name", sanitizeInline(app.name) + (app.isDemoApp ? "  (the AuthForge demo app)" : "")],
    ["ID", app.appId],
    ["Status", paintStatus(status, status, io.out)],
    ["Paused", app.pausedAt ? `${formatDateTime(app.pausedAt)} (${relativeTime(app.pausedAt, services.now())})` : null],
    ["Pause reason", app.pauseReason ? sanitizeInline(app.pauseReason) : null],
    ["Kill switch", app.killSwitch?.on ? killSwitchText(app.killSwitch, services.now()) : null],
    ["Kill message", app.killSwitch?.on && app.killSwitch.message ? sanitizeInline(app.killSwitch.message) : null],
    ["Created", formatDate(app.createdAt)],
    ["App secret", appSecretRequired(app) ? "required" : "not required: the license key is enough"],
    ["Hourly cap", capText(app.maxCreditsPerHour, "hour")],
    ["Daily cap", capText(app.maxCreditsPerDay, "day")],
    ["Offline self-serve", app.offlineSelfServe.enabled ? "on" : "off"],
    ["Webhooks", app.hasWebhooks ? "yes" : "none"],
    ["Signing key ID", app.signingKeyId],
    ["Public key", app.signingPublicKey]
  ]);
};

export const create: Handler = async (ctx) => {
  const { io, services, flags } = ctx;
  const name = ctx.arg(0);
  if (name.trim() === "") {
    throw new UsageError("The app needs a name.", { commandPath: [...ctx.def.path] });
  }
  if (Buffer.byteLength(name, "utf8") > 256) {
    throw new UsageError("An app name can be at most 256 bytes.", { commandPath: [...ctx.def.path] });
  }
  const api = await ctx.api();
  const app = await io.task("Creating the app", () => api.createApp(name, ctx.signal));
  if (flags.bool("use")) {
    await services.config.setDefaultApp({ id: app.appId, name: app.name });
  }
  if (io.json) {
    io.printJson(app);
    return;
  }
  printDone(io, `Created ${io.out.bold(sanitizeInline(app.name))}`);
  if (appSecretRequired(app)) {
    printFields(io, [
      ["App ID", app.appId],
      ["App secret", app.appSecret],
      ["Public key", app.signingPublicKey],
      ["Signing key ID", app.signingKeyId]
    ]);
    io.warn("The app secret is shown this once. Store it now: it cannot be read again, only rotated in the dashboard.");
  } else {
    // The program needs the app ID and the public key; the secret is for a
    // server of the seller's own, so it stands apart, under its own heading.
    printFields(io, [
      ["App ID", app.appId],
      ["Public key", app.signingPublicKey],
      ["Signing key ID", app.signingKeyId]
    ]);
    io.note(
      io.err.dim(
        `Your program needs the App ID and the public key. Neither is a secret. A client without the app secret needs SDK version ${SDK_WITHOUT_SECRET_VERSION} or later.`
      )
    );
    // Piped, the output stays `label<TAB>value` lines that a script can read.
    if (io.stdoutIsTTY) {
      io.print();
      io.print(io.out.bold("App secret, for your own server"));
    }
    printFields(io, [["App secret", app.appSecret]]);
    io.note(
      io.err.dim(
        "This app does not require the app secret, so leave it out of your program. It is for a server of your own that checks keys, such as a Discord bot. It is shown this once; if you need it later, rotate it in the dashboard, which cuts off no build while the secret is not required."
      )
    );
  }
  if (flags.bool("use")) {
    io.note(io.err.dim("It is now the default app."));
  }
};

export const remove: Handler = async (ctx) => {
  const { io, services } = ctx;
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();
  // The real name, even when the app was given by ID: it is what gets typed.
  let name = ref.name;
  if (name === null && !ctx.yes) {
    name = (await api.app(ref.id, ctx.signal)).name;
  }
  await confirmByTyping(io, {
    yes: ctx.yes,
    warning: `Deleting ${io.err.bold(sanitizeInline(name ?? ref.id))} stops every one of its licenses from validating, at once and for every customer.`,
    expected: sanitizeInline(name ?? ref.id),
    noun: "app's name"
  });
  const result = await io.task("Deleting the app", () => api.deleteApp(ref.id, ctx.signal));
  const saved = await services.config.defaultApp();
  if (saved?.id === ref.id) {
    await services.config.setDefaultApp(null);
  }
  if (io.json) {
    io.printJson(result);
    return;
  }
  printDone(
    io,
    result.alreadyDeleted ? `${appLabel(ref)} was already deleted.` : `Deleted ${sanitizeInline(name ?? ref.id)}.`
  );
};

export const pause: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const ref = await ctx.app(ctx.args[0]);
  const reason = flags.str("reason");
  if (reason !== undefined && reason.length > 500) {
    throw new UsageError("--reason can be at most 500 characters.", { commandPath: [...ctx.def.path] });
  }
  const api = await ctx.api();
  await confirm(io, `Pause ${appLabel(ref)}? Every validation is refused until it is resumed.`, { yes: ctx.yes });
  const result = await io.task("Pausing", () => api.pauseApp(ref.id, reason, ctx.signal));
  if (io.json) {
    io.printJson(result);
    return;
  }
  printDone(io, `Paused ${appLabel(ref)}. Resume it with \`authforge apps unpause\`.`);
};

export const unpause: Handler = async (ctx) => {
  const { io } = ctx;
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();
  const result = await io.task("Resuming", () => api.unpauseApp(ref.id, ctx.signal));
  if (io.json) {
    io.printJson(result);
    return;
  }
  printDone(io, `${appLabel(ref)} is live again.`);
};

/** Longest message the server takes for a kill switch. */
const KILL_SWITCH_MESSAGE_MAX_LENGTH = 200;

function killSwitchText(killSwitch: KillSwitch, now: Date): string {
  return killSwitch.since ? `on since ${formatDateTime(killSwitch.since)} (${relativeTime(killSwitch.since, now)})` : "on";
}

/**
 * `apps kill-switch [app]` shows the switch, `--on` switches the app off for
 * its users (with `--message` for them), `--off` switches it back on.
 */
export const killSwitch: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const path = [...ctx.def.path];
  const on = flags.bool("on");
  const off = flags.bool("off");
  const message = flags.str("message")?.trim();
  if (on && off) {
    throw new UsageError("Give --on or --off, not both.", { commandPath: path });
  }
  if (message !== undefined && !on) {
    throw new UsageError("--message goes with --on.", { commandPath: path });
  }
  if (message !== undefined && message.length > KILL_SWITCH_MESSAGE_MAX_LENGTH) {
    throw new UsageError(`--message can be at most ${KILL_SWITCH_MESSAGE_MAX_LENGTH} characters.`, { commandPath: path });
  }
  // eslint-disable-next-line no-control-regex
  if (message !== undefined && /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(message)) {
    throw new UsageError("--message must be one line of plain text.", { commandPath: path });
  }
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();

  if (!on && !off) {
    const app = await io.task("Loading the app", () => api.app(ref.id, ctx.signal));
    const state: KillSwitch = app.killSwitch ?? { on: false, since: null, message: null };
    if (io.json) {
      io.printJson({ appId: app.appId, killSwitch: state });
      return;
    }
    printFields(io, [
      ["App", sanitizeInline(app.name)],
      ["Kill switch", state.on ? killSwitchText(state, services.now()) : "off"],
      ["Message", state.on && state.message ? sanitizeInline(state.message) : null]
    ]);
    return;
  }

  if (on) {
    await confirm(
      io,
      `Switch ${appLabel(ref)} off for its users? Every login, renewal and check-in is refused until you run this with --off.`,
      { yes: ctx.yes }
    );
  }
  const result = await io.task(on ? "Switching the app off" : "Switching the app back on", () =>
    api.setKillSwitch(ref.id, on ? { on: true, ...(message ? { message } : {}) } : { on: false }, ctx.signal)
  );
  if (io.json) {
    io.printJson(result);
    return;
  }
  printDone(
    io,
    on
      ? `The kill switch is on for ${appLabel(ref)}. Turn it off with \`authforge apps kill-switch --off\`.`
      : `The kill switch is off: ${appLabel(ref)} works for its users again.`
  );
};

function parseCap(raw: string, flag: string): number | null {
  if (raw === "none" || raw === "off" || raw === "0") {
    return null;
  }
  return parsePositiveInt(raw, flag, { min: 1, max: MAX_CREDITS_CAP });
}

export const set: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const changes: Parameters<Awaited<ReturnType<CommandContext["api"]>>["updateApp"]>[1] = {};
  const hour = flags.str("max-credits-hour");
  const day = flags.str("max-credits-day");
  const offline = flags.str("offline-self-serve");
  if (hour !== undefined) {
    changes.maxCreditsPerHour = parseCap(hour, "--max-credits-hour");
  }
  if (day !== undefined) {
    changes.maxCreditsPerDay = parseCap(day, "--max-credits-day");
  }
  if (offline !== undefined) {
    changes.offlineSelfServe = { enabled: offline === "on" };
  }
  if (Object.keys(changes).length === 0) {
    throw new UsageError("Nothing to change. Pass --max-credits-hour, --max-credits-day or --offline-self-serve.", {
      commandPath: [...ctx.def.path]
    });
  }
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();
  await io.task("Saving", () => api.updateApp(ref.id, changes, ctx.signal));
  if (io.json) {
    io.printJson({ ok: true, appId: ref.id, ...changes });
    return;
  }
  const said: string[] = [];
  if (changes.maxCreditsPerHour !== undefined) {
    said.push(`hourly cap: ${capText(changes.maxCreditsPerHour, "hour")}`);
  }
  if (changes.maxCreditsPerDay !== undefined) {
    said.push(`daily cap: ${capText(changes.maxCreditsPerDay, "day")}`);
  }
  if (changes.offlineSelfServe) {
    said.push(`offline self-serve: ${changes.offlineSelfServe.enabled ? "on" : "off"}`);
  }
  printDone(io, `${appLabel(ref)} ${io.out.sym.dash} ${said.join(", ")}`);
};

export const stats: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const period = (flags.str("period") ?? "24h") as "24h" | "7d";
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();
  const out = await io.task("Loading", () => api.appStats(ref.id, period, ctx.signal));
  if (io.json) {
    io.printJson(out);
    return;
  }
  const rate = out.totalAuths > 0 ? ` (${((out.failureCount / out.totalAuths) * 100).toFixed(1)}%)` : "";
  printFields(io, [
    ["App", appLabel(ref)],
    ["Period", period === "24h" ? "last 24 hours" : "last 7 days"],
    ["Authentications", formatNumber(out.totalAuths)],
    ["Succeeded", formatNumber(out.successCount)],
    ["Failed", `${formatNumber(out.failureCount)}${rate}`],
    ["Devices", formatNumber(out.uniqueHwids)]
  ]);
};

export const problems: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const since = parseSince(flags.str("since") ?? "24h", services.now(), "--since");
  const ref = await ctx.app(ctx.args[0]);
  const api = await ctx.api();
  const groups = await io.task("Loading", () => api.appProblems(ref.id, since, ctx.signal));
  if (io.json) {
    io.printJson({ problems: groups });
    return;
  }
  if (groups.length === 0) {
    io.note(`No failed authentications for ${appLabel(ref)} in that time.`);
    return;
  }
  type Row = (typeof groups)[number];
  const columns: Column<Row>[] = [
    { header: "Result", value: (g) => g.result, paint: (text, _g, style) => style.yellow(text) },
    { header: "License", value: (g) => g.licenseKey, middle: true, shrink: true, minWidth: 11 },
    { header: "Count", value: (g) => formatNumber(g.count), align: "right" },
    { header: "Last seen", value: (g) => relativeTime(g.lastSeen, services.now()) },
    { header: "Last device", value: (g) => g.lastHwid ?? "", shrink: true, drop: 1 }
  ];
  printTable(io, groups, columns);
  if (groups.length >= 20) {
    io.note(io.err.dim("Showing the 20 most recent groups. `authforge logs search` reads further back."));
  }
};

function printVariables(ctx: CommandContext, variables: Variables): void {
  const { io } = ctx;
  if (io.json) {
    io.printJson({ variables });
    return;
  }
  const rows = Object.entries(variables);
  if (rows.length === 0) {
    io.note("No variables.");
    return;
  }
  const columns: Column<(typeof rows)[number]>[] = [
    { header: "Name", value: ([name]) => name },
    { header: "Value", value: ([, value]) => formatValue(value), shrink: true, minWidth: 10 },
    { header: "Type", value: ([, value]) => valueType(value), paint: (text, _r, style) => style.dim(text) }
  ];
  printTable(io, rows, columns);
}

export const varsGet: Handler = async (ctx) => {
  const ref = await ctx.app();
  const api = await ctx.api();
  printVariables(ctx, await ctx.io.task("Loading", () => api.appVariables(ref.id, ctx.signal)));
};

export const varsSet: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const assigned = parseAssignments(ctx.args, flags.bool("string"));
  const ref = await ctx.app();
  const api = await ctx.api();
  const next = flags.bool("replace") ? assigned : { ...(await api.appVariables(ref.id, ctx.signal)), ...assigned };
  checkVariables(next);
  const saved = await io.task("Saving", () => api.setAppVariables(ref.id, next, ctx.signal));
  if (!io.json) {
    printDone(io, `${Object.keys(assigned).length === 1 ? "Variable" : "Variables"} saved on ${appLabel(ref)}.`);
  }
  printVariables(ctx, saved);
};

export const varsUnset: Handler = async (ctx) => {
  const { io } = ctx;
  const ref = await ctx.app();
  const api = await ctx.api();
  const current = await api.appVariables(ref.id, ctx.signal);
  const missing = ctx.args.filter((name) => !(name in current));
  if (missing.length === ctx.args.length) {
    throw new CliError({
      code: "variable_not_found",
      message: `${appLabel(ref)} has no variable named ${missing.map((name) => `"${name}"`).join(", ")}.`,
      exitCode: 4
    });
  }
  const next = Object.fromEntries(Object.entries(current).filter(([name]) => !ctx.args.includes(name)));
  const saved = await io.task("Saving", () => api.setAppVariables(ref.id, next, ctx.signal));
  if (!io.json) {
    printDone(io, `Removed ${ctx.args.filter((name) => name in current).join(", ")}.`);
    if (missing.length > 0) {
      io.note(io.err.dim(`Not set, so left alone: ${missing.join(", ")}`));
    }
  }
  printVariables(ctx, saved);
};
