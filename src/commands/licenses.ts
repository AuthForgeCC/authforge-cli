import { ApiError } from "../api/client.js";
import type { Api } from "../api/endpoints.js";
import { boundDevices, effectiveStatus, type License, type Variables } from "../api/types.js";
import { explainApiError } from "../core/api-errors.js";
import { appLabel, type CommandContext, type Handler } from "../core/command.js";
import { CliError, Exit, UsageError } from "../core/errors.js";
import { paintStatus, printDone, printFields, printTable, type Column } from "../core/output.js";
import { confirm } from "../core/prompt.js";
import { sanitizeInline, type Style } from "../core/style.js";
import {
  formatDate,
  formatDateTime,
  parseExpiryInput,
  parsePositiveInt,
  plural,
  relativeTime
} from "../core/time.js";
import { checkVariables, formatValue, parseAssignments, valueType } from "../core/vars.js";

const DAY_MS = 86_400_000;

export function devicesText(license: License, style: Style): string {
  const bound = boundDevices(license).length;
  if (license.unlimitedHwidSlots === true) {
    return "unlimited";
  }
  return `${bound}${style.unicode ? " / " : "/"}${license.maxHwidSlots ?? 1}`;
}

export function expiresText(license: License): string {
  return license.expiresAt ? formatDate(license.expiresAt) : "never";
}

export function licenseColumns(now: Date, style: Style): Column<License>[] {
  return [
    { header: "Key", value: (l) => l.licenseKey, middle: true },
    {
      header: "Status",
      value: (l) => effectiveStatus(l, now),
      paint: (text, l, s) => paintStatus(effectiveStatus(l, now), text, s)
    },
    { header: "Expires", value: expiresText },
    { header: "Devices", value: (l) => devicesText(l, style) },
    { header: "Label", value: (l) => l.label ?? "", shrink: true, minWidth: 8, drop: 2 },
    { header: "Email", value: (l) => l.email ?? "", shrink: true, minWidth: 10, drop: 1 },
    { header: "Created", value: (l) => formatDate(l.createdAt), drop: 3 }
  ];
}

export const list: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const limit = parsePositiveInt(flags.str("limit") ?? "50", "--limit", { min: 1, max: 200 });
  const all = flags.bool("all");
  const status = flags.str("status");
  const app = await ctx.app();
  const api = await ctx.api();

  const licenses: License[] = [];
  let cursor: string | null = flags.str("cursor") ?? null;
  const spinner = io.spinner("Loading licenses");
  try {
    // A page can come back short and still have more behind it, so keep
    // asking until the page is full or the list ends.
    do {
      const page = await api.licenses(
        {
          appId: app.id,
          ...(status ? { status } : {}),
          limit: all ? 200 : Math.min(200, limit - licenses.length),
          ...(cursor ? { cursor } : {})
        },
        ctx.signal
      );
      licenses.push(...page.licenses);
      cursor = page.cursor;
      if (all) {
        spinner.update(`Loading licenses (${licenses.length} so far)`);
      }
    } while (cursor !== null && (all || licenses.length < limit));
  } finally {
    spinner.stop();
  }

  if (io.json) {
    io.printJson({ licenses, cursor });
    return;
  }
  if (licenses.length === 0) {
    io.note(status ? `No ${status} licenses in ${appLabel(app)}.` : `No licenses in ${appLabel(app)} yet.`);
    return;
  }
  printTable(io, licenses, licenseColumns(services.now(), io.out));
  if (cursor !== null) {
    io.note(io.err.dim(`There are more. Next page: add --cursor ${cursor}   Everything: add --all`));
  }
};

function printLicense(ctx: CommandContext, license: License): void {
  const { io, services } = ctx;
  const now = services.now();
  const status = effectiveStatus(license, now);
  const devices = boundDevices(license);
  const variables = Object.entries(license.variables ?? {});
  printFields(io, [
    ["Key", io.out.bold(license.licenseKey)],
    ["Status", paintStatus(status, status, io.out)],
    [
      "Expires",
      license.expiresAt
        ? `${formatDateTime(license.expiresAt)} (${relativeTime(license.expiresAt, now)})`
        : "never"
    ],
    ["Devices", devicesText(license, io.out)],
    ["Bound to", devices.length > 0 ? devices.map(sanitizeInline).join("\n") : null],
    ["Label", license.label ? sanitizeInline(license.label) : null],
    ["Email", license.email ? sanitizeInline(license.email) : null],
    ["Created", formatDateTime(license.createdAt)],
    ["App", license.appId],
    ["Import", typeof license.importId === "string" ? license.importId : null],
    [
      "Variables",
      variables.length > 0
        ? variables.map(([name, value]) => `${sanitizeInline(name)} = ${sanitizeInline(formatValue(value))}`).join("\n")
        : null
    ]
  ]);
}

