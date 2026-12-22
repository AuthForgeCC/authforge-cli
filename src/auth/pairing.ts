import { ApiError, defaultSleep, type ApiClient } from "../api/client.js";

/**
 * The everyday scopes: what `--scopes all` asks for, what the scope checklists
 * offer, and what "the scopes held now" means for `+scope` and `-scope`.
 */
export const CLI_SCOPES = [
  "read:apps",
  "write:apps",
  "admin:apps",
  "read:licenses",
  "write:licenses",
  "read:logs",
  "read:account",
  "read:webhooks",
  "write:webhooks"
] as const;

/** The scope `authforge export` needs. */
export const EXPORT_SCOPE = "export:account";

/**
 * Scopes that are asked for only when the user names them: no word (`all`,
 * `default`, `read`), no checklist and no earlier sign-in brings one along.
 * The pairing page shows them unticked even then, and the wildcard scope does
 * not cover them. `export:account` hands over every buyer email and device ID
 * of the account, so nothing brings it along.
 */
export const OPT_IN_SCOPES = [EXPORT_SCOPE] as const;

/** Every scope `--scopes` accepts by name, in the order they are listed everywhere. */
export const KNOWN_SCOPES = [...CLI_SCOPES, ...OPT_IN_SCOPES] as const;

export type Scope = (typeof KNOWN_SCOPES)[number];

export function isOptInScope(scope: string): boolean {
  return (OPT_IN_SCOPES as readonly string[]).includes(scope);
}

/** What `authforge login` asks for when told nothing else. */
export const DEFAULT_SCOPES: readonly Scope[] = [
  "read:apps",
  "write:apps",
  "read:licenses",
  "write:licenses",
  "read:logs",
  "read:account"
];

export const READ_ONLY_SCOPES: readonly Scope[] = [
  "read:apps",
  "read:licenses",
  "read:logs",
  "read:account",
  "read:webhooks"
];

export const SCOPE_HELP: Record<Scope, string> = {
  "read:apps": "List apps; see their settings, stats, variables and block lists",
  "write:apps": "Create apps; change caps, variables and block lists",
  "admin:apps": "Pause and resume apps; with write:apps, delete them",
  "read:licenses": "List and look up licenses",
  "write:licenses": "Create, revoke, extend, reset and delete licenses",
  "read:logs": "Read and follow the authentication log",
  "read:account": "See the account email and credit balance",
  "read:webhooks": "List webhooks and their deliveries",
  "write:webhooks": "Create, change, test and replay webhooks",
  "export:account":
    "Download everything the account holds: every license, buyer email and device ID (authforge export)"
};

export interface PairingStart {
  pairingId: string;
  userCode: string;
  pollSecret: string;
  verifyUrl: string;
  /** Seconds until the code stops working. */
  expiresIn: number;
  /** Seconds between polls. */
  interval: number;
}

export type PairingResult =
  | { status: "approved"; apiKey: string; scopes: string[]; expiresAt: string | null }
  | { status: "denied" }
  | { status: "expired" };

export interface StartPairingInput {
  scopes: readonly string[];
  deviceName?: string | undefined;
  clientVersion: string;
  signal?: AbortSignal;
}

const DEVICE_NAME_MAX = 40;

/** A device name the API accepts: printable, trimmed, at most 40 characters. */
export function cleanDeviceName(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, DEVICE_NAME_MAX)
    .trim();
  return cleaned === "" ? undefined : cleaned;
}

export async function startPairing(api: ApiClient, input: StartPairingInput): Promise<PairingStart> {
  const deviceName = cleanDeviceName(input.deviceName);
  const start = await api.post<PairingStart>("/device/pairing", {
    anonymous: true,
    signal: input.signal,
    body: {
      client: "cli",
      clientVersion: input.clientVersion.slice(0, 32),
      scopes: [...new Set(input.scopes)],
      ...(deviceName ? { deviceName } : {})
    }
  });
  return {
    pairingId: String(start.pairingId),
    userCode: String(start.userCode),
    pollSecret: String(start.pollSecret),
    verifyUrl: String(start.verifyUrl),
    expiresIn: Number(start.expiresIn) > 0 ? Number(start.expiresIn) : 600,
    interval: Number(start.interval) > 0 ? Number(start.interval) : 5
  };
}

