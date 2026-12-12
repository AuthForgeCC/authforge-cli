import { hostname as osHostname } from "node:os";
import { ApiClient, ApiError, defaultSleep, type RequestLog } from "../api/client.js";
import { Api } from "../api/endpoints.js";
import { CredentialStore, type SecretBackend, type StoreChoice } from "../auth/store.js";
import {
  explainApiError,
  keyExpiredError,
  missingScopes,
  notSignedInError,
  scopePreflightError,
  type ErrorContext
} from "./api-errors.js";
import { configDir, ConfigStore, hostKey, resolveApiUrl, type SessionMeta } from "./config.js";
import { CliError } from "./errors.js";
import type { Io } from "./io.js";

declare const __VERSION__: string;

export const VERSION: string = typeof __VERSION__ === "string" ? __VERSION__ : "0.0.0-dev";

export type Env = Record<string, string | undefined>;

export interface Session {
  apiKey: string;
  /** `env`: from AUTHFORGE_API_KEY. Otherwise where the stored key lives. */
  source: "env" | "keychain" | "file";
  /** What was recorded at sign-in. Null for a key from the environment. */
  meta: SessionMeta | null;
  /** How to name the storage to the user. */
  storageLabel: string;
}

export interface ServicesOptions {
  io: Io;
  env: Env;
  platform?: NodeJS.Platform;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => Date;
  signal?: AbortSignal;
  loadKeychain?: (platform: NodeJS.Platform) => Promise<SecretBackend | null>;
  openBrowser?: (url: string) => Promise<boolean>;
  hostname?: () => string;
  /** `--wait`: sit out rate limits instead of failing. */
  wait?: boolean;
  /** `--debug`: log each request to stderr. */
  debug?: boolean;
}

/** How long `--wait` will sit out one rate limit. */
const WAIT_FLAG_MAX_MS = 5 * 60_000;

/**
 * What every command and the interactive mode share: where things are stored,
 * who is signed in, and an API client that knows about both.
 */
export class Services {
  readonly io: Io;
  readonly env: Env;
  readonly platform: NodeJS.Platform;
  readonly version = VERSION;
  readonly apiUrl: string;
  readonly config: ConfigStore;
  readonly credentials: CredentialStore;
  readonly signal: AbortSignal;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => Date;
  readonly hostname: () => string;
  readonly openBrowser: (url: string) => Promise<boolean>;
  /** The fetch every request goes through, also those that are not to AuthForge. */
  readonly fetch: typeof fetch;
  /** `--debug`: each request is logged to stderr. */
  readonly debug: boolean;
  /**
   * Where the HTTP layer says what it is doing (a wait for a rate limit). The
   * interactive mode points this at its status line.
   */
  notify: (text: string) => void;
  /** Where `--debug` request lines go. */
  debugLog: (text: string) => void;

  private readonly options: ServicesOptions;
  private sessionPromise: Promise<Session | null> | null = null;