export const show: Handler = async (ctx) => {
  const { io } = ctx;
  const api = await ctx.api();
  const license = await io.task("Loading the license", () => api.license(ctx.arg(0), ctx.signal));
  if (io.json) {
    io.printJson(license);
    return;
  }
  printLicense(ctx, license);
};

export const create: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const path = [...ctx.def.path];
  const quantity = parsePositiveInt(flags.str("quantity") ?? "1", "--quantity", { min: 1, max: 100 });
  const devices = parsePositiveInt(flags.str("devices") ?? "1", "--devices", { min: 1, max: 16 });
  const unlimited = flags.bool("unlimited-devices");
  if (unlimited && flags.has("devices")) {
    throw new UsageError("Use --devices or --unlimited-devices, not both.", { commandPath: path });
  }
  if (flags.has("days") && flags.has("expires")) {
    throw new UsageError("Use --days or --expires, not both.", { commandPath: path });
  }
  let expiresAt: string | null = null;
  if (flags.has("days")) {
    const days = parsePositiveInt(flags.str("days") ?? "", "--days", { min: 1, max: 36_500 });
    expiresAt = new Date(services.now().getTime() + days * DAY_MS).toISOString();
  } else if (flags.has("expires")) {
    expiresAt = parseExpiryInput(flags.str("expires") ?? "", "--expires");
  }
  const label = flags.str("label");
  if (label !== undefined && label.length > 128) {
    throw new UsageError("--label can be at most 128 characters.", { commandPath: path });
  }
  const email = flags.str("email");
  if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new UsageError(`--email: "${email}" is not an email address.`, { commandPath: path });
  }

  const app = await ctx.app();
  const api = await ctx.api();
  const created = await io.task(quantity === 1 ? "Creating the license" : `Creating ${quantity} licenses`, () =>
    api.createLicenses(
      {
        appId: app.id,
        quantity,
        expiresAt,
        maxHwidSlots: devices,
        ...(unlimited ? { unlimitedHwidSlots: true } : {}),
        ...(label ? { label } : {}),
        ...(email ? { email } : {})
      },
      ctx.newIdempotencyKey(),
      ctx.signal
    )
  );

  if (io.json) {
    io.printJson(created);
    return;
  }
  if (!io.stdoutIsTTY) {
    // For `KEY=$(authforge licenses create ...)`.
    for (const license of created.licenses) {
      io.print(license.licenseKey);
    }
    return;
  }
  const first = created.licenses[0];
  printDone(
    io,
    `Created ${plural(created.licenses.length, "license")} for ${appLabel(app)} ${io.out.dim(
      `${io.out.sym.middot} expires ${first ? expiresText(first) : "never"} ${io.out.sym.middot} ${
        unlimited ? "unlimited devices" : plural(devices, "device")
      }`
    )}`
  );
  for (const license of created.licenses) {
    io.print(`  ${io.out.bold(license.licenseKey)}`);
  }
};

/** Errors that will repeat for every remaining key: stop instead of failing each one. */
function isFatal(error: ApiError): boolean {
  return (
    error.status === 0 ||
    error.status === 401 ||
    error.status === 429 ||
    error.status >= 500 ||
    error.code === "insufficient_scope" ||
    error.code.startsWith("account_")
  );
}

/**
 * Applies one change to each key given. With several keys a key that fails
 * does not stop the rest; the command reports every outcome and exits non-zero
 * if any failed.
 */
