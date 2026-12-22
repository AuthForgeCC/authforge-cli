import { randomUUID } from "node:crypto";
import type { Api } from "../api/endpoints.js";
import type { AppSummary } from "../api/types.js";
import type { CommandDef, Flags } from "./args.js";
import { CliError, Exit, UsageError } from "./errors.js";
import type { Io } from "./io.js";
import { select } from "./prompt.js";
import type { Services } from "./services.js";
import { sanitizeInline } from "./style.js";

export type Handler = (ctx: CommandContext) => Promise<void>;
export type Command = CommandDef<Handler>;

export interface AppRef {
  id: string;
  /** Null when the app was given by ID and never looked up. */
  name: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAppId(text: string): boolean {
  return UUID.test(text);
}

function describe(apps: readonly AppSummary[]): string {
  return apps.map((app) => `  ${sanitizeInline(app.name)}  ${app.appId}`).join("\n");
}

/**
 * Finds the app a user means by an ID, a name, or the start of either.
 * An exact match always wins; a prefix must point at exactly one app.
 */
export function matchApp(apps: readonly AppSummary[], input: string): AppSummary {
  const wanted = input.trim().toLowerCase();
  const byId = apps.find((app) => app.appId.toLowerCase() === wanted);
  if (byId) {
    return byId;
  }
  const exact = apps.filter((app) => app.name.trim().toLowerCase() === wanted);
  if (exact.length === 1) {
    return exact[0] as AppSummary;
  }
  if (exact.length > 1) {
    throw new UsageError(`${exact.length} apps are named "${input}". Use the app ID:`, { hint: describe(exact) });
  }
  const prefixed = apps.filter(
    (app) =>
      app.name.trim().toLowerCase().startsWith(wanted) || (wanted.length >= 4 && app.appId.toLowerCase().startsWith(wanted))
  );
  if (prefixed.length === 1) {
    return prefixed[0] as AppSummary;
  }
  if (prefixed.length > 1) {
    throw new UsageError(`"${input}" matches ${prefixed.length} apps. Be more specific:`, { hint: describe(prefixed) });
  }
  throw new CliError({
    code: "app_not_found",
    message: `No app matches "${input}".`,
    hint: apps.length > 0 ? `This account's apps:\n${describe(apps)}` : "This account has no apps. Create one with `authforge apps create <name>`.",
    exitCode: Exit.notFound
  });
}

export class CommandContext {
  readonly services: Services;
  readonly io: Io;
  readonly def: Command;
  readonly args: string[];
  readonly flags: Flags;

  constructor(init: { services: Services; def: Command; args: string[]; flags: Flags }) {
    this.services = init.services;
    this.io = init.services.io;
    this.def = init.def;
    this.args = init.args;
    this.flags = init.flags;
  }

  get json(): boolean {
    return this.io.json;
  }

  get yes(): boolean {
    return this.flags.bool("yes");
  }

  get signal(): AbortSignal {
    return this.services.signal;
  }

  /** The API, checked against the scopes this command declares. */
  api(extraScopes: readonly string[] = []): Promise<Api> {
    return this.services.api([...(this.def.scopes ?? []), ...extraScopes]);
  }

  /** A fresh idempotency key: one per command run, reused across its retries. */
  newIdempotencyKey(): string {
    return randomUUID();
  }

  /** A positional argument that the command declared as required. */
  arg(index: number): string {
    return this.args[index] as string;
  }

  /**
   * The app the command is about: an argument, then `--app`, then AUTHFORGE_APP, then the default
   * set with `authforge use`, then the only app there is, then a question.
   *
   * `why` is a sentence for the error when none of them gives one: why this
   * command is about one app, where that is not plain from the command.
   */
  async app(positional?: string, why?: string): Promise<AppRef> {
    const which = why ? `Which app? ${why}` : "Which app?";
    const { services, io } = this;
    const given = positional ?? this.flags.str("app") ?? services.env.AUTHFORGE_APP;
    if (given !== undefined && given.trim() !== "") {
      if (isAppId(given.trim())) {
        return { id: given.trim().toLowerCase(), name: null };
      }
      return this.lookup(given);
    }
    const saved = await services.config.defaultApp();
    if (saved) {
      return { id: saved.id, name: saved.name };
    }
    if (!(await services.holds(["read:apps"]))) {
      throw new UsageError(`${which} Pass --app with the app ID.`, {
        hint: "This key cannot list apps (it lacks read:apps), so a name cannot be looked up.",
        commandPath: [...this.def.path]
      });
    }
    const apps = await (await services.api(["read:apps"])).apps(this.signal);
    if (apps.length === 0) {
      throw new CliError({
        code: "no_apps",
        message: "This account has no apps yet.",
        hint: "Create one with `authforge apps create <name>`."
      });
    }
    if (apps.length === 1) {
      const only = apps[0] as AppSummary;
      return { id: only.appId, name: only.name };
    }
    if (io.canPrompt && !io.json) {
      const chosen = await select(
        io,
        "Which app?",
        apps.map((app) => ({
          label: sanitizeInline(app.name),
          value: app,
          hint: app.paused ? "paused" : undefined
        }))
      );
      io.note(io.err.dim(`Tip: \`authforge use "${sanitizeInline(chosen.name)}"\` makes it the default.`));
      return { id: chosen.appId, name: chosen.name };
    }
    throw new UsageError(`${which} Pass --app <id or name>, or set a default with \`authforge use <app>\`.`, {
      hint: `This account's apps:\n${describe(apps)}`,
      commandPath: [...this.def.path]
    });
  }

  private async lookup(input: string): Promise<AppRef> {
    const { services } = this;
    if (!(await services.holds(["read:apps"]))) {
      throw new UsageError(`"${input}" is not an app ID.`, {
        hint: "This key cannot list apps (it lacks read:apps), so a name cannot be looked up. Pass the app ID.",
        commandPath: [...this.def.path]
      });
    }
    const apps = await (await services.api(["read:apps"])).apps(this.signal);
    const app = matchApp(apps, input);
    return { id: app.appId, name: app.name };
  }
}

/** `My Game` when the name is known, otherwise the ID. */
export function appLabel(app: AppRef): string {
  return app.name !== null ? sanitizeInline(app.name) : app.id;
}

/** The `--app` flag, shared by every command that works on one app. */
export const APP_FLAG = {
  app: {
    type: "string",
    short: "a",
    value: "app",
    summary: "App ID, name, or the start of either (default: set with `authforge use`)"
  }
} as const;
