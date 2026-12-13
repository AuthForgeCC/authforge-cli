// Decides which tools exist for this server and this key, and runs them.
//
// Read tools are offered by default. A write tool is offered only when the
// server was started with --allow-writes AND the key is known to hold every
// scope the tool needs. "Known" means the API said so (`GET /v1/api-key`):
// when that cannot be asked, no write tool is offered. A call is checked
// again in the same way before anything is sent, so a tool that is not offered
// cannot be called by name either.

import path from "node:path";
import { ApiError } from "../api/client.js";
import type { KeyInfo } from "../api/types.js";
import { explainApiError, missingScopes, scopePreflightError } from "../core/api-errors.js";
import { DASHBOARD_URL } from "../core/config.js";
import { CliError, isAbortError } from "../core/errors.js";
import type { Services, Session } from "../core/services.js";
import { clean } from "./fields.js";
import { checkInput } from "./input.js";
import { ToolError, TOOLS, type ToolDef, type WriteStatus } from "./tools.js";

export type Outcome = { ok: true; value: Record<string, unknown> } | { ok: false; message: string };

/** A call to a name that is not a tool of this server at all. */
export class UnknownToolError extends Error {
  constructor(readonly tool: string) {
    super(`Unknown tool: ${clean(tool, 80)}`);
    this.name = "UnknownToolError";
  }
}

const RECONNECT = "Then reconnect this MCP server in your client.";

function failure(message: string, hint?: string): Outcome {
  // An error may quote the API's own sentence: one line each, and not without end.
  const lines = [message, ...(hint ? hint.split("\n") : [])].map((line) => clean(line, 600)).filter((line) => line !== "");
  return { ok: false, message: lines.join("\n") };
}

export class ToolHost {
  readonly allowWrites: boolean;
  private readonly services: Services;
  private readonly tools: readonly ToolDef[];
  private readonly log: (text: string) => void;
  private readonly cwd: string;
  private keyInfo: KeyInfo | null = null;
  private lookup: Promise<KeyInfo> | null = null;

  constructor(
    services: Services,
    options: { allowWrites: boolean; tools?: readonly ToolDef[]; log?: (text: string) => void; cwd?: string }
  ) {
    this.services = services;
    this.log = options.log ?? (() => {});
    this.cwd = options.cwd ?? process.cwd();
    this.allowWrites = options.allowWrites;
    this.tools = options.tools ?? TOOLS;
  }

  /**
   * What the API says about the key in use; null when nobody is signed in.
   * Asked once and kept: a key's scopes do not change while it lives.
   */
  private async key(): Promise<KeyInfo | null> {
    if (this.keyInfo) {
      return this.keyInfo;
    }
    if (!(await this.services.session())) {
      return null;
    }
    // Fails here, without a request, when the stored key is known to have expired.
    const api = await this.services.api();
    // Not tied to the request that happened to ask first: cancelling that one
    // must not fail the others that wait for the same answer.
    this.lookup ??= api.keyInfo(this.services.signal);
    try {
      const info = await this.lookup;
      const scopes = Array.isArray(info?.key?.scopes) ? info.key.scopes.filter((scope) => typeof scope === "string") : [];
      this.keyInfo = { ...info, key: { ...info.key, scopes } };
      return this.keyInfo;
    } finally {
      if (!this.keyInfo) {
        this.lookup = null;
      }
    }
  }

  private writeStatus(held: readonly string[]): WriteStatus {
    const status: WriteStatus = { enabled: this.allowWrites, available: [], unavailable: [] };
    if (!this.allowWrites) {
      return status;
    }
    for (const tool of this.tools.filter((candidate) => candidate.write)) {
      const missing = missingScopes(tool.scopes, held);
      if (missing.length === 0) {
        status.available.push(tool.name);
      } else {
        status.unavailable.push({ tool: tool.name, missingScopes: missing });
      }
    }
    return status;
  }