async function forEachKey(
  ctx: CommandContext,
  options: {
    working: string;
    done: (license: License | null, key: string) => string;
    apply: (api: Api, key: string) => Promise<License | null>;
  }
): Promise<void> {
  const { io } = ctx;
  const keys = [...new Set(ctx.args)];
  const api = await ctx.api();

  if (keys.length === 1) {
    const key = keys[0] as string;
    const license = await io.task(options.working, () => options.apply(api, key));
    if (io.json) {
      io.printJson({ ok: true, licenseKey: key, ...(license ? { license } : {}) });
    } else {
      printDone(io, options.done(license, key));
    }
    return;
  }

  const results: { licenseKey: string; ok: boolean; license?: License; error?: { code: string; message: string } }[] = [];
  const spinner = io.spinner(options.working);
  try {
    for (const [index, key] of keys.entries()) {
      spinner.update(`${options.working} (${index + 1} of ${keys.length})`);
      try {
        const license = await options.apply(api, key);
        results.push({ licenseKey: key, ok: true, ...(license ? { license } : {}) });
        if (!io.json) {
          printDone(io, options.done(license, key));
        }
      } catch (error) {
        if (!(error instanceof ApiError) || isFatal(error)) {
          throw error;
        }
        const explained = explainApiError(error);
        results.push({ licenseKey: key, ok: false, error: { code: explained.code, message: explained.message } });
        if (!io.json) {
          io.error(`${io.err.red(io.err.sym.cross)} ${key}: ${explained.message}`);
        }
      }
    }
  } finally {
    spinner.stop();
  }

  const failed = results.filter((result) => !result.ok).length;
  if (io.json) {
    io.printJson({ ok: failed === 0, results });
  }
  if (failed > 0) {
    throw new CliError({
      code: "partial_failure",
      message: `${failed} of ${keys.length} failed.`,
      exitCode: results.every((r) => r.ok || r.error?.code === "not_found") ? Exit.notFound : Exit.failure
    });
  }
}

function countText(ctx: CommandContext): string {
  const count = new Set(ctx.args).size;
  return count === 1 ? (ctx.args[0] as string) : `${count} licenses`;
}

export const revoke: Handler = async (ctx) => {
  await confirm(ctx.io, `Revoke ${countText(ctx)}? ${new Set(ctx.args).size === 1 ? "It stops" : "They stop"} validating until activated again.`, {
    yes: ctx.yes
  });
  await forEachKey(ctx, {
    working: "Revoking",
    done: (_license, key) => `Revoked ${key}`,
    apply: (api, key) => api.updateLicense(key, { action: "revoke" }, ctx.signal)
  });
};

export const activate: Handler = async (ctx) => {
  const now = ctx.services.now();
  await forEachKey(ctx, {
    working: "Activating",
    done: (license, key) =>
      license && effectiveStatus(license, now) === "expired"
        ? `Activated ${key}, but it expired on ${expiresText(license)}: extend it to make it work again`
        : `Activated ${key}`,
    apply: (api, key) => api.updateLicense(key, { action: "activate" }, ctx.signal)
  });
};

export const resetHwid: Handler = async (ctx) => {
  await confirm(
    ctx.io,
    `Forget the devices bound to ${countText(ctx)}? The next devices to use ${new Set(ctx.args).size === 1 ? "it" : "them"} take the seats.`,
    { yes: ctx.yes }
  );
  await forEachKey(ctx, {
    working: "Resetting devices",
    done: (_license, key) => `Devices reset on ${key}`,
    apply: (api, key) => api.updateLicense(key, { action: "reset-hwid" }, ctx.signal)
  });
};

export const signOut: Handler = async (ctx) => {
  await confirm(
    ctx.io,
    `Sign ${countText(ctx)} out everywhere? Every running copy has to log in with the key again; the ${new Set(ctx.args).size === 1 ? "license stays" : "licenses stay"} active.`,
    { yes: ctx.yes }
  );
  await forEachKey(ctx, {
    working: "Signing out",
    done: (_license, key) => `Signed out everywhere: ${key}`,
    apply: (api, key) => api.updateLicense(key, { action: "sign-out" }, ctx.signal)
  });
};

export const remove: Handler = async (ctx) => {
  await confirm(ctx.io, `Delete ${countText(ctx)} for good? This cannot be undone.`, { yes: ctx.yes });
  await forEachKey(ctx, {
    working: "Deleting",
    done: (_license, key) => `Deleted ${key}`,
    apply: async (api, key) => {
      await api.deleteLicense(key, ctx.signal);
      return null;
    }
  });
};

