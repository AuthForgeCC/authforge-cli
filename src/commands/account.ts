import { ApiError } from "../api/client.js";
import { Api } from "../api/endpoints.js";
import type { AccountSummary, KeyInfo } from "../api/types.js";
import {
  CLI_SCOPES,
  DEFAULT_SCOPES,
  EXPORT_SCOPE,
  parseScopes,
  SCOPE_HELP,
  startPairing,
  waitForApproval,
  type Scope
} from "../auth/pairing.js";
import { explainApiError, notSignedInError } from "../core/api-errors.js";
import { matchApp, type Handler } from "../core/command.js";
import { DASHBOARD_URL, DEFAULT_API_URL } from "../core/config.js";
import { CliError, Exit, UsageError } from "../core/errors.js";
import { paintStatus, printDone, printFields, printTable, type Column, type Field } from "../core/output.js";
import { multiSelect } from "../core/prompt.js";
import type { Services } from "../core/services.js";
import { sanitizeInline, type Style } from "../core/style.js";
import { formatCountdown, formatDate, formatNumber, relativeTime } from "../core/time.js";

function expiryText(expiresAt: string | null, now: Date): string {
  if (!expiresAt) {
    return "never";
  }
  return `${formatDate(expiresAt)} (${relativeTime(expiresAt, now)})`;
}

function creditsText(account: AccountSummary, style: Style): string {
  const parts = [`${formatNumber(account.creditBalance)} credits`];
  if (account.runwayDays !== null) {
    parts.push(`about ${formatNumber(account.runwayDays)} days at the current rate`);
  }
  if (account.creditsUsedToday > 0) {
    parts.push(`${formatNumber(account.creditsUsedToday)} used today`);
  }
  return parts.join(` ${style.sym.middot} `);
}

/**
 * Which scopes to ask for: the flag, a checklist on a terminal, or the defaults.
 *
 * `export:account` comes only from the flag, and only when the flag names it:
 * it is not among the scopes held now (a key that has it does not pass it on
 * to the next sign-in), and the checklist does not offer it.
 */
async function chooseScopes(services: Services, flag: string | undefined): Promise<Scope[]> {
  const { io } = services;
  const held = (await services.config.session())?.scopes.filter((scope): scope is Scope =>
    (CLI_SCOPES as readonly string[]).includes(scope)
  );
  const base = held && held.length > 0 ? held : DEFAULT_SCOPES;
  if (flag !== undefined) {
    const parsed = parseScopes(flag, base);
    if ("error" in parsed) {
      throw new UsageError(`--scopes: ${parsed.error}`, { commandPath: ["login"] });
    }
    return parsed.scopes;
  }
  if (!io.canPrompt || io.json) {
    return [...base];
  }
  const picked = await multiSelect(
    io,
    "What may this key do?",
    CLI_SCOPES.map((scope) => ({
      label: scope,
      value: scope,
      hint: SCOPE_HELP[scope],
      checked: base.includes(scope)
    }))
  );
  if (picked.length === 0) {
    throw new UsageError("A key needs at least one scope.", { commandPath: ["login"] });
  }
  return picked;
}

