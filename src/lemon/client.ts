// Reads a Lemon Squeezy store through its main API, for `licenses import-lemon`.
//
// Built from Lemon Squeezy's public documentation alone (read 2026-12-11 and
// 2026-12-12); it has not been run against a live store. That is why every
// answer is checked against the documented shape before anything is used: a
// field that is missing or of another type stops the run and is named.
//
//   https://docs.lemonsqueezy.com/api/getting-started/requests   headers, pagination, filters
//   https://docs.lemonsqueezy.com/api/getting-started/responses  the errors array
//   https://docs.lemonsqueezy.com/api                            300 calls a minute, 429 beyond
//   https://docs.lemonsqueezy.com/api/license-keys/the-license-key-object
//   https://docs.lemonsqueezy.com/api/license-key-instances/the-license-key-instance-object
//   https://docs.lemonsqueezy.com/api/order-items/the-order-item-object
//
// The API key is held by this object and nowhere else. It is sent as the
// Authorization header of requests to LEMON_API_URL, which is a constant, and
// a redirect is refused rather than followed.

import { CliError, Exit, isAbortError } from "../core/errors.js";

export const LEMON_API_URL = "https://api.lemonsqueezy.com";
/** The most the API returns per page ("maximum is 100"). */
export const LEMON_PAGE_SIZE = 100;

const ISSUES_URL = "https://github.com/AuthForgeCC/authforge-cli/issues";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_TRANSIENT_RETRIES = 2;
const MAX_RATE_LIMIT_WAITS = 3;
/** The documented limit is per minute; the page names no Retry-After header. */
const RATE_LIMIT_WAIT_SECONDS = 60;
/** A list that claims more pages than this is not followed: 100,000 objects. */
const MAX_PAGES = 1_000;

export type LemonStatus = "inactive" | "active" | "expired" | "disabled";
const LEMON_STATUSES: readonly string[] = ["inactive", "active", "expired", "disabled"];

export interface LemonKey {
  id: number;
  storeId: number;
  customerId: number;
  orderId: number;
  orderItemId: number;
  productId: number;
  userName: string;
  userEmail: string;
  key: string;
  /** `null` and `0` both mean no limit. */
  activationLimit: number | null;
  instancesCount: number;
  disabled: boolean;
  status: LemonStatus;
  expiresAt: string | null;
  createdAt: string;
}

export interface LemonInstance {
  /** The object's own id. Not what an app stored: that is `identifier`. */
  id: number;
  licenseKeyId: number;
  identifier: string;
  name: string;
  createdAt: string;
}

export interface LemonOrderItem {
  id: number;
  productId: number;
  variantId: number;
  productName: string;
  variantName: string;
}

/** One list, read to its last page. */
export interface LemonList<T> {
  items: T[];
  /** `meta.page.total` of the last page read. */
  reported: number;
  /** `meta.page.total` of the first page. Another number than `reported` means the list changed while it was read. */
  reportedAtStart: number;
  pages: number;
}

export interface LemonRequestLog {
  path: string;
  page: number;
  status: number | null;
  ms: number;
}

export interface LemonClientOptions {
  apiKey: string;
  fetch: typeof fetch;
  userAgent: string;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** `--debug`: one line per request. Never the headers. */
  onRequest?: (log: LemonRequestLog) => void;
  /** Called before sitting out a rate limit. */
  onWait?: (seconds: number) => void;
}

function describe(value: unknown): string {
  if (value === undefined) {
    return "is missing";
  }
  if (value === null) {
    return "is null";
  }
  if (Array.isArray(value)) {
    return "is a list";
  }
  switch (typeof value) {
    case "string":
      return "is text";
    case "number":
      return Number.isInteger(value) ? "is a whole number" : "is a number with decimals";
    case "boolean":
      return "is true or false";
    default:
      return "is an object";
  }
}