  constructor(options: ServicesOptions) {
    this.options = options;
    this.io = options.io;
    this.env = options.env;
    this.platform = options.platform ?? process.platform;
    this.apiUrl = resolveApiUrl(options.env);
    const dir = configDir(options.env, this.platform);
    this.config = new ConfigStore(dir, this.apiUrl);
    this.credentials = new CredentialStore({
      dir,
      account: hostKey(this.apiUrl),
      platform: this.platform,
      preference: options.env.AUTHFORGE_KEY_STORAGE,
      ...(options.loadKeychain ? { loadKeychain: options.loadKeychain } : {})
    });
    this.signal = options.signal ?? new AbortController().signal;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => new Date());
    this.hostname = options.hostname ?? osHostname;
    this.openBrowser = options.openBrowser ?? (async () => false);
    this.fetch = options.fetch ?? fetch;
    this.debug = options.debug === true;
    this.notify = (text) => this.io.note(this.io.err.dim(text));
    this.debugLog = (text) => this.io.error(this.io.err.dim(text));
  }

  get userAgent(): string {
    return `authforge-cli/${VERSION} (${this.platform}; node ${process.versions.node})`;
  }

  /** An HTTP client, with `apiKey` when given. */
  http(apiKey?: string | null): ApiClient {
    const { io } = this;
    return new ApiClient({
      baseUrl: this.apiUrl,
      apiKey: apiKey ?? null,
      userAgent: this.userAgent,
      sleep: this.sleep,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.wait ? { maxRetryAfterMs: WAIT_FLAG_MAX_MS } : {}),
      onRetry: (info) => {
        if (info.reason === "rate_limited" && info.waitMs >= 2_000) {
          this.notify(`Rate limited; waiting ${Math.round(info.waitMs / 1_000)} s before trying again.`);
        }
      },
      ...(this.options.debug
        ? {
            onRequest: (log: RequestLog) =>
              this.debugLog(`${io.err.sym.arrow} ${log.method} ${log.path} ${log.status ?? "no answer"} ${log.ms} ms`)
          }
        : {})
    });
  }

  /** The key in use, if any: the environment's first, then the stored one. */
  session(): Promise<Session | null> {
    this.sessionPromise ??= this.loadSession();
    return this.sessionPromise;
  }

  /** Forget what was read; the next `session()` reads again (after login or logout). */
  resetSession(): void {
    this.sessionPromise = null;
  }

  private async loadSession(): Promise<Session | null> {
    const fromEnv = this.env.AUTHFORGE_API_KEY?.trim();
    if (fromEnv) {
      return { apiKey: fromEnv, source: "env", meta: null, storageLabel: "the AUTHFORGE_API_KEY environment variable" };
    }
    const meta = await this.config.session();
    if (!meta) {
      return null;
    }
    const backend = await this.credentials.backendFor(meta.storage);
    const apiKey = await this.credentials.read(meta.storage);
    if (!apiKey) {
      return null;
    }
    return { apiKey, source: meta.storage, meta, storageLabel: backend?.label ?? meta.storage };
  }

  errorContext(session: Session | null, needed: readonly string[] = []): ErrorContext {
    return {
      needed,
      held: session?.meta?.scopes ?? null,
      keySource: session === null ? null : session.source === "env" ? "env" : "stored"
    };
  }

  /**
   * The API for a signed-in command. Fails before any request when there is no
   * key, when the stored key is known to have expired, or when it is known not
   * to hold a scope the command needs: the answer is the same, and immediate.
   */
  async api(needed: readonly string[] = []): Promise<Api> {
    const session = await this.session();
    if (!session) {
      throw notSignedInError();
    }
    const ctx = this.errorContext(session, needed);
    const expiresAt = session.meta?.expiresAt;
    if (expiresAt && Date.parse(expiresAt) <= this.now().getTime()) {
      throw keyExpiredError(ctx, expiresAt);
    }
    if (missingScopes(needed, session.meta?.scopes).length > 0) {
      throw scopePreflightError(ctx);
    }
    return new Api(this.http(session.apiKey));
  }

  /** Whether the stored key is known to hold every one of `scopes`. Unknown counts as yes. */
  async holds(scopes: readonly string[]): Promise<boolean> {
    const session = await this.session();
    return missingScopes(scopes, session?.meta?.scopes).length === 0;
  }

  /** An API failure as the user should read it. Other errors pass through. */
  async explain(error: unknown, needed: readonly string[] = []): Promise<unknown> {
    if (!(error instanceof ApiError)) {
      return error;
    }
    let session: Session | null = null;
    try {
      session = await this.session();
    } catch {
      // The explanation matters more than the session lookup that failed.
    }
    return explainApiError(error, this.errorContext(session, needed));
  }

  /**
   * Stores a newly paired key, then revokes the key it replaces. The new key is
   * safe on disk before the old one stops working, so a failure in between
   * never leaves the user with neither.
   */
  async saveLogin(approved: {
    apiKey: string;
    scopes: string[];
    expiresAt: string | null;
  }): Promise<{ choice: StoreChoice; replacedOld: boolean }> {
    const previousMeta = await this.config.session();
    let previousKey: string | null = null;
    if (previousMeta) {
      previousKey = await this.credentials.read(previousMeta.storage).catch(() => null);
    }

    const choice = await this.credentials.save(approved.apiKey);
    await this.config.setSession({
      storage: choice.backend.kind,
      prefix: keyPrefix(approved.apiKey),
      scopes: approved.scopes,
      expiresAt: approved.expiresAt,
      savedAt: this.now().toISOString()
    });
    this.resetSession();

    let replacedOld = false;
    if (previousKey && previousKey !== approved.apiKey) {
      try {
        await new Api(this.http(previousKey)).revokeKey(undefined, this.signal);
        replacedOld = true;
      } catch (error) {
        // Already revoked or expired: nothing left to do. Anything else is not
        // worth failing a sign-in that has just succeeded.
        if (!(error instanceof ApiError)) {
          throw error;
        }
      }
    }
    return { choice, replacedOld };
  }

  /** Revokes the stored key on the server and removes it here. */
  async logout(): Promise<{ wasSignedIn: boolean; revoked: boolean; revokeError: CliError | null }> {
    const meta = await this.config.session();
    let key: string | null = null;
    if (meta) {
      key = await this.credentials.read(meta.storage).catch(() => null);
    }
    let revoked = false;
    let revokeError: CliError | null = null;
    if (key) {
      try {
        await new Api(this.http(key)).revokeKey(undefined, this.signal);
        revoked = true;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          // Already revoked or expired: that is what was wanted.
          revoked = true;
        } else if (error instanceof ApiError) {
          revokeError = explainApiError(error, { keySource: "stored" });
        } else {
          throw error;
        }
      }
    }
    await this.credentials.remove();
    await this.config.setSession(null);
    this.resetSession();
    return { wasSignedIn: meta !== null, revoked, revokeError };
  }
}

/** `af_live_3f9a`: the part of a key that identifies it without revealing it. */
export function keyPrefix(key: string): string | null {
  const match = /^(af_[a-z]+_.{0,4})/.exec(key);
  return match ? (match[1] as string) : null;
}
