// A local stand-in for Lemon Squeezy's main API, for `licenses import-lemon`.
//
// Nothing here has seen a real store. Every page it serves is built from the
// examples of Lemon Squeezy's API reference, which are kept as fixtures in
// test/fixtures/lemon/ (copies of the AuthForge repository's
// platform/backend/tests/fixtures/lemon-license-api/, each with its source
// page and the day it was read): the envelope (`meta.page`, `jsonapi`,
// `links`, `data`) and each object's `relationships` and `links` come from the
// list examples, and the objects' attributes from the store a test gives it.
//
// What it enforces is what the documentation requires of a request: the two
// JSON:API headers, the bearer key (401 with the documented errors array
// without it), `filter[...]`, `page[number]` and `page[size]` (1 to 100,
// default 10).

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { listenForFetch } from "./listen.js";

export const LEMON_ORIGIN = "https://api.lemonsqueezy.com";

export interface LemonResource {
  type: string;
  id: string;
  attributes: Record<string, unknown>;
}

export interface LemonStoreData {
  license_keys: LemonResource[];
  license_key_instances: LemonResource[];
  order_items: LemonResource[];
}

interface Template {
  envelope: Record<string, unknown>;
  /** The example object, whose id is "1". */
  item: { relationships?: unknown; links?: unknown };
}

function fixtureFile(name: string): string {
  return readFileSync(new URL(`./fixtures/lemon/${name}`, import.meta.url), "utf8");
}

/** A list example of the API reference, with the `{...},` it elides entries with taken out so that it parses. */
function template(file: string): Template {
  const fixture = JSON.parse(fixtureFile(file)) as { verbatim: string };
  const envelope = JSON.parse(fixture.verbatim.replace(/,\s*\{\.\.\.\},\s*\{\.\.\.\},\s*\]/, "\n  ]")) as Record<string, unknown>;
  return { envelope, item: (envelope.data as Template["item"][])[0] as Template["item"] };
}

const LISTS: Record<string, { collection: keyof LemonStoreData; template: Template; filters: string[] }> = {
  "/v1/license-keys": {
    collection: "license_keys",
    template: template("license-key.list.response.json"),
    filters: ["store_id", "order_id", "order_item_id", "product_id", "status"]
  },
  "/v1/license-key-instances": {
    collection: "license_key_instances",
    template: template("license-key-instance.list.response.json"),
    filters: ["license_key_id"]
  },
  "/v1/order-items": {
    collection: "order_items",
    template: template("order-item.list.response.json"),
    filters: ["order_id", "product_id", "variant_id"]
  }
};

/** The store of the exporter's shared test: the same keys as the import test file 15, as Lemon Squeezy would list them. */
export function sharedStore(): LemonStoreData {
  const { license_keys, license_key_instances, order_items } = JSON.parse(fixtureFile("16-lemon-squeezy-store.json")) as LemonStoreData;
  return { license_keys, license_key_instances, order_items };
}

/** The import file an exporter must make of `sharedStore()`, byte for byte. */
export function sharedStoreImportFile(): string {
  return fixtureFile("16-lemon-squeezy-exporter.csv");
}

/** A made-up license key in the shape of the API reference's example. */
export function lemonKey(id: number, attributes: Record<string, unknown> = {}): LemonResource {
  const key = `AFTEST-STANDIN-${String(id).padStart(6, "0")}`;
  return {
    type: "license-keys",
    id: String(id),
    attributes: {
      store_id: 1001,
      customer_id: 9_000_000 + id,
      order_id: 7_000_000 + id,
      order_item_id: 8_000_000 + id,
      product_id: 2002,
      user_name: `Customer ${id}`,
      user_email: `customer${id}@example.com`,
      key,
      key_short: `XXXX-${key.slice(-12)}`,
      activation_limit: 3,
      instances_count: 0,
      disabled: 0,
      status: "inactive",
      status_formatted: "Inactive",
      expires_at: null,
      created_at: "2025-01-15T10:00:00.000000Z",
      updated_at: "2025-01-15T10:00:00.000000Z",
      ...attributes
    }
  };
}

