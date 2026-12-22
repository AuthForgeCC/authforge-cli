import { ApiError } from "../api/client.js";
import { EXPORT_SCOPE, isOptInScope } from "../auth/pairing.js";
import { DASHBOARD_URL, STATUS_URL } from "./config.js";
import { CliError, Exit } from "./errors.js";
import { formatDate } from "./time.js";

export interface ErrorContext {
  /** Scopes the command needs, from its definition. */
  needed?: readonly string[];
  /** Scopes the key is known to hold; null when not known (a key from the environment). */
  held?: readonly string[] | null;
  /** Where the key came from. */
  keySource?: "env" | "stored" | null;
}

const KEYS_URL = `${DASHBOARD_URL}/api-keys`;

/** The one route that `export:account` opens, and that nothing else does. */
const EXPORT_PATH = "/v1/export";
/** How the scope is labelled on the pairing page and on the dashboard's API Keys page. */
const EXPORT_SCOPE_LABEL = "Export all account data";

function waitText(seconds: number | null): string {
  if (seconds === null) {
    return "shortly";
  }
  if (seconds < 90) {
    return `in ${Math.max(1, Math.round(seconds))} s`;
  }
  return `in about ${Math.ceil(seconds / 60)} min`;
}

/**
 * The scopes named by the command that the key does not hold. The wildcard
 * covers every scope but the opt-in ones, which a key holds only by name.
 */
export function missingScopes(needed: readonly string[], held: readonly string[] | null | undefined): string[] {
  if (!held) {
    return [];
  }
  const wildcard = held.includes("*");
  return needed.filter((scope) => !held.includes(scope) && !(wildcard && !isOptInScope(scope)));
}

/**
 * `export:account` is missing. It comes with nothing else, so the hint says
 * both ways to get it, the one for the key in use first.
 */
function exportScopeError(ctx: ErrorContext, status?: number): CliError {
  const pair = `\`authforge login --scopes +${EXPORT_SCOPE}\`, then tick "${EXPORT_SCOPE_LABEL}" on the pairing page, where it is shown unticked`;
  const create = `a key with "${EXPORT_SCOPE_LABEL}" ticked on the API Keys page (${KEYS_URL})`;
  const hint =
    ctx.keySource === "env"
      ? [
          `AUTHFORGE_API_KEY holds this key. Create ${create} and use that one.`,
          `Or unset AUTHFORGE_API_KEY and run ${pair}.`
        ]
      : [
          `No sign-in has this scope unless it was asked for by name; \`--scopes all\` does not include it.`,
          `Run ${pair}.`,
          `Or create ${create} and set AUTHFORGE_API_KEY to it.`
        ];
  return new CliError({
    code: "insufficient_scope",
    message: `This key lacks the ${EXPORT_SCOPE} scope.`,
    hint: hint.join("\n"),
    exitCode: Exit.auth,
    status
  });
}

/**
 * `path` is the route that refused, when one did. A refusal by the export
 * route is about `export:account` whatever the command; a refusal by another
 * route (looking an app up by name) is not about it.
 */
function scopeError(ctx: ErrorContext, status?: number, path?: string): CliError {
  if (path === EXPORT_PATH) {
    return exportScopeError(ctx, status);
  }
  const needed = path === undefined ? (ctx.needed ?? []) : (ctx.needed ?? []).filter((scope) => scope !== EXPORT_SCOPE);
  const missing = missingScopes(needed, ctx.held);
  if (missing.includes(EXPORT_SCOPE)) {
    return exportScopeError(ctx, status);
  }
  const named = missing.length > 0 ? missing : needed;
  let message: string;
  if (named.length === 0) {
    message = "This key lacks a scope this command needs.";
  } else if (missing.length > 0) {
    message = `This key lacks the ${named.join(" and ")} scope${named.length > 1 ? "s" : ""}.`;
  } else {
    message = `This key lacks a scope this command needs (${named.join(", ")}).`;
  }
  const add = named.map((scope) => `+${scope}`).join(",");
  const hint =
    ctx.keySource === "env"
      ? `AUTHFORGE_API_KEY holds this key. Create one with ${named.length > 0 ? "that scope" : "the scope"} at ${KEYS_URL}.`
      : `Run \`authforge login --scopes ${add || "all"}\` to pair a key that also has ${named.length > 1 ? "them" : "it"}.`;
  return new CliError({ code: "insufficient_scope", message, hint, exitCode: Exit.auth, status });
}

/** The error for a command that the stored key is known not to cover, before any request. */
export function scopePreflightError(ctx: ErrorContext): CliError {
  return scopeError(ctx);
}

export function notSignedInError(): CliError {
  return new CliError({
    code: "not_signed_in",
    message: "Not signed in.",
    hint: "Run `authforge login`. In CI, set AUTHFORGE_API_KEY instead.",
    exitCode: Exit.auth
  });
}

