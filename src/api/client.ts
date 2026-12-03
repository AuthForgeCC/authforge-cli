import { isAbortError } from "../core/errors.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Sent as `Idempotency-Key`; also makes a POST safe to retry. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Send no `Authorization` header (the pairing calls). */
  anonymous?: boolean;
  /** Use this key instead of the client's own (revoking an old key). */
  apiKey?: string;
}

export interface RetryInfo {
  method: HttpMethod;
  path: string;
  attempt: number;
  waitMs: number;
  reason: "rate_limited" | "conflict" | "in_progress" | "network" | "server";
}

export interface RequestLog {
  method: HttpMethod;
  path: string;
  status: number | null;
  ms: number;
  error?: string;
}

export interface ApiClientOptions {
  baseUrl: string;
  apiKey?: string | null;
  userAgent: string;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  /**
   * How long a `Retry-After` the client sits out by itself. The Developer API
   * asks for 60 s when a rate limit is hit; a command fails with a clear
   * message instead of hanging for a minute unless `--wait` raised this.
   */
  maxRetryAfterMs?: number;
  onRetry?: (info: RetryInfo) => void;
  onRequest?: (log: RequestLog) => void;
}

/** A non-2xx answer from the API, or no answer at all (`status` 0). */
export class ApiError extends Error {
  readonly status: number;
  /** The API's `error` field, or a synthetic code for gateway and network failures. */
  readonly code: string;
  readonly method: HttpMethod;
  readonly path: string;
  /** Seconds, from the `Retry-After` header. */
  readonly retryAfter: number | null;
  readonly body: Record<string, unknown> | null;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    method: HttpMethod;
    path: string;
    retryAfter?: number | null;
    body?: Record<string, unknown> | null;
    cause?: unknown;
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ApiError";
    this.status = init.status;
    this.code = init.code;
    this.method = init.method;
    this.path = init.path;
    this.retryAfter = init.retryAfter ?? null;
    this.body = init.body ?? null;
  }
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 10_000;
const MAX_TRANSIENT_RETRIES = 2;
const MAX_RATE_LIMIT_RETRIES = 5;

function parseRetryAfter(header: string | null): number | null {
  if (header === null) {
    return null;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds;
  }
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1_000));
}

function statusCode(status: number): string {
  if (status === 429) {
    return "rate_limited";
  }
  if (status === 401) {
    return "invalid_api_key";
  }
  if (status === 403) {
    return "forbidden";
  }
  if (status === 404) {
    return "not_found";
  }
  if (status === 413) {
    return "payload_too_large";
  }
  if (status >= 500) {
    return "server_error";
  }
  return "bad_request";
}

/**
 * The HTTP layer under every command and the interactive mode.
 *
 * Retries only what is safe to repeat: reads, writes that say the same thing
 * twice (PUT, DELETE), and a POST that carries an idempotency key. A license
 * is never issued twice because a connection dropped.
 */
export class ApiClient {
  readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly onRetry: ((info: RetryInfo) => void) | undefined;
  private readonly onRequest: ((log: RequestLog) => void) | undefined;

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey ?? null;
    this.userAgent = options.userAgent;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.onRetry = options.onRetry;
    this.onRequest = options.onRequest;
  }

  get hasKey(): boolean {
    return this.apiKey !== null && this.apiKey !== "";
  }

  get<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("GET", path, options);
  }

  post<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("POST", path, options);
  }

  put<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("PUT", path, options);
  }

  delete<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("DELETE", path, options);
  }

  async request<T>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    return (await this.requestWithStatus<T>(method, path, options)).data;
  }

  /** As `request`, with the HTTP status (a replayed create answers 200, a fresh one 201). */
  async requestWithStatus<T>(
    method: HttpMethod,
    path: string,
    options: RequestOptions = {}
  ): Promise<{ status: number; data: T }> {
    const repeatable = method !== "POST" || options.idempotencyKey !== undefined;
    let transientRetries = 0;
    let rateLimitRetries = 0;
    let conflictRetried = false;
    let inProgressRetries = 0;

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once<T>(method, path, options);
      } catch (error) {
        if (!(error instanceof ApiError) || options.signal?.aborted) {
          throw error;
        }
        const retry = (reason: RetryInfo["reason"], waitMs: number): Promise<void> => {
          this.onRetry?.({ method, path, attempt, waitMs, reason });
          return this.sleep(waitMs, options.signal);
        };

        if (error.status === 429 && error.retryAfter !== null) {
          const waitMs = error.retryAfter * 1_000;
          // A refused request did nothing, so even a bare POST may go again.
          if (waitMs <= this.maxRetryAfterMs && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
            rateLimitRetries += 1;
            await retry("rate_limited", Math.max(waitMs, 250));
            continue;
          }
          throw error;
        }
        // "Concurrent change; retry once."
        if (error.status === 409 && error.code === "conflict" && repeatable && !conflictRetried) {
          conflictRetried = true;
          await retry("conflict", 300);
          continue;
        }
        // The same idempotency key is still being processed by an earlier attempt.
        if (error.status === 409 && error.body?.retryable === true && inProgressRetries < 5) {
          inProgressRetries += 1;
          await retry("in_progress", 1_000);
          continue;
        }
        const transient = error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
        if (transient && repeatable && error.code !== "maintenance" && transientRetries < MAX_TRANSIENT_RETRIES) {
          transientRetries += 1;
          await retry(error.status === 0 ? "network" : "server", 400 * 2 ** (transientRetries - 1));
          continue;
        }
        throw error;
      }
    }
  }

  private async once<T>(
    method: HttpMethod,
    path: string,
    options: RequestOptions
  ): Promise<{ status: number; data: T }> {
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(name, String(value));
      }
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": this.userAgent
    };
    const key = options.apiKey ?? this.apiKey;
    if (!options.anonymous && key) {
      headers.authorization = `Bearer ${key}`;
    }
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (options.idempotencyKey !== undefined) {
      headers["idempotency-key"] = options.idempotencyKey;
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
        redirect: "error"
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      const timedOut = isAbortError(error);
      const message = timedOut
        ? `No answer from ${url.host} within ${Math.round(this.timeoutMs / 1_000)} s.`
        : `Could not reach ${url.host}.`;
      this.onRequest?.({ method, path, status: null, ms: Date.now() - startedAt, error: message });
      throw new ApiError({
        status: 0,
        code: timedOut ? "timeout" : "network_error",
        message,
        method,
        path,
        cause: error
      });
    }

    const text = await response.text();
    this.onRequest?.({ method, path, status: response.status, ms: Date.now() - startedAt });

    let parsed: unknown = null;
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (response.ok) {
      if (text !== "" && parsed === null) {
        throw new ApiError({
          status: response.status,
          code: "bad_response",
          message: `${url.host} answered ${response.status} with something that is not JSON.`,
          method,
          path
        });
      }
      return { status: response.status, data: parsed as T };
    }

    const body =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    throw new ApiError({
      status: response.status,
      // API Gateway's own answers (throttling, timeouts) carry only `message`.
      code: typeof body?.error === "string" ? body.error : statusCode(response.status),
      message: typeof body?.message === "string" ? body.message : `HTTP ${response.status}`,
      method,
      path,
      retryAfter: parseRetryAfter(response.headers.get("retry-after")),
      body
    });
  }
}