  /**
   * The tools to offer now. `settled` is false when the key's scopes could not
   * be learned: then every read tool is listed (a call says what is wrong) and
   * no write tool is.
   */
  async list(): Promise<{ tools: ToolDef[]; settled: boolean }> {
    let held: readonly string[] | null = null;
    try {
      held = (await this.key())?.key.scopes ?? null;
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      held = null;
    }
    const scopes = held;
    if (scopes === null) {
      return { tools: this.tools.filter((tool) => !tool.write), settled: false };
    }
    return {
      tools: this.tools.filter(
        (tool) => (!tool.write || this.allowWrites) && missingScopes(tool.scopes, scopes).length === 0
      ),
      settled: true
    };
  }

  /** Runs one tool. Never throws for anything the tool or the API refused. */
  async call(name: string, args: unknown, signal: AbortSignal): Promise<Outcome> {
    const tool = this.tools.find((candidate) => candidate.name === name);
    if (!tool) {
      throw new UnknownToolError(name);
    }
    if (tool.write && !this.allowWrites) {
      return failure(
        `${tool.name} is a write tool, and write tools are off: nothing was changed.`,
        "They are on only when this server is started with `authforge mcp --allow-writes`. That is a change to the client's configuration, for the person who set the server up to make."
      );
    }
    const checked = checkInput(tool.input, args);
    if (!checked.ok) {
      return failure(checked.message);
    }

    let session: Session | null = null;
    try {
      session = await this.services.session();
      const info = await this.key();
      if (!session || !info) {
        return failure(
          "Not signed in to AuthForge.",
          `Run \`npx authforge login\` in a terminal, or put an API key from ${DASHBOARD_URL}/api-keys in AUTHFORGE_API_KEY in this server's configuration. ${RECONNECT}`
        );
      }
      const held = info.key.scopes;
      if (missingScopes(tool.scopes, held).length > 0) {
        const refused = scopePreflightError({ needed: tool.scopes, held, keySource: session.source === "env" ? "env" : "stored" });
        return failure(
          tool.write ? `${refused.message} Nothing was changed.` : refused.message,
          `${refused.hint ?? ""} ${RECONNECT}`
        );
      }
      const value = await tool.run(checked.value, {
        api: await this.services.api(),
        signal,
        now: this.services.now,
        keyInfo: info,
        writes: this.writeStatus(held),
        local: { cwd: this.cwd, credentialsDir: path.join(this.services.config.dir, "app-credentials") }
      });
      return { ok: true, value };
    } catch (error) {
      if (signal.aborted || this.services.signal.aborted) {
        throw error;
      }
      return this.explain(error, tool, session);
    }
  }

  private explain(error: unknown, tool: ToolDef, session: Session | null): Outcome {
    if (error instanceof ToolError) {
      return failure(error.message, error.hint);
    }
    if (error instanceof ApiError) {
      const explained = explainApiError(error, {
        needed: tool.scopes,
        held: this.keyInfo?.key.scopes ?? session?.meta?.scopes ?? null,
        keySource: session === null ? null : session.source === "env" ? "env" : "stored"
      });
      // The CLI's hints for these two name a flag and a command; here the next step is a tool.
      if (explained.code === "rate_limited" || explained.code === "slow_down" || explained.code === "burn_cap") {
        return failure(
          explained.message,
          error.retryAfter !== null ? `Try again in ${Math.max(1, Math.round(error.retryAfter))} s.` : "Try again in a minute."
        );
      }
      if (explained.code === "forbidden") {
        return failure(explained.message, "list_apps shows the apps this key can reach.");
      }
      return failure(explained.message, explained.hint);
    }
    if (error instanceof CliError) {
      return failure(error.message, error.hint);
    }
    // Not a refusal anyone wrote a sentence for, so its text is not one to hand to a model: it
    // goes to the log, where the person who runs the server reads it.
    this.log(`authforge mcp: ${tool.name} failed unexpectedly: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return failure(`${tool.name} failed unexpectedly.`, "The detail is in this server's log (its standard error)." + (tool.write ? " Whether anything was changed is not known: read the object again before retrying." : ""));
  }
}