export const login: Handler = async (ctx) => {
  const { services, io, flags } = ctx;
  const style = io.err;

  if (services.env.AUTHFORGE_API_KEY?.trim()) {
    io.warn("AUTHFORGE_API_KEY is set and is used instead of a stored key. Unset it to use the key you pair now.");
  }

  const heldBefore = (await services.config.session())?.scopes ?? [];
  const scopes = await chooseScopes(services, flags.str("scopes"));
  const deviceName = flags.str("name") ?? services.hostname();
  const http = services.http();

  let start;
  try {
    start = await io.task("Asking AuthForge for a pairing code", () =>
      startPairing(http, { scopes, deviceName, clientVersion: services.version, signal: ctx.signal })
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) {
      throw new CliError({
        code: "rate_limited",
        message: "Too many pairing requests from this network.",
        hint: "Wait a minute and run `authforge login` again.",
        exitCode: Exit.rateLimited,
        status: 429
      });
    }
    // An API from before the export refuses a request that names a scope it does not know.
    if (error instanceof ApiError && error.status === 400 && scopes.includes(EXPORT_SCOPE) && /scope/i.test(error.message)) {
      throw new CliError({
        code: "export_scope_not_offered",
        message: `This AuthForge API does not offer the export scope (${EXPORT_SCOPE}) yet.`,
        hint: `Sign in without it for now: leave ${EXPORT_SCOPE} out of --scopes. \`authforge export\` works once the API has it.`,
        status: 400,
        cause: error
      });
    }
    throw error;
  }
  const clock = (): number => services.now().getTime();
  const startedAt = clock();

  const opened = flags.negated("browser") ? false : await services.openBrowser(start.verifyUrl);
  io.error("");
  io.error(`  ${style.dim("Code")}  ${style.bold(style.accent(start.userCode.split("").join(" ")))}`);
  io.error(`  ${style.dim("Link")}  ${style.underline(start.verifyUrl)}`);
  io.error("");
  io.error(
    opened
      ? "  Your browser should show the pairing page. Check the code, choose how long the key lives, and approve."
      : "  Open the link in a browser, check the code, choose how long the key lives, and approve."
  );
  if (scopes.includes(EXPORT_SCOPE)) {
    // The page shows an opt-in scope unticked even though it was asked for.
    io.error(`  To grant ${EXPORT_SCOPE}, tick "Export all account data" there: the page shows it unticked.`);
  }
  io.error("");

  const deadline = startedAt + start.expiresIn * 1_000;
  const waiting = io.liveLine(
    (frame) =>
      `${style.accent(frame)} Waiting for approval ${style.dim(`${style.sym.middot} the code expires in ${formatCountdown(deadline - clock())}`)}`
  );
  let result;
  try {
    result = await waitForApproval(http, start, { sleep: services.sleep, now: clock, signal: ctx.signal, startedAt });
  } finally {
    waiting.stop();
  }

  if (result.status === "denied") {
    throw new CliError({ code: "pairing_denied", message: "The request was refused on the pairing page. Nothing was stored." });
  }
  if (result.status === "expired") {
    throw new CliError({
      code: "pairing_expired",
      message: "The code expired before it was approved.",
      hint: `Run \`authforge login\` again. If the pairing page said the account already has 25 keys, revoke one at ${DASHBOARD_URL}/api-keys first.`
    });
  }

  const { choice, replacedOld } = await services.saveLogin(result);

  // The key's real prefix and the account's email, for the summary. Signing in
  // has succeeded whether or not this extra look works.
  let info: KeyInfo | null = null;
  try {
    info = await new Api(services.http(result.apiKey)).keyInfo(ctx.signal);
    if (info.key.prefix) {
      await services.config.setSession({
        storage: choice.backend.kind,
        prefix: info.key.prefix,
        scopes: result.scopes,
        expiresAt: result.expiresAt,
        savedAt: services.now().toISOString()
      });
      services.resetSession();
    }
  } catch {
    info = null;
  }

  const notGranted = scopes.filter((scope) => !result.scopes.includes(scope));
  const email = info?.account?.email ?? null;

  if (io.json) {
    io.printJson({
      signedIn: true,
      email,
      key: { prefix: info?.key.prefix ?? null, name: info?.key.name ?? null },
      scopes: result.scopes,
      notGranted,
      expiresAt: result.expiresAt,
      storage: choice.backend.kind
    });
    return;
  }

  printDone(io, email ? `Signed in as ${io.out.bold(sanitizeInline(email))}` : "Signed in");
  printFields(io, [
    ["Scopes", result.scopes.join(", ")],
    ["Expires", expiryText(result.expiresAt, services.now())],
    ["Stored in", choice.backend.label]
  ]);
  const otherNotGranted = notGranted.filter((scope) => scope !== EXPORT_SCOPE);
  if (otherNotGranted.length > 0) {
    io.note(style.dim(`Not granted (unticked on the pairing page): ${otherNotGranted.join(", ")}`));
  }
  if (notGranted.includes(EXPORT_SCOPE)) {
    // Shown unticked there even when asked for, so this is the usual way to miss it.
    io.warn(
      `${EXPORT_SCOPE} was not granted: "Export all account data" was not ticked on the pairing page, where it starts unticked. \`authforge export\` needs it.`
    );
  }
  if (choice.fallbackReason) {
    io.note(style.dim(`The key went to a file because ${choice.fallbackReason}.`));
  }
  if (replacedOld) {
    io.note(style.dim("The key this replaces has been revoked."));
  }
  if (heldBefore.includes(EXPORT_SCOPE) && !scopes.includes(EXPORT_SCOPE)) {
    io.note(
      style.dim(
        `The key before this one had ${EXPORT_SCOPE}; this one does not, because that scope is asked for only by name. To have it again: authforge login --scopes +${EXPORT_SCOPE}`
      )
    );
  }
};

export const logout: Handler = async (ctx) => {
  const { services, io } = ctx;
  const result = await io.task("Signing out", () => services.logout());
  const envKey = Boolean(services.env.AUTHFORGE_API_KEY?.trim());

  if (io.json) {
    io.printJson({
      signedOut: result.wasSignedIn,
      revoked: result.revoked,
      ...(result.revokeError ? { warning: result.revokeError.message } : {})
    });
  } else if (!result.wasSignedIn) {
    io.print("Not signed in; nothing to remove.");
  } else if (result.revoked) {
    printDone(io, "Signed out. The key was revoked and removed from this machine.");
  } else {
    printDone(io, "The key was removed from this machine.");
  }
  if (result.revokeError) {
    io.warn(
      `The key could not be revoked on the server (${result.revokeError.message}) Revoke it at ${DASHBOARD_URL}/api-keys.`
    );
  }
  if (envKey) {
    io.note(io.err.dim("AUTHFORGE_API_KEY is still set in this shell; commands will keep using that key."));
  }
};