export function lemonInstance(id: number, licenseKeyId: number, attributes: Record<string, unknown> = {}): LemonResource {
  return {
    type: "license-key-instances",
    id: String(id),
    attributes: {
      license_key_id: licenseKeyId,
      identifier: `${String(id).padStart(8, "0")}-cccc-4ccc-8ccc-cccccccccccc`,
      name: `Machine ${id}`,
      created_at: "2025-03-01T09:00:00.000000Z",
      updated_at: "2025-03-01T09:00:00.000000Z",
      ...attributes
    }
  };
}

/** The order item of a key made with `lemonKey`. */
export function lemonOrderItem(key: LemonResource, attributes: Record<string, unknown> = {}): LemonResource {
  return {
    type: "order-items",
    id: String(key.attributes.order_item_id),
    attributes: {
      order_id: key.attributes.order_id,
      product_id: key.attributes.product_id,
      variant_id: 3003,
      product_name: "Example Product",
      variant_name: "Default",
      price: 999,
      quantity: 1,
      created_at: key.attributes.created_at,
      updated_at: key.attributes.created_at,
      ...attributes
    }
  };
}

/** A store of `count` keys, key `n` with `instancesOf(n)` activations, each key with its order item. */
export function madeStore(count: number, instancesOf: (n: number) => number = () => 0, attributesOf: (n: number) => Record<string, unknown> = () => ({})): LemonStoreData {
  const store: LemonStoreData = { license_keys: [], license_key_instances: [], order_items: [] };
  let instanceId = 0;
  for (let n = 1; n <= count; n++) {
    const instances = instancesOf(n);
    const key = lemonKey(n, { instances_count: instances, ...(instances > 0 ? { status: "active", status_formatted: "Active" } : {}), ...attributesOf(n) });
    store.license_keys.push(key);
    store.order_items.push(lemonOrderItem(key));
    for (let i = 0; i < instances; i++) {
      instanceId += 1;
      store.license_key_instances.push(lemonInstance(instanceId, n));
    }
  }
  return store;
}

export interface LemonRecorded {
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  status: number;
}

export class LemonServer {
  url = "";
  /** The key the stand-in accepts. Made up; in the form of nothing real. */
  readonly apiKey = "lmsq-standin-key-3f9a7c51e2b84d06a1c9";
  store: LemonStoreData = { license_keys: [], license_key_instances: [], order_items: [] };
  /** The most objects a page holds, whatever `page[size]` asks for: small, to make several pages. */
  maxPageSize = 100;
  readonly requests: LemonRecorded[] = [];
  /** Requests made through `fetch` to any other host, as the page saw them. */
  readonly elsewhere: { url: string; headers: Record<string, string>; body: string }[] = [];
  /** Changes a page's body before it is sent: how a test makes an answer the documentation does not describe. */
  tamper: ((path: string, page: number, body: Record<string, unknown>) => unknown) | null = null;
  /** Runs before a page is built: how a test changes the store while it is being read. */
  beforePage: ((path: string, page: number) => void) | null = null;
  /** Answers this status, without a body of its own, to the next `times` requests. */
  failing: { status: number; times: number; headers?: Record<string, string> } | null = null;

  private server: Server | null = null;

  async start(): Promise<this> {
    const server = createServer((req, res) => this.handle(req, res));
    this.server = server;
    this.url = await listenForFetch(server);
    return this;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = null;
  }