export const extend: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const path = [...ctx.def.path];
  const key = ctx.arg(0);
  if (flags.has("days") === flags.has("until")) {
    throw new UsageError("Say how far: --days <n> to add days, or --until <date> to set the expiry.", {
      commandPath: path
    });
  }
  const api = await ctx.api();
  let expiresAt: string;
  let before: string | null | undefined;
  if (flags.has("until")) {
    expiresAt = parseExpiryInput(flags.str("until") ?? "", "--until");
  } else {
    const days = parsePositiveInt(flags.str("days") ?? "", "--days", { min: 1, max: 36_500 });
    const current = await io.task("Loading the license", () => api.license(key, ctx.signal));
    before = current.expiresAt;
    if (!current.expiresAt) {
      throw new CliError({
        code: "license_never_expires",
        message: `${key} never expires, so there is nothing to extend.`,
        hint: "--until <date> would give it an expiry date; that cannot be undone through the API."
      });
    }
    const now = services.now().getTime();
    const from = Math.max(now, Date.parse(current.expiresAt));
    expiresAt = new Date(from + days * DAY_MS).toISOString();
  }
  const license = await io.task("Saving", () => api.updateLicense(key, { action: "extend", expiresAt }, ctx.signal));
  if (io.json) {
    io.printJson({ ok: true, licenseKey: key, license });
    return;
  }
  printDone(
    io,
    `${key} now expires ${formatDateTime(license?.expiresAt ?? expiresAt)}${
      before ? io.out.dim(` (was ${formatDateTime(before)})`) : ""
    }`
  );
  if (license && license.status === "revoked") {
    io.note(io.err.dim("It is still revoked: `authforge licenses activate` makes it work again."));
  }
};

export const setDevices: Handler = async (ctx) => {
  const { io } = ctx;
  const key = ctx.arg(0);
  const count = parsePositiveInt(ctx.arg(1), "<count>", { min: 1, max: 16 });
  const api = await ctx.api();
  const license = await io.task("Saving", () =>
    api.updateLicense(key, { action: "set-hwid-slots", maxHwidSlots: count }, ctx.signal)
  );
  if (io.json) {
    io.printJson({ ok: true, licenseKey: key, license });
    return;
  }
  const bound = license ? boundDevices(license).length : 0;
  printDone(io, `${key} may now be used on ${plural(count, "device")}.`);
  if (bound > count) {
    io.note(io.err.dim(`${bound} devices are bound; the ${count} bound most recently keep working.`));
  }
};

export const setEmail: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const path = [...ctx.def.path];
  const key = ctx.arg(0);
  const email = ctx.args[1];
  const clear = flags.bool("clear");
  if (clear === (email !== undefined)) {
    throw new UsageError("Give the email address, or --clear to remove it.", { commandPath: path });
  }
  if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new UsageError(`"${email}" is not an email address.`, { commandPath: path });
  }
  const api = await ctx.api();
  const stored = await io.task("Saving", () => api.setLicenseEmail(key, clear ? null : (email as string), ctx.signal));
  if (io.json) {
    io.printJson({ ok: true, licenseKey: key, email: stored });
    return;
  }
  printDone(io, stored ? `${key} now belongs to ${sanitizeInline(stored)}.` : `Email removed from ${key}.`);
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
  const api = await ctx.api();
  printVariables(ctx, await ctx.io.task("Loading", () => api.licenseVariables(ctx.arg(0), ctx.signal)));
};

export const varsSet: Handler = async (ctx) => {
  const { io, flags } = ctx;
  const key = ctx.arg(0);
  const assigned = parseAssignments(ctx.args.slice(1), flags.bool("string"));
  const api = await ctx.api();
  const next = flags.bool("replace") ? assigned : { ...(await api.licenseVariables(key, ctx.signal)), ...assigned };
  checkVariables(next);
  const saved = await io.task("Saving", () => api.setLicenseVariables(key, next, ctx.signal));
  if (!io.json) {
    printDone(io, `${Object.keys(assigned).length === 1 ? "Variable" : "Variables"} saved on ${key}.`);
  }
  printVariables(ctx, saved);
};

export const varsUnset: Handler = async (ctx) => {
  const { io } = ctx;
  const key = ctx.arg(0);
  const names = ctx.args.slice(1);
  const api = await ctx.api();
  const current = await api.licenseVariables(key, ctx.signal);
  const missing = names.filter((name) => !(name in current));
  if (missing.length === names.length) {
    throw new CliError({
      code: "variable_not_found",
      message: `${key} has no variable named ${missing.map((name) => `"${name}"`).join(", ")}.`,
      exitCode: Exit.notFound
    });
  }
  const next = Object.fromEntries(Object.entries(current).filter(([name]) => !names.includes(name)));
  const saved = await io.task("Saving", () => api.setLicenseVariables(key, next, ctx.signal));
  if (!io.json) {
    printDone(io, `Removed ${names.filter((name) => name in current).join(", ")}.`);
    if (missing.length > 0) {
      io.note(io.err.dim(`Not set, so left alone: ${missing.join(", ")}`));
    }
  }
  printVariables(ctx, saved);
};
