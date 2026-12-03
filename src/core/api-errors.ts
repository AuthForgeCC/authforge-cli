import { ApiError } from "../api/client.js";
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

function waitText(seconds: number | null): string {
  if (seconds === null) {
    return "shortly";
  }
  if (seconds < 90) {
    return `in ${Math.max(1, Math.round(seconds))} s`;
  }
  return `in about ${Math.ceil(seconds / 60)} min`;
}

/** The scopes named by the command that the key does not hold. */
export function missingScopes(needed: readonly string[], held: readonly string[] | null | undefined): string[] {
  if (!held || held.includes("*")) {
    return [];
  }
  return needed.filter((scope) => !held.includes(scope));
}

function scopeError(ctx: ErrorContext, status?: number): CliError {
  const needed = ctx.needed ?? [];
  const missing = missingScopes(needed, ctx.held);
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
      return scopeError(ctx, status);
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