export interface WaitOptions {
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  /** When the code was issued, in the same clock as `now`. Defaults to now. */
  startedAt?: number;
}

/**
 * Polls until the customer approves or refuses in the browser, or the code
 * runs out. The poll secret stays in memory and is sent nowhere else.
 *
 * A dropped connection does not end the wait: the request is still alive on
 * the server, so the next poll may well succeed.
 */
export async function waitForApproval(
  api: ApiClient,
  start: PairingStart,
  options: WaitOptions = {}
): Promise<PairingResult> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const deadline = (options.startedAt ?? now()) + start.expiresIn * 1_000;
  const intervalMs = start.interval * 1_000;

  let waitMs = intervalMs;
  for (;;) {
    if (now() + waitMs >= deadline) {
      return { status: "expired" };
    }
    await sleep(waitMs, options.signal);
    waitMs = intervalMs;

    let answer: Record<string, unknown>;
    try {
      answer = await api.post<Record<string, unknown>>("/device/pairing/poll", {
        anonymous: true,
        signal: options.signal,
        body: { pairingId: start.pairingId, pollSecret: start.pollSecret }
      });
    } catch (error) {
      if (!(error instanceof ApiError)) {
        throw error;
      }
      if (error.status === 429) {
        // Polled too soon (the client already sat out short waits itself).
        waitMs = Math.max(intervalMs, (error.retryAfter ?? start.interval) * 1_000);
        continue;
      }
      if (error.status === 0 || error.status >= 500) {
        continue;
      }
      throw error;
    }

    switch (answer.status) {
      case "pending":
        continue;
      case "approved": {
        if (typeof answer.apiKey !== "string" || answer.apiKey === "") {
          return { status: "expired" };
        }
        return {
          status: "approved",
          apiKey: answer.apiKey,
          scopes: Array.isArray(answer.scopes) ? answer.scopes.filter((s): s is string => typeof s === "string") : [],
          expiresAt: typeof answer.expiresAt === "string" ? answer.expiresAt : null
        };
      }
      case "denied":
        return { status: "denied" };
      default:
        return { status: "expired" };
    }
  }
}

/**
 * Reads `--scopes`. Accepts a comma or space separated list, the words `all`,
 * `default` and `read`, and `+scope` / `-scope` to adjust `base` (the scopes
 * held now when signed in, otherwise the default set).
 *
 * An opt-in scope (`export:account`) is in the answer only when the input
 * names it: `+export:account`, or in a list such as `all,export:account`. The
 * words do not include it, and one that `base` holds is not carried over.
 */
export function parseScopes(
  input: string,
  base: readonly string[] = DEFAULT_SCOPES
): { scopes: Scope[] } | { error: string } {
  const tokens = input
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token !== "");
  if (tokens.length === 0) {
    return { error: "No scopes given." };
  }
  const known = new Set<string>(KNOWN_SCOPES);
  const relative = tokens.every((token) => token.startsWith("+") || token.startsWith("-"));
  const selected = new Set<string>(relative ? base.filter((scope) => !isOptInScope(scope)) : []);
  for (const token of tokens) {
    if (token === "all") {
      CLI_SCOPES.forEach((scope) => selected.add(scope));
      continue;
    }
    if (token === "default") {
      DEFAULT_SCOPES.forEach((scope) => selected.add(scope));
      continue;
    }
    if (token === "read" || token === "read-only" || token === "readonly") {
      READ_ONLY_SCOPES.forEach((scope) => selected.add(scope));
      continue;
    }
    const remove = token.startsWith("-");
    const name = token.replace(/^[+-]/, "");
    if (!known.has(name)) {
      return { error: `"${name}" is not a scope. The scopes are: ${KNOWN_SCOPES.join(", ")}.` };
    }
    if (!relative && (token.startsWith("+") || remove)) {
      return { error: "Either list the scopes, or adjust the current set with +scope and -scope; not both." };
    }
    if (remove) {
      selected.delete(name);
    } else {
      selected.add(name);
    }
  }
  if (selected.size === 0) {
    return { error: "That leaves no scope at all." };
  }
  // In the canonical order, so the pair page and `whoami` list them alike.
  return { scopes: KNOWN_SCOPES.filter((scope) => selected.has(scope)) };
}