export const whoami: Handler = async (ctx) => {
  const { services, io } = ctx;
  const session = await services.session();
  if (!session) {
    throw notSignedInError();
  }
  const api = await ctx.api();
  const info = await io.task("Looking up the key", () => api.keyInfo(ctx.signal));
  const scopes = info.key.scopes ?? [];

  let account: AccountSummary | null = null;
  if (scopes.includes("read:account") || scopes.includes("*")) {
    try {
      account = await api.account(ctx.signal);
    } catch (error) {
      if (!(error instanceof ApiError)) {
        throw error;
      }
      io.warn(`The balance could not be read: ${explainApiError(error).message}`);
    }
  }

  // Keep what is remembered about the stored key in step with the server.
  if (session.meta && session.source !== "env") {
    await services.config.setSession({
      ...session.meta,
      prefix: info.key.prefix ?? session.meta.prefix,
      scopes,
      expiresAt: info.key.expiresAt
    });
  }

  if (io.json) {
    io.printJson({
      key: info.key,
      account: info.account || account ? { email: info.account?.email ?? null, ...(account ?? {}) } : null,
      storage: session.source,
      apiUrl: services.apiUrl
    });
    return;
  }

  const style = io.out;
  const prefix = info.key.prefix ? `${info.key.prefix}${style.sym.ellipsis}` : "(no prefix)";
  const fields: Field[] = [
    ["Account", info.account ? sanitizeInline(info.account.email ?? "(no email)") : null],
    ["Credits", account ? creditsText(account, style) : null],
    ["Key", info.key.name ? `${prefix}  ${style.dim(sanitizeInline(info.key.name))}` : prefix],
    ["Scopes", scopes.join(", ") || "none"],
    ["Expires", expiryText(info.key.expiresAt, services.now())],
    ["Stored in", session.storageLabel],
    ["API", services.apiUrl === DEFAULT_API_URL ? null : services.apiUrl]
  ];
  printFields(io, fields);
  if (!info.account) {
    io.note(io.err.dim("The account's email and balance need the read:account scope."));
  }
};

export const status: Handler = async (ctx) => {
  const { io, services } = ctx;
  const api = await ctx.api();
  const glance = await io.task("Loading", () => api.glance(ctx.signal));
  if (io.json) {
    io.printJson(glance);
    return;
  }
  if (glance.account) {
    io.print(creditsText(glance.account, io.out));
    if (glance.account.autoRefillEnabled) {
      io.print(io.out.dim("Auto-refill is on."));
    }
  }
  const apps = glance.apps ?? [];
  if (glance.apps) {
    if (glance.account && apps.length > 0) {
      io.print("");
    }
    if (apps.length === 0) {
      io.print("No apps yet. Create one with `authforge apps create <name>`.");
    } else {
      type Row = (typeof apps)[number];
      const columns: Column<Row>[] = [
        { header: "App", value: (app) => app.name, shrink: true, minWidth: 12 },
        {
          header: "Status",
          value: (app) => (app.paused ? "paused" : "live"),
          paint: (text, app, style) => paintStatus(app.paused ? "paused" : "live", text, style)
        },
        { header: "Auths 24h", value: (app) => formatNumber(app.stats24h.totalAuths), align: "right" },
        {
          header: "Failed",
          value: (app) => formatNumber(app.stats24h.failureCount),
          align: "right",
          paint: (text, app, style) => (app.stats24h.failureCount > 0 ? style.yellow(text) : text)
        },
        { header: "Devices", value: (app) => formatNumber(app.stats24h.uniqueHwids), align: "right", drop: 1 },
        {
          header: "Problems",
          value: (app) => (app.problemCount === null ? "" : formatNumber(app.problemCount)),
          align: "right",
          drop: 2
        }
      ];
      printTable(io, apps, columns);
    }
  }
  if (!glance.account && !glance.apps) {
    io.print("This key can see neither the account nor the apps.");
  }
  const expiresAt = glance.key.expiresAt;
  if (expiresAt && Date.parse(expiresAt) - services.now().getTime() < 7 * 86_400_000) {
    io.note(io.err.dim(`The key expires ${relativeTime(expiresAt, services.now())}. Run \`authforge login\` to renew it.`));
  }
};

export const use: Handler = async (ctx) => {
  const { services, io, flags } = ctx;
  if (flags.bool("clear")) {
    await services.config.setDefaultApp(null);
    if (io.json) {
      io.printJson({ defaultApp: null });
    } else {
      printDone(io, "No default app any more.");
    }
    return;
  }
  const wanted = ctx.args[0];
  if (wanted === undefined) {
    const current = await services.config.defaultApp();
    if (io.json) {
      io.printJson({ defaultApp: current });
    } else if (current) {
      io.print(`${sanitizeInline(current.name)}  ${io.out.dim(current.id)}`);
    } else {
      io.print("No default app. Set one with `authforge use <app>`.");
    }
    return;
  }
  const api = await ctx.api();
  const app = matchApp(await io.task("Looking up the app", () => api.apps(ctx.signal)), wanted);
  await services.config.setDefaultApp({ id: app.appId, name: app.name });
  if (io.json) {
    io.printJson({ defaultApp: { id: app.appId, name: app.name } });
  } else {
    printDone(io, `Commands now work on ${io.out.bold(sanitizeInline(app.name))} ${io.out.dim(app.appId)}`);
  }
};