/** A Lemon Squeezy answer that its documentation does not describe. Nothing has been written when this is thrown. */
export function shapeError(request: string, field: string, expected: string, found: unknown, shown?: string): CliError {
  // The value itself is not repeated: it may be a customer's name, email or key.
  const got = shown !== undefined ? `is ${shown}` : describe(found);
  return new CliError({
    code: "lemon_unexpected_response",
    message: `Lemon Squeezy's answer to ${request} is not what its documentation describes: ${field} should be ${expected}, and ${got}.`,
    hint: `Nothing was read further and nothing was written. This command is in beta and uses only what Lemon Squeezy documents.\nPlease report the field named above (not your data): ${ISSUES_URL}`
  });
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Reads the fields of one object of a page, each checked as it is read. */
class Reader {
  constructor(
    private readonly request: string,
    private readonly where: string,
    private readonly source: Json
  ) {}

  private fail(name: string, expected: string, shown?: string): never {
    throw shapeError(this.request, `${this.where}.${name}`, expected, this.source[name], shown);
  }

  integer(name: string): number {
    const value = this.source[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      this.fail(name, "a whole number");
    }
    return value as number;
  }

  integerOrNull(name: string): number | null {
    return this.source[name] === null ? null : this.integer(name);
  }

  text(name: string): string {
    const value = this.source[name];
    if (typeof value !== "string") {
      this.fail(name, "text");
    }
    return value as string;
  }

  textOrNull(name: string): string | null {
    return this.source[name] === null ? null : this.text(name);
  }

  oneOf<T extends string>(name: string, words: readonly string[]): T {
    const value = this.source[name];
    if (typeof value !== "string" || !words.includes(value)) {
      // A status word is not personal data, so it is shown.
      this.fail(
        name,
        `one of ${words.join(", ")}`,
        typeof value === "string" ? `"${value.slice(0, 40)}"` : undefined
      );
    }
    return value as T;
  }

  /** `disabled`: described as true or false, shown as 0 in every example. */
  flag(name: string): boolean {
    const value = this.source[name];
    if (value === true || value === 1) {
      return true;
    }
    if (value === false || value === 0) {
      return false;
    }
    return this.fail(name, "true, false, 1 or 0");
  }
}

/** The envelope of one object: its type, its id as digits, and its attributes. */
function resource(request: string, where: string, item: unknown, type: string): { id: number; attributes: Reader } {
  if (!isObject(item)) {
    throw shapeError(request, where, "an object", item);
  }
  if (item.type !== type) {
    throw shapeError(
      request,
      `${where}.type`,
      `"${type}"`,
      item.type,
      typeof item.type === "string" ? `"${item.type.slice(0, 40)}"` : undefined
    );
  }
  if (typeof item.id !== "string" || !/^\d{1,15}$/.test(item.id)) {
    throw shapeError(request, `${where}.id`, "a number written as text", item.id);
  }
  if (!isObject(item.attributes)) {
    throw shapeError(request, `${where}.attributes`, "an object", item.attributes);
  }
  return { id: Number(item.id), attributes: new Reader(request, `${where}.attributes`, item.attributes) };
}

function readKey(request: string, where: string, item: unknown): LemonKey {
  const { id, attributes: a } = resource(request, where, item, "license-keys");
  const key = a.text("key");
  if (key === "") {
    throw shapeError(request, `${where}.attributes.key`, "the license key", key, "empty");
  }
  return {
    id,
    storeId: a.integer("store_id"),
    customerId: a.integer("customer_id"),
    orderId: a.integer("order_id"),
    orderItemId: a.integer("order_item_id"),
    productId: a.integer("product_id"),
    userName: a.text("user_name"),
    userEmail: a.text("user_email"),
    key,
    activationLimit: a.integerOrNull("activation_limit"),
    instancesCount: a.integer("instances_count"),
    disabled: a.flag("disabled"),
    status: a.oneOf<LemonStatus>("status", LEMON_STATUSES),
    expiresAt: a.textOrNull("expires_at"),
    createdAt: a.text("created_at")
  };
}

function readInstance(request: string, where: string, item: unknown): LemonInstance {
  const { id, attributes: a } = resource(request, where, item, "license-key-instances");
  return {
    id,
    licenseKeyId: a.integer("license_key_id"),
    identifier: a.text("identifier"),
    name: a.text("name"),
    createdAt: a.text("created_at")
  };
}

function readOrderItem(request: string, where: string, item: unknown): LemonOrderItem {
  const { id, attributes: a } = resource(request, where, item, "order-items");
  return {
    id,
    productId: a.integer("product_id"),
    variantId: a.integer("variant_id"),
    productName: a.text("product_name"),
    variantName: a.text("variant_name")
  };
}

export class LemonClient {
  readonly #apiKey: string;
  private readonly options: Omit<LemonClientOptions, "apiKey">;

  constructor(options: LemonClientOptions) {
    const { apiKey, ...rest } = options;
    this.#apiKey = apiKey;
    this.options = rest;
  }

  /** `GET /v1/license-keys`, every page. */
  licenseKeys(
    filters: { storeId?: string; productId?: string },
    onPage?: (read: number, total: number) => void
  ): Promise<LemonList<LemonKey>> {
    return this.list(
      "/v1/license-keys",
      { ...(filters.storeId ? { store_id: filters.storeId } : {}), ...(filters.productId ? { product_id: filters.productId } : {}) },
      readKey,
      onPage
    );
  }

  /** `GET /v1/license-key-instances`, every page. Its only filter is one key's id, so the whole list is read. */
  licenseKeyInstances(onPage?: (read: number, total: number) => void): Promise<LemonList<LemonInstance>> {
    return this.list("/v1/license-key-instances", {}, readInstance, onPage);
  }

  /** `GET /v1/order-items`, every page. It has no store filter. */
  orderItems(
    filters: { productId?: string },
    onPage?: (read: number, total: number) => void
  ): Promise<LemonList<LemonOrderItem>> {
    return this.list("/v1/order-items", filters.productId ? { product_id: filters.productId } : {}, readOrderItem, onPage);
  }

  private async list<T>(
    path: string,
    filters: Record<string, string>,
    read: (request: string, where: string, item: unknown) => T,
    onPage?: (read: number, total: number) => void
  ): Promise<LemonList<T>> {
    const items: T[] = [];
    let reportedAtStart = 0;
    for (let page = 1; ; page++) {
      const request = `GET ${path} (page ${page})`;
      const body = await this.get(path, filters, page);
      const meta = isObject(body.meta) && isObject(body.meta.page) ? body.meta.page : null;
      if (meta === null) {
        throw shapeError(request, "meta.page", "an object", isObject(body.meta) ? body.meta.page : body.meta);
      }
      const paging = new Reader(request, "meta.page", meta);
      const currentPage = paging.integer("currentPage");
      const lastPage = paging.integer("lastPage");
      const total = paging.integer("total");
      if (currentPage !== page) {
        throw shapeError(request, "meta.page.currentPage", `${page}, the page that was asked for`, currentPage, String(currentPage));
      }
      if (!Array.isArray(body.data)) {
        throw shapeError(request, "data", "a list", body.data);
      }
      body.data.forEach((item, index) => items.push(read(request, `data[${index}]`, item)));
      if (page === 1) {
        reportedAtStart = total;
      }
      onPage?.(items.length, total);
      if (page >= lastPage) {
        return { items, reported: total, reportedAtStart, pages: page };
      }
      if (page >= MAX_PAGES) {
        throw shapeError(request, "meta.page.lastPage", `at most ${MAX_PAGES} pages`, lastPage, String(lastPage));
      }
    }
  }

  private async get(path: string, filters: Record<string, string>, page: number): Promise<Json> {
    const url = new URL(LEMON_API_URL + path);
    for (const [name, value] of Object.entries(filters)) {
      url.searchParams.set(`filter[${name}]`, value);
    }
    url.searchParams.set("page[number]", String(page));
    url.searchParams.set("page[size]", String(LEMON_PAGE_SIZE));
    const request = `GET ${path} (page ${page})`;
    const { fetch: fetchImpl, sleep, signal, userAgent, onRequest, onWait } = this.options;

    let transient = 0;
    let waits = 0;
    for (;;) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const startedAt = Date.now();
      let response: Response;
      let text: string;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: {
            accept: "application/vnd.api+json",
            "content-type": "application/vnd.api+json",
            authorization: `Bearer ${this.#apiKey}`,
            "user-agent": userAgent
          },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          // The key goes to this host only.
          redirect: "error"
        });
        text = await response.text();
      } catch (error) {
        if (signal?.aborted) {
          throw error;
        }
        onRequest?.({ path, page, status: null, ms: Date.now() - startedAt });
        if (transient < MAX_TRANSIENT_RETRIES) {
          transient += 1;
          await sleep(400 * 2 ** (transient - 1), signal);
          continue;
        }
        // The system's own word for what went wrong (ECONNRESET, ENOTFOUND): a code, never the request.
        const cause = (error as { cause?: { code?: unknown } }).cause?.code;
        const why = typeof cause === "string" && /^[A-Z][A-Z0-9_]{2,40}$/.test(cause) ? ` (${cause})` : "";
        throw new CliError({
          code: isAbortError(error) ? "lemon_timeout" : "lemon_unreachable",
          message: isAbortError(error)
            ? `No answer from ${url.host} within ${REQUEST_TIMEOUT_MS / 1_000} s.`
            : `Could not reach ${url.host}${why}.`,
          hint: "Nothing was written. Check your connection and run the command again.",
          exitCode: Exit.unavailable
        });
      }
      onRequest?.({ path, page, status: response.status, ms: Date.now() - startedAt });

      if (response.status === 429 && waits < MAX_RATE_LIMIT_WAITS) {
        waits += 1;
        const header = Number(response.headers.get("retry-after"));
        const seconds = Number.isFinite(header) && header > 0 ? Math.min(header, 300) : RATE_LIMIT_WAIT_SECONDS;
        onWait?.(seconds);
        await sleep(seconds * 1_000, signal);
        continue;
      }
      if ((response.status === 502 || response.status === 503 || response.status === 504) && transient < MAX_TRANSIENT_RETRIES) {
        transient += 1;
        await sleep(400 * 2 ** (transient - 1), signal);
        continue;
      }

      let parsed: unknown;
      try {
        parsed = text === "" ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        throw this.httpError(request, response.status, parsed);
      }
      if (!isObject(parsed)) {
        throw shapeError(request, "the answer", "a JSON object", parsed, parsed === undefined ? "not JSON" : undefined);
      }
      return parsed;
    }
  }

  private httpError(request: string, status: number, body: unknown): CliError {
    // "A 4xx error will always contain valid JSON:API errors array": detail, status, title.
    let detail = "";
    if (isObject(body) && Array.isArray(body.errors) && isObject(body.errors[0])) {
      const first = body.errors[0];
      detail = [first.title, first.detail].filter((part): part is string => typeof part === "string").join(": ");
    }
    // Lemon Squeezy has no reason to repeat the key, and it is still never shown.
    const said = detail === "" ? "" : ` (${detail.split(this.#apiKey).join("[the key]").slice(0, 200)})`;
    if (status === 401) {
      return new CliError({
        code: "lemon_unauthorized",
        message: `Lemon Squeezy did not accept the API key${said}.`,
        hint:
          "Check LEMON_API_KEY. Keys are made in Lemon Squeezy under Settings > API; they are valid for a year,\nand a key made in test mode reads the test store. Nothing was written.",
        exitCode: Exit.auth,
        status
      });
    }
    if (status === 429) {
      return new CliError({
        code: "lemon_rate_limited",
        message: "Lemon Squeezy keeps answering that too many requests were made (its limit is 300 a minute).",
        hint: "Nothing was written. Run the command again in a few minutes.",
        exitCode: Exit.rateLimited,
        status
      });
    }
    return new CliError({
      code: "lemon_http_error",
      message: `Lemon Squeezy answered ${request} with HTTP ${status}${said}.`,
      hint: "Nothing was written.",
      exitCode: status >= 500 ? Exit.unavailable : Exit.failure,
      status
    });
  }
}