  /**
   * A `fetch` in which api.lemonsqueezy.com is this stand-in. Requests to any
   * other host go where they were going, and are noted so that a test can
   * look at everything that left for AuthForge.
   */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === LEMON_ORIGIN) {
      return fetch(this.url + url.pathname + url.search, init);
    }
    this.elsewhere.push({
      url: url.href,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : ""
    });
    return fetch(input, init);
  };

  /** Requests to one list, in order. */
  calls(path: string): LemonRecorded[] {
    return this.requests.filter((request) => request.path === path);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const record: LemonRecorded = { path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, status: 0 };
    this.requests.push(record);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      res.writeHead(status, { "content-type": "application/vnd.api+json", ...headers }).end(body === undefined ? "" : JSON.stringify(body));
    };
    const error = (status: number, title: string, detail: string): void =>
      send(status, { jsonapi: { version: "1.0" }, errors: [{ detail, status: String(status), title }] });

    if (this.failing && this.failing.times > 0) {
      this.failing.times -= 1;
      send(this.failing.status, undefined, this.failing.headers);
      return;
    }
    if (req.method !== "GET") {
      error(405, "Method Not Allowed", "The stand-in only lists.");
      return;
    }
    if (req.headers.accept !== "application/vnd.api+json" || req.headers["content-type"] !== "application/vnd.api+json") {
      error(400, "Bad Request", "The Accept and Content-Type headers must be application/vnd.api+json.");
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.apiKey}`) {
      // The example of the Responses page.
      error(401, "Unauthorized", "Unauthenticated.");
      return;
    }
    const list = LISTS[url.pathname];
    if (!list) {
      error(404, "Not Found", "The stand-in has no such list.");
      return;
    }

    const number = Number(url.searchParams.get("page[number]") ?? 1);
    const asked = Number(url.searchParams.get("page[size]") ?? 10);
    if (!Number.isInteger(number) || number < 1 || !Number.isInteger(asked) || asked < 1 || asked > 100) {
      error(400, "Bad Request", "page[number] and page[size] are out of range.");
      return;
    }
    this.beforePage?.(url.pathname, number);
    let items = this.store[list.collection];
    for (const [name, value] of url.searchParams) {
      const filter = /^filter\[(.+)\]$/.exec(name)?.[1];
      if (filter === undefined) {
        continue;
      }
      if (!list.filters.includes(filter)) {
        error(400, "Bad Request", `The list has no filter ${filter}.`);
        return;
      }
      items = items.filter((item) => String(item.attributes[filter]) === value);
    }
    const size = Math.min(asked, this.maxPageSize);
    const lastPage = Math.max(1, Math.ceil(items.length / size));
    const chunk = items.slice((number - 1) * size, number * size);
    const collection = url.pathname.replace("/v1/", "");
    const link = (page: number): string => `${LEMON_ORIGIN}${url.pathname}?page%5Bnumber%5D=${page}&page%5Bsize%5D=${size}&sort=id`;
    const body: Record<string, unknown> = {
      ...list.template.envelope,
      meta: {
        page: {
          currentPage: number,
          from: chunk.length === 0 ? null : (number - 1) * size + 1,
          lastPage,
          perPage: size,
          to: chunk.length === 0 ? null : (number - 1) * size + chunk.length,
          total: items.length
        }
      },
      links: {
        first: link(1),
        last: link(lastPage),
        ...(number < lastPage ? { next: link(number + 1) } : {}),
        ...(number > 1 ? { prev: link(number - 1) } : {})
      },
      data: chunk.map((item) => ({
        ...item,
        // The example's own relationships and links, for this object's id.
        ...(JSON.parse(
          JSON.stringify({ relationships: list.template.item.relationships, links: list.template.item.links }).replaceAll(
            `/v1/${collection}/1`,
            `/v1/${collection}/${item.id}`
          )
        ) as object)
      }))
    };
    send(200, this.tamper ? this.tamper(url.pathname, number, body) : body, {
      "x-ratelimit-limit": "300",
      "x-ratelimit-remaining": "299"
    });
  }
}

export async function startLemonServer(store?: LemonStoreData): Promise<LemonServer> {
  const server = await new LemonServer().start();
  if (store) {
    server.store = store;
  }
  return server;
}