export function keyExpiredError(ctx: ErrorContext, expiresAt?: string | null): CliError {
  return new CliError({
    code: "key_expired",
    message: expiresAt ? `Your key expired on ${formatDate(expiresAt)}.` : "Your key has expired.",
    hint:
      ctx.keySource === "env"
        ? `AUTHFORGE_API_KEY holds an expired key. Create a new one at ${KEYS_URL}.`
        : "Run `authforge login` to pair a new one.",
    exitCode: Exit.auth,
    status: 401
  });
}

/**
 * Turns an API failure into what the user reads: what went wrong, in the
 * API's words where they are specific, and what to do about it.
 */
export function explainApiError(error: ApiError, ctx: ErrorContext = {}): CliError {
  const { status, code } = error;
  const base = { status, cause: error };
  const host = error.path.startsWith("/") ? "AuthForge" : "the API";

  if (status === 0) {
    return new CliError({
      ...base,
      code,
      message: error.message,
      hint: `Check your connection and try again. Service status: ${STATUS_URL}`,
      exitCode: Exit.unavailable
    });
  }

  switch (code) {
    case "invalid_api_key":
      if (/expired/i.test(error.message)) {
        return keyExpiredError(ctx);
      }
      return new CliError({
        ...base,
        code,
        message: "The API key is not valid. It may have been revoked, or expired and been removed.",
        hint:
          ctx.keySource === "env"
            ? `Check AUTHFORGE_API_KEY, or create a new key at ${KEYS_URL}.`
            : "Run `authforge login` to pair a new one.",
        exitCode: Exit.auth
      });
    case "account_deleted":
    case "account_suspended":
    case "account_deletion_pending":
      return new CliError({ ...base, code, message: error.message, exitCode: Exit.auth });
    case "insufficient_scope":
      return scopeError(ctx, status, error.path);
    case "no_credits":
      return new CliError({
        ...base,
        code,
        message: "The account has no credits left for this.",
        hint: `Buy credits at ${DASHBOARD_URL}/buy-credits`,
        exitCode: Exit.noCredits
      });
    case "forbidden":
      return new CliError({
        ...base,
        code,
        message: "That app or license is not in this account, or the app was deleted.",
        hint: "See what this key can reach with `authforge apps list`.",
        exitCode: Exit.notFound
      });
    case "not_found":
    case "delivery_not_found":
      return new CliError({
        ...base,
        code,
        message:
          error.message === "Resource not found" || error.message === "Unknown endpoint"
            ? "Not found. Check the key or ID for a typo."
            : `${error.message}.`,
        exitCode: Exit.notFound
      });
    case "rate_limited":
    case "slow_down":
    case "burn_cap":
      return new CliError({
        ...base,
        code,
        message: /[.!?]$/.test(error.message) ? error.message : `${error.message}.`,
        hint:
          error.retryAfter !== null
            ? `Try again ${waitText(error.retryAfter)}, or pass --wait to have the command wait and retry.`
            : "Try again in a minute.",
        exitCode: Exit.rateLimited
      });
    case "daily_license_quota_exceeded":
    case "daily_license_import_quota_exceeded":
      return new CliError({
        ...base,
        code,
        message: error.message,
        hint: "The daily allowance starts again at 00:00 UTC.",
        exitCode: Exit.rateLimited
      });
    case "maintenance":
      return new CliError({ ...base, code, message: error.message, exitCode: Exit.unavailable });
    case "bad_request":
      return new CliError({
        ...base,
        code,
        message:
          error.message === "Invalid request body"
            ? "The API did not accept the request."
            : `The API did not accept the request: ${error.message}`,
        hint:
          error.message === "Invalid request body"
            ? "A value is out of range or badly formed. Check the command's --help for the accepted forms."
            : undefined
      });
    case "payload_too_large":
      return new CliError({ ...base, code, message: "The request is too large for the API." });
    case "bad_response":
      return new CliError({ ...base, code, message: error.message, exitCode: Exit.unavailable });
    default:
      break;
  }

  if (status === 429) {
    return new CliError({
      ...base,
      code: "rate_limited",
      message: "Too many requests.",
      hint: `Try again ${waitText(error.retryAfter)}.`,
      exitCode: Exit.rateLimited
    });
  }
  if (status === 409 && error.body?.retryable === true) {
    return new CliError({
      ...base,
      code: "in_progress",
      message: "An earlier attempt of this same request is still being processed.",
      hint: "Run the command again in a moment; nothing will be created twice."
    });
  }
  if (status >= 500) {
    return new CliError({
      ...base,
      code,
      message:
        code === "internal_error" || code === "server_error"
          ? `${host} had a problem answering (HTTP ${status}).`
          : error.message,
      hint: `Try again shortly. Service status: ${STATUS_URL}`,
      exitCode: Exit.unavailable
    });
  }
  // Everything else carries a sentence written for people (demo_app_protected,
  // app_limit_reached, webhook_limit_reached, list_full, the offline-file and
  // import codes): show it as it is.
  return new CliError({ ...base, code, message: error.message });
}
