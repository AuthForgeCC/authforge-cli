// `licenses import-lemon` against two stand-ins: the fake AuthForge, and a
// Lemon Squeezy built from the examples of its API reference (lemon-server.ts).
// No test here calls the real Lemon Squeezy, and no real key exists in it.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { License } from "../src/api/types.js";
import { defaultPreviewName } from "../src/commands/lemon.js";
import type { LemonInstance } from "../src/lemon/client.js";
import { csvCell, instancesToWrite, LEMON_IMPORT_COLUMNS, seatsCell, splitRows, type ExportRow } from "../src/lemon/export.js";
import { parseCsv } from "./fake-import.js";
import type { FakeApp } from "./fake-server.js";
import { Sandbox, type CliResult, type CliRunOptions } from "./helpers.js";
import {
  lemonKey,
  lemonOrderItem,
  LemonServer,
  madeStore,
  sharedStore,
  sharedStoreImportFile,
  startLemonServer,
  type LemonResource
} from "./lemon-server.js";

let box: Sandbox;
let lemon: LemonServer;
let key: string;
let app: FakeApp;

beforeEach(async () => {
  box = await Sandbox.create();
  lemon = await startLemonServer();
  key = box.server.addKey({ scopes: ["read:apps", "read:licenses", "write:licenses"] });
  app = box.server.addApp("Launcher");
});

afterEach(async () => {
  await lemon.close();
  await box.dispose();
});

/** The command, with api.lemonsqueezy.com answered by the stand-in and its key in the environment. */
const run = (args: string[], options: CliRunOptions = {}): Promise<CliResult> =>
  box.withKey(key, ["licenses", "import-lemon", "-a", app.appId, ...args], {
    fetch: lemon.fetch,
    ...options,
    env: { LEMON_API_KEY: lemon.apiKey, ...options.env }
  });

interface ImportBody {
  appId: string;
  csv: string;
  dryRun: boolean;
}

const importCalls = (): ImportBody[] => box.server.calls("POST", "/v1/licenses/import").map((call) => call.body as ImportBody);
const writes = (): ImportBody[] => importCalls().filter((body) => body.dryRun !== true);

interface StoredOrigin {
  licenseKeyId: number;
  storeId: number;
  productId: number;
  variantId?: number;
  orderId?: number;
  orderItemId?: number;
  customerId?: number;
  productName?: string;
  variantName?: string;
  customerName?: string;
  customerEmail?: string;
  instances: { id: string; name: string; createdAt: string }[];
}

function stored(licenseKey: string): License & { origin: StoredOrigin } {
  const license = box.server.licenses.get(licenseKey);
  if (!license) {
    throw new Error(`${licenseKey} was not imported`);
  }
  return license as License & { origin: StoredOrigin };
}

const byKey = (name: string): LemonResource => {
  const found = lemon.store.license_keys.find((item) => String(item.attributes.key).endsWith(name));
  if (!found) {
    throw new Error(`no key ${name} in the store`);
  }
  return found;
};

describe("a store of several pages", () => {
  it("is imported, and what AuthForge holds is what the stand-in holds", async () => {
    // 250 keys with 0 to 3 activations each; 60 a page makes 5 pages of keys.
    lemon.store = madeStore(250, (n) => n % 4);
    lemon.maxPageSize = 60;
    const result = await run(["--yes"]);
    expect(result.stderr).not.toContain("error");
    expect(result.code, result.stderr).toBe(0);

    // Every page of each list was asked for, in order, 100 at a time.
    const instances = lemon.store.license_key_instances.length;
    expect(lemon.calls("/v1/license-keys").map((call) => call.query["page[number]"])).toEqual(["1", "2", "3", "4", "5"]);
    expect(lemon.calls("/v1/license-key-instances")).toHaveLength(Math.ceil(instances / 60));
    expect(lemon.calls("/v1/order-items")).toHaveLength(5);
    expect(lemon.requests.every((call) => call.query["page[size]"] === "100" && call.status === 200)).toBe(true);

    // The preview sets Lemon Squeezy's count beside AuthForge's.
    expect(result.stdout).toMatch(/License keys\s+250\s+250/);
    expect(result.stdout).toMatch(new RegExp(`Activations\\s+${instances}\\s+${instances}`));
    expect(result.stdout).toContain("Imported 250 licenses from Lemon Squeezy");

    // Every key, field by field, against the store it came from.
    expect(box.server.licenses.size).toBe(250);
    for (const item of lemon.store.license_keys) {
      const a = item.attributes;
      const license = stored(String(a.key));
      const theirs = lemon.store.license_key_instances.filter((instance) => instance.attributes.license_key_id === Number(item.id));
      expect(license.appId).toBe(app.appId);
      expect(license.status).toBe("active");
      expect(license.expiresAt).toBeNull();
      expect(license.maxHwidSlots).toBe(3);
      expect(license.email).toBe(a.user_email);
      expect(license.origin).toMatchObject({
        licenseKeyId: Number(item.id),
        storeId: a.store_id,
        productId: a.product_id,
        variantId: 3003,
        orderId: a.order_id,
        orderItemId: a.order_item_id,
        customerId: a.customer_id,
        productName: "Example Product",
        variantName: "Default",
        customerName: a.user_name,
        customerEmail: a.user_email
      });
      expect(license.origin.instances.map((instance) => instance.id)).toEqual(theirs.map((instance) => instance.attributes.identifier));
      expect(license.origin.instances.map((instance) => instance.name)).toEqual(theirs.map((instance) => instance.attributes.name));
      // Each activation holds a seat, under the id the app stored.
      expect([...(license.hwidList ?? [])].sort()).toEqual(theirs.map((instance) => `lsinst:${instance.attributes.identifier}`).sort());
    }
  });

  it("makes of the shared store the shared import file, byte for byte", async () => {
    lemon.store = sharedStore();
    lemon.maxPageSize = 5;
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(0);

    // What was checked and what was imported is the file every exporter must produce from this store.
    const calls = importCalls();
    expect(calls.map((call) => call.dryRun)).toEqual([true, false]);
    expect(calls[0]?.csv).toBe(sharedStoreImportFile());
    expect(calls[1]?.csv).toBe(sharedStoreImportFile());

    // Lemon Squeezy's count beside AuthForge's: 17 keys listed, 2 that the import refuses.
    expect(result.stdout).toMatch(/License keys\s+17\s+15\s+2 left out/);
    expect(result.stdout).toContain("Left out (2)");
    expect(result.stdout).toContain("AFTEST-EXPORT-NODATE");
    expect(box.server.licenses.size).toBe(15);
    expect(box.server.licenses.has("short")).toBe(false);

    // The decisions an exporter makes, as they arrive.
    expect(stored(String(byKey("UNLIMITED").attributes.key)).unlimitedHwidSlots).toBe(true);
    expect(stored("AFTEST-EXPORT-LIMIT0").unlimitedHwidSlots).toBe(true);
    expect(stored(String(byKey("LIMIT25").attributes.key)).maxHwidSlots).toBe(16);
    expect(stored(String(byKey("DISABLED").attributes.key)).status).toBe("revoked");
    expect(stored("AFTEST-EXPORT-FLAGONLY").status).toBe("revoked");
    const many = stored("AFTEST-EXPORT-MANY");
    expect(many.origin.instances).toHaveLength(100);
    expect(result.stdout).toContain("more than 100 activations");
    const quotes = stored("AFTEST-EXPORT-QUOTES");
    expect(quotes.origin.customerName).toBe('Müller, "Max"');
    expect(quotes.origin.instances[0]?.name).toBe('Max\'s "work" PC, 東京');
    const other = stored("AFTEST-EXPORT-OTHERPRODUCT");
    expect(other.origin.variantId).toBeUndefined();
    expect(other.origin.productName).toBeUndefined();
    expect(result.stdout).toContain("without a variant");
    // An activation of a key that was not read is not attached to any license.
    expect([...box.server.licenses.values()].flatMap((license) => (license as License & { origin: StoredOrigin }).origin.instances.map((i) => i.name))).not.toContain(
      "Elsewhere"
    );
  });

  it("asks Lemon Squeezy for one product or one store when told to", async () => {
    lemon.store = madeStore(6, () => 1, (n) => (n > 4 ? { product_id: 7777 } : {}));
    lemon.store.order_items = lemon.store.license_keys.map((item) => lemonOrderItem(item));
    const result = await run(["--product-id", "7777", "--store-id", "1001", "--yes"]);
    expect(result.code, result.stderr).toBe(0);
    expect(lemon.calls("/v1/license-keys")[0]?.query).toMatchObject({ "filter[product_id]": "7777", "filter[store_id]": "1001" });
    expect(lemon.calls("/v1/order-items")[0]?.query).toMatchObject({ "filter[product_id]": "7777" });
    expect([...box.server.licenses.keys()].sort()).toEqual(["AFTEST-STANDIN-000005", "AFTEST-STANDIN-000006"]);
    // The four activations of the other product's keys were read and belong to no key here.
    expect(stored("AFTEST-STANDIN-000005").origin.instances).toHaveLength(1);

    const bad = await run(["--product-id", "seven"]);
    expect(bad.code, bad.stderr).toBe(2);
    expect(bad.stderr).toContain("not a Lemon Squeezy ID");
  });

  it("--no-activations leaves the activations out and does not read their list", async () => {
    lemon.store = madeStore(6, (n) => n % 3);
    const result = await run(["--no-activations", "--yes"]);
    expect(result.code, result.stderr).toBe(0);
    expect(lemon.calls("/v1/license-key-instances")).toHaveLength(0);
    expect(lemon.calls("/v1/license-keys")).toHaveLength(1);
    expect(result.stdout).toMatch(/Activations\s+6\s+0\s+left out \(--no-activations\)/);
    expect(result.stdout).toContain("6 activations are left out (--no-activations)");
    // Counts that differ because nothing was read are not a reason to refuse --yes.
    expect(box.server.licenses.size).toBe(6);
    for (const license of box.server.licenses.values()) {
      expect(license.hwidList).toEqual([]);
      expect((license as License & { origin: StoredOrigin }).origin.instances).toEqual([]);
      expect((license as License & { origin: StoredOrigin }).origin.licenseKeyId).toBeGreaterThan(0);
    }
    const header = parseCsv(importCalls()[0]?.csv ?? "")[0] as string[];
    expect(parseCsv(importCalls()[0]?.csv ?? "").slice(1).every((cells) => (cells[header.indexOf("lemon_instances")] ?? "") === "")).toBe(true);
  });

  it("says so when the store has no keys", async () => {
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Nothing to import");
    expect(importCalls()).toHaveLength(0);
  });
});

describe("nothing is written before the preview was shown and confirmed", () => {
  beforeEach(() => {
    lemon.store = madeStore(12, (n) => (n === 3 ? 5 : 0), (n) => (n === 7 ? { activation_limit: 40 } : {}));
  });

  const expectPreview = (text: string): void => {
    expect(text).toContain("the preview. Nothing has been written.");
    expect(text).toMatch(/License keys\s+12\s+12/);
    expect(text).toMatch(/Activation limit above 16\s+1\s+1\s+imported with 16 seats/);
    expect(text).toMatch(/recorded without a seat\s+2/);
  };

  it("without a terminal and without --yes it shows the preview, refuses, and writes nothing", async () => {
    const result = await run([]);
    expect(result.code, result.stderr).toBe(2);
    expectPreview(result.stdout);
    expect(result.stderr).toContain("--yes");
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);
  });

  it("with --json the preview is on stderr before the refusal, and nothing is written", async () => {
    const result = await run(["--json"]);
    expect(result.code, result.stderr).toBe(2);
    expectPreview(result.stderr);
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);

    const confirmed = await run(["--json", "--yes"]);
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expectPreview(confirmed.stderr);
    const out = confirmed.json();
    expect(out).toMatchObject({ beta: true, dryRun: false, written: true, imported: { created: 12 } });
    expect(out.lemonSqueezy.listed.keys).toEqual({ reported: 12, reportedAtStart: 12, read: 12, repeated: 0 });
    expect(out.authforge.totals.licenses).toBe(12);
    expect(box.server.licenses.size).toBe(12);
  });

  it("in a terminal, answering no writes nothing", async () => {
    const result = await run([], { tty: true, stdin: "n\n" });
    expectPreview(result.stdout);
    expect(result.stderr).toContain("Import 12 licenses into");
    expect(result.code, result.stderr).not.toBe(0);
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);
  });

  it("in a terminal, answering yes imports exactly the text that was previewed", async () => {
    const result = await run([], { tty: true, stdin: "y\n" });
    expect(result.code, result.stderr).toBe(0);
    expectPreview(result.stdout);
    expect(result.stdout.indexOf("the preview. Nothing has been written.")).toBeLessThan(result.stdout.indexOf("Imported 12 licenses"));
    const calls = importCalls();
    expect(calls.map((call) => call.dryRun)).toEqual([true, false]);
    expect(calls[1]?.csv).toBe(calls[0]?.csv);
    expect(box.server.licenses.size).toBe(12);
    expect(result.stderr).toContain("authforge licenses import-undo");
  });

  it("--dry-run stops after the preview, even with --yes, and writes the preview to a file", async () => {
    const out = join(box.dir, "preview.json");
    const result = await run(["--dry-run", "--yes", "--out", out]);
    expect(result.code, result.stderr).toBe(0);
    expectPreview(result.stdout);
    expect(result.stdout).toContain(out);
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);

    const preview = JSON.parse(await readFile(out, "utf8"));
    expect(preview).toMatchObject({ beta: true, written: false, app: { id: app.appId }, countsDiffer: false });
    expect(preview.lemonSqueezy.totals).toMatchObject({ licenseKeys: 12, activationsCounted: 5, activationsListed: 5, limitAboveMaxSeats: 1 });
    expect(preview.authforge.totals).toMatchObject({ licenses: 12, lemon: { licenses: 12, instances: 5, instancesActive: 3, instancesWithoutSeat: 2 } });
    expect(preview.rows).toHaveLength(12);
    // Every license as it would be stored.
    const third = preview.rows[2];
    expect(third).toMatchObject({ key: "AFTEST-STANDIN-000003", outcome: "would_be_created", lemonSqueezy: { licenseKeyId: 3, activationsListed: 5, activationsWritten: 5 } });
    expect(third.license.hwidList).toHaveLength(3);
    expect(third.license.origin.instances).toHaveLength(5);
    expect(third.changes[0]).toMatchObject({ code: "instances_without_seat" });
    expect(preview.rows[6].changes[0]).toMatchObject({ code: "seats_capped", before: "40", after: "16" });

    // A file that exists is not overwritten.
    const again = await run(["--dry-run", "--out", out]);
    expect(again.code, again.stderr).toBe(1);
    expect(again.stderr).toContain("already exists");
  });

  it("every write, in every run of this file's kind, repeats a text that was checked first", async () => {
    box.server.importPreviewMaxBytes = 6_000;
    await run(["--yes"]);
    const calls = importCalls();
    const checked = new Set<string>();
    for (const call of calls) {
      if (call.dryRun) {
        checked.add(call.csv);
      } else {
        expect(checked.has(call.csv)).toBe(true);
      }
    }
    expect(writes().length).toBeGreaterThan(1);
    expect(box.server.licenses.size).toBe(12);
  });
});

describe("the Lemon Squeezy key", () => {
  async function filesUnder(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true, recursive: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  }

  it("is in no file the CLI writes, in no request to AuthForge and in no output", async () => {
    lemon.store = madeStore(8, (n) => n % 3);
    const secret = lemon.apiKey;
    // Signed in as a person is, so that the CLI has a settings file and a credentials file to write to.
    const signedIn = (args: string[]): Promise<CliResult> =>
      box.cli(["licenses", "import-lemon", "-a", app.appId, ...args], { fetch: lemon.fetch, env: { LEMON_API_KEY: secret } });
    const results = [
      await box.cli(["login", "--scopes", "all"], { fetch: lemon.fetch, env: { LEMON_API_KEY: secret } }),
      await signedIn(["--dry-run", "--out", join(box.dir, "preview.json"), "--debug"]),
      await run(["--dry-run", "--out", join(box.dir, "preview-2.json"), "--json", "--debug"]),
      await signedIn(["--yes", "--out", join(box.dir, "preview-3.json"), "--debug"]),
      await run(["--yes", "--json"])
    ];
    expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0, 0]);
    expect(box.server.licenses.size).toBe(8);

    // The stand-in did get it: the test would pass for the wrong reason if the key went nowhere.
    expect(lemon.requests.length).toBeGreaterThan(8);
    expect(lemon.requests.every((call) => call.headers.authorization === `Bearer ${secret}`)).toBe(true);

    // No file under the settings folder, where the previews were written too.
    const files = await filesUnder(box.dir);
    expect(files.map((file) => file.slice(box.dir.length + 1)).sort()).toEqual(
      ["config.json", "credentials.json", "preview-2.json", "preview-3.json", "preview.json"].sort()
    );
    for (const file of files) {
      expect(await readFile(file, "utf8"), file).not.toContain(secret);
    }
    // No request AuthForge received: path, query, headers or body.
    expect(box.server.calls("POST", "/v1/licenses/import")).toHaveLength(5);
    expect(JSON.stringify(box.server.requests)).not.toContain(secret);
    // Nor anything that left through fetch for a host other than api.lemonsqueezy.com.
    expect(lemon.elsewhere.length).toBe(box.server.requests.length);
    expect(JSON.stringify(lemon.elsewhere)).not.toContain(secret);
    // Nor the screen, with --debug on.
    for (const result of results) {
      expect(result.rawStdout + result.rawStderr).not.toContain(secret);
    }
    expect(results[1]?.stderr).toContain("GET api.lemonsqueezy.com/v1/license-keys page 1 200");
  });

  it("is asked for without being shown when it is not in the environment", async () => {
    lemon.store = madeStore(2);
    const out = join(box.dir, "preview.json");
    const result = await run(["--dry-run", "--out", out], { tty: true, stdin: `${lemon.apiKey}\n`, env: { LEMON_API_KEY: undefined } });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain("Lemon Squeezy API key (not shown, not stored)");
    expect(result.rawStdout + result.rawStderr).not.toContain(lemon.apiKey);
    expect(lemon.requests[0]?.headers.authorization).toBe(`Bearer ${lemon.apiKey}`);
    expect(await readFile(out, "utf8")).not.toContain(lemon.apiKey);
  });

  it("cannot be given as a flag, and is required", async () => {
    const flag = await run(["--api-key", "x"], { env: { LEMON_API_KEY: undefined } });
    expect(flag.code, flag.stderr).toBe(2);
    const missing = await run(["--yes"], { env: { LEMON_API_KEY: undefined } });
    expect(missing.code, missing.stderr).toBe(2);
    expect(missing.stderr).toContain("LEMON_API_KEY");
    expect(lemon.requests).toHaveLength(0);
    expect(importCalls()).toHaveLength(0);
  });

  it("that Lemon Squeezy refuses stops the run, and is not repeated in the message", async () => {
    lemon.store = madeStore(3);
    const wrong = "lmsq-standin-wrong-key-000000000000";
    const result = await run(["--yes"], { env: { LEMON_API_KEY: wrong } });
    expect(result.code, result.stderr).toBe(3);
    expect(result.stderr).toContain("Lemon Squeezy did not accept the API key");
    expect(result.stdout + result.stderr).not.toContain(wrong);
    expect(importCalls()).toHaveLength(0);
  });

  it("goes to api.lemonsqueezy.com only: a redirect is not followed", async () => {
    lemon.store = madeStore(3);
    const seen: { url: string; redirect: string | undefined }[] = [];
    const watching: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (new Headers(init?.headers).get("authorization") === `Bearer ${lemon.apiKey}`) {
        seen.push({ url, redirect: init?.redirect });
      }
      return lemon.fetch(input, init);
    };
    const result = await run(["--dry-run", "--out", join(box.dir, "p.json")], { fetch: watching });
    expect(result.code, result.stderr).toBe(0);
    expect(seen.length).toBe(3);
    expect(seen.every((call) => call.url.startsWith("https://api.lemonsqueezy.com/v1/") && call.redirect === "error")).toBe(true);
  });
});

describe("an answer that is not what Lemon Squeezy documents", () => {
  type Body = Record<string, any>;
  const cases: [name: string, path: string, change: (body: Body) => unknown, says: string][] = [
    ["a field is missing", "/v1/license-keys", (body) => (delete body.data[1].attributes.activation_limit, body), "data[1].attributes.activation_limit should be a whole number, and is missing"],
    ["a number arrives as text", "/v1/license-keys", (body) => ((body.data[0].attributes.store_id = "1001"), body), "data[0].attributes.store_id should be a whole number, and is text"],
    ["a null where none is documented", "/v1/license-keys", (body) => ((body.data[2].attributes.user_email = null), body), "data[2].attributes.user_email should be text, and is null"],
    ["a status that is not one of the four", "/v1/license-keys", (body) => ((body.data[0].attributes.status = "paused"), body), 'data[0].attributes.status should be one of inactive, active, expired, disabled, and is "paused"'],
    ["a disabled flag that is neither", "/v1/license-keys", (body) => ((body.data[0].attributes.disabled = "no"), body), "data[0].attributes.disabled should be true, false, 1 or 0, and is text"],
    ["an expiry that is a number", "/v1/license-keys", (body) => ((body.data[0].attributes.expires_at = 1767225600), body), "data[0].attributes.expires_at should be text, and is a whole number"],
    ["another type of object", "/v1/license-keys", (body) => ((body.data[0].type = "licenses"), body), 'data[0].type should be "license-keys", and is "licenses"'],
    ["an id that is not a number", "/v1/license-keys", (body) => ((body.data[0].id = 7), body), "data[0].id should be a number written as text"],
    ["no attributes", "/v1/license-keys", (body) => (delete body.data[0].attributes, body), "data[0].attributes should be an object, and is missing"],
    ["data that is not a list", "/v1/license-keys", (body) => ((body.data = { 0: body.data[0] }), body), "data should be a list, and is an object"],
    ["no page counts", "/v1/license-keys", (body) => (delete body.meta, body), "meta.page should be an object, and is missing"],
    ["another page than the one asked for", "/v1/license-keys", (body) => ((body.meta.page.currentPage = 4), body), "meta.page.currentPage should be 1, the page that was asked for, and is 4"],
    ["a list instead of an object", "/v1/license-keys", (body) => body.data, "the answer should be a JSON object, and is a list"],
    ["an activation without its identifier", "/v1/license-key-instances", (body) => (delete body.data[0].attributes.identifier, body), "data[0].attributes.identifier should be text, and is missing"],
    ["an activation whose key id is text", "/v1/license-key-instances", (body) => ((body.data[0].attributes.license_key_id = "2"), body), "data[0].attributes.license_key_id should be a whole number, and is text"],
    ["an order item without a variant", "/v1/order-items", (body) => ((body.data[0].attributes.variant_id = null), body), "data[0].attributes.variant_id should be a whole number, and is null"]
  ];

  it.each(cases)("%s: the run stops, names the field, and nothing is written", async (_name, path, change, says) => {
    lemon.store = madeStore(5, () => 2);
    lemon.tamper = (asked, _page, body) => (asked === path ? change(body as Body) : body);
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(`Lemon Squeezy's answer to GET ${path} (page 1) is not what its documentation describes`);
    expect(result.stderr).toContain(says);
    expect(result.stderr).toContain("nothing was written");
    // Not even the check was sent: AuthForge saw no file at all.
    expect(importCalls()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);
  });

  it("on a later page stops the run as well, and does not show the customer's data", async () => {
    lemon.store = madeStore(30, () => 0);
    lemon.maxPageSize = 10;
    lemon.tamper = (asked, page, body) => {
      if (asked === "/v1/license-keys" && page === 3) {
        (body as Body).data[4].attributes.key = 12345;
      }
      return body;
    };
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("GET /v1/license-keys (page 3)");
    expect(result.stderr).toContain("data[4].attributes.key should be text, and is a whole number");
    expect(result.stderr).not.toContain("12345");
    expect(result.stderr).not.toContain("customer");
    expect(importCalls()).toHaveLength(0);
  });

  it("is not a property the documentation does not list: those are passed over", async () => {
    lemon.store = madeStore(3, () => 1);
    lemon.tamper = (_asked, _page, body) => {
      for (const item of (body as Body).data) {
        item.attributes.something_new = { added: "later" };
      }
      return { ...(body as Body), something_new: true };
    };
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(0);
    expect(box.server.licenses.size).toBe(3);
  });

  it("is not JSON at all", async () => {
    lemon.store = madeStore(3);
    const html: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.startsWith("https://api.lemonsqueezy.com/") ? new Response("<html>maintenance</html>", { status: 200 }) : fetch(input, init);
    };
    const result = await run(["--yes"], { fetch: html });
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("the answer should be a JSON object, and is not JSON");
    expect(importCalls()).toHaveLength(0);
  });
});

describe("counts that do not agree", () => {
  it("a list that changed while it was read is shown, and --yes does not confirm it", async () => {
    lemon.store = madeStore(25, () => 0);
    lemon.maxPageSize = 10;
    // A key is deleted after the first page was served. The pages then hold 24 keys and the last page
    // reports 24, and still one key was never served: it slipped from the second page onto the first.
    lemon.beforePage = (path, page) => {
      if (path === "/v1/license-keys" && page === 2) {
        lemon.store.license_keys.splice(0, 1);
      }
    };
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toContain("Check before you import");
    expect(result.stdout).toContain("Lemon Squeezy reported 24 license keys (25 when the reading began) and its pages held 24.");
    expect(result.stdout).toContain("a license key may be missing");
    expect(result.stderr).toContain("--yes does not confirm this import");
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);
  });

  it("a key whose activation count is not the number listed is shown; a person can still confirm", async () => {
    lemon.store = madeStore(4, (n) => (n === 2 ? 2 : 0));
    (lemon.store.license_keys[1] as LemonResource).attributes.instances_count = 3;
    const refused = await run(["--yes"]);
    expect(refused.code, refused.stderr).toBe(1);
    expect(refused.stdout).toContain("1 key has another number of activations listed than Lemon Squeezy counts for it (3 counted on the keys, 2 listed)");
    expect(refused.stdout).toMatch(/Activations\s+3\s+2/);
    expect(box.server.licenses.size).toBe(0);

    const confirmed = await run([], { tty: true, stdin: "y\n" });
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(box.server.licenses.size).toBe(4);
  });

  it("an object that comes twice is kept once and counted", async () => {
    lemon.store = madeStore(3);
    lemon.store.license_keys.push(lemon.store.license_keys[0] as LemonResource);
    const result = await run(["--dry-run", "--out", join(box.dir, "p.json"), "--json"]);
    expect(result.json().lemonSqueezy.listed.keys).toEqual({ reported: 4, reportedAtStart: 4, read: 3, repeated: 1 });
    expect(result.json().countsDiffer).toBe(true);
  });
});

describe("a store larger than one import", () => {
  it("of more than 5,000 keys goes in as several imports, and says so", async () => {
    lemon.store = madeStore(5_050, (n) => (n === 5_050 ? 1 : 0));
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("it goes in as 2 imports");
    expect(result.stdout).toMatch(/License keys\s+5,050\s+5,050/);
    const calls = importCalls();
    expect(calls.map((call) => call.dryRun)).toEqual([true, true, false, false]);
    expect(calls.map((call) => parseCsv(call.csv).length - 1)).toEqual([5_000, 50, 5_000, 50]);
    expect(calls[2]?.csv).toBe(calls[0]?.csv);
    expect(calls[3]?.csv).toBe(calls[1]?.csv);
    expect(box.server.licenses.size).toBe(5_050);
    expect(stored("AFTEST-STANDIN-005050").origin.instances).toHaveLength(1);
    // One import ID for each, to undo with.
    expect(result.stderr.match(/authforge licenses import-undo /g)).toHaveLength(2);
  }, 60_000);

  it("a file whose preview AuthForge finds too large is halved until it fits", async () => {
    lemon.store = madeStore(40, () => 3);
    box.server.importPreviewMaxBytes = 12_000;
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(0);
    const refused = box.server.calls("POST", "/v1/licenses/import").filter((call) => call.status === 400);
    expect(refused.length).toBeGreaterThan(0);
    expect(writes().length).toBeGreaterThan(1);
    expect(result.stdout).toMatch(/it goes in as \d+ imports/);
    expect(writes().reduce((sum, call) => sum + parseCsv(call.csv).length - 1, 0)).toBe(40);
    expect(box.server.licenses.size).toBe(40);
  });

  it("stopped half-way, says what was imported, and a second run finishes without touching those keys", async () => {
    lemon.store = madeStore(12);
    box.server.importPreviewMaxBytes = 6_000;
    // The second import request that writes is answered with an error, as a server that fails mid-way would.
    let writesSeen = 0;
    const failing: typeof fetch = async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (String(input).endsWith("/v1/licenses/import") && body.includes('"dryRun":false') && ++writesSeen === 2) {
        return new Response(JSON.stringify({ error: "internal_error", message: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return lemon.fetch(input, init);
    };
    const first = await run(["--yes"], { fetch: failing });
    expect(first.code, first.stderr).toBe(7);
    expect(first.stderr).toMatch(/Stopped after 1 of \d+ imports: \d+ licenses imported \(import ID [0-9a-f-]{36}\)/);
    expect(first.stderr).toContain("Run the command again to go on");
    const afterFirst = box.server.licenses.size;
    expect(afterFirst).toBeGreaterThan(0);
    expect(afterFirst).toBeLessThan(12);
    const kept = new Map([...box.server.licenses].map(([licenseKey, license]) => [licenseKey, license.importId]));

    const second = await run(["--yes"]);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toContain(`${afterFirst} already here`);
    expect(box.server.licenses.size).toBe(12);
    for (const [licenseKey, importId] of kept) {
      expect(box.server.licenses.get(licenseKey)?.importId).toBe(importId);
    }
  });

  it("splits by bytes as well as by lines, in order, and never makes a file over either limit", () => {
    const rows = Array.from({ length: 10 }, (_, n) => ({ cells: [`KEY-${n}`, "é".repeat(50), ...Array.from({ length: 15 }, () => "")] }) as ExportRow);
    const header = Buffer.byteLength(LEMON_IMPORT_COLUMNS.join(",")) + 1;
    const rowBytes = 5 + 1 + 100 + 15 + 1;
    const files = splitRows(rows, { maxRows: 100, maxBytes: header + rowBytes * 3 });
    expect(files.map((file) => file.length)).toEqual([3, 3, 3, 1]);
    expect(files.flat().map((row) => row.cells[0])).toEqual(rows.map((row) => row.cells[0]));
    expect(splitRows(rows, { maxRows: 4, maxBytes: 1_000_000 }).map((file) => file.length)).toEqual([4, 4, 2]);
    // One byte less, and the third row no longer fits.
    expect(splitRows(rows, { maxRows: 100, maxBytes: header + rowBytes * 3 - 1 })[0]).toHaveLength(2);
  });
});

describe("limits of the two APIs", () => {
  it("waits when AuthForge's limit of import requests a minute is reached, and goes on", async () => {
    lemon.store = madeStore(4);
    box.server.fail({
      method: "POST",
      path: "/v1/licenses/import",
      status: 429,
      body: { error: "rate_limited", message: "Too many requests" },
      headers: { "retry-after": "60" }
    });
    const slept: number[] = [];
    const result = await run(["--yes"], { sleep: async (ms) => void slept.push(ms) });
    expect(result.code, result.stderr).toBe(0);
    expect(slept).toContain(60_000);
    expect(result.stderr).toContain("waiting 60 s");
    expect(box.server.licenses.size).toBe(4);
  });

  it("waits when Lemon Squeezy answers 429, and goes on", async () => {
    lemon.store = madeStore(4);
    lemon.failing = { status: 429, times: 2 };
    const slept: number[] = [];
    const result = await run(["--yes"], { sleep: async (ms) => void slept.push(ms) });
    expect(result.code, result.stderr).toBe(0);
    expect(slept).toEqual([60_000, 60_000]);
    expect(result.stderr).toContain("Lemon Squeezy allows 300 requests a minute");
    expect(box.server.licenses.size).toBe(4);
  });

  it("stops before writing when Lemon Squeezy keeps failing", async () => {
    lemon.store = madeStore(4);
    lemon.failing = { status: 500, times: 50 };
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("HTTP 500");
    expect(importCalls()).toHaveLength(0);
  });

  it("stops before writing when the store is more than the account can import today", async () => {
    lemon.store = madeStore(10);
    box.server.importAllowance = 3;
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).not.toBe(0);
    expect(result.stdout).toContain("the account can import 3 more today");
    expect(result.stderr).toContain("Nothing was written");
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);
  });

  it("stops when the AuthForge API does not read the Lemon Squeezy columns", async () => {
    lemon.store = madeStore(3, () => 1);
    box.server.importWithoutLemonColumns = true;
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("did not read these columns: lemon_license_key_id");
    expect(result.stderr).toContain("Nothing was written");
    expect(writes()).toHaveLength(0);
    expect(box.server.licenses.size).toBe(0);
  });

  it("run a second time, leaves the keys that are imported as they are", async () => {
    lemon.store = madeStore(5);
    await run(["--yes"]);
    lemon.store.license_keys.push(lemonKey(6));
    const result = await run(["--yes"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/License keys\s+6\s+1\s+5 already here/);
    expect(result.stdout).toContain("Imported 1 license from Lemon Squeezy");
    expect(box.server.licenses.size).toBe(6);
  });
});

describe("what the exporter decides", () => {
  const instance = (n: number, createdAt: string): LemonInstance => ({ id: n, licenseKeyId: 1, identifier: `id-${n}`, name: `m${n}`, createdAt });

  it("no activation limit is written as unlimited, and a limit as the number it is", () => {
    expect(seatsCell(null)).toBe("unlimited");
    expect(seatsCell(0)).toBe("unlimited");
    expect(seatsCell(1)).toBe("1");
    expect(seatsCell(25)).toBe("25");
  });

  it("of more than 100 activations the 100 created last are kept, in the order listed", () => {
    const at = (minute: number): string =>
      `2025-01-01T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000000Z`;
    const ids = (list: LemonInstance[]): number[] => list.map((entry) => entry.id);
    // Listed newest first: the last three are the oldest.
    const newestFirst = Array.from({ length: 103 }, (_, n) => instance(n, at(102 - n)));
    expect(ids(instancesToWrite(newestFirst))).toEqual(ids(newestFirst.slice(0, 100)));
    // Listed oldest first: the first three are the oldest.
    const oldestFirst = [...newestFirst].reverse();
    expect(ids(instancesToWrite(oldestFirst))).toEqual(ids(oldestFirst.slice(3)));
    // Created at the same time: the one listed first is the one left out.
    const together = Array.from({ length: 101 }, (_, n) => instance(n, at(0)));
    expect(ids(instancesToWrite(together))).toEqual(ids(together.slice(1)));
    // A hundred or fewer are all kept.
    expect(instancesToWrite(newestFirst.slice(0, 100))).toHaveLength(100);
    expect(instancesToWrite([])).toEqual([]);
  });

  it("a cell is quoted only when it has to be", () => {
    expect(csvCell("plain text")).toBe("plain text");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
    expect(csvCell("")).toBe("");
  });

  it("the preview file's default name carries the time", () => {
    expect(defaultPreviewName(new Date("2026-12-12T15:30:07.000Z"))).toBe("lemon-squeezy-preview-20261212-153007.json");
  });
});

describe("help and the plain import", () => {
  it("the help and the command list say beta", async () => {
    const help = await box.cli(["licenses", "import-lemon", "--help"]);
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toContain("Beta: import a Lemon Squeezy store");
    expect(help.stdout).toContain("Beta. Reads your license keys");
    expect(help.stdout).toContain("LEMON_API_KEY");
    expect(help.stdout).toContain("--dry-run");
    const group = await box.cli(["licenses", "--help"]);
    // First, so that a narrow window does not cut it off.
    expect(group.stdout).toMatch(/import-lemon\s+Beta: /);
  });

  it("the output says beta", async () => {
    lemon.store = madeStore(2);
    const result = await run(["--yes"]);
    expect(result.stderr).toContain("Lemon Squeezy import (beta)");
    expect(result.stdout).toContain("(beta)");
  });

  it("`licenses import --dry-run` says what would be stored for a file with Lemon Squeezy columns", async () => {
    const file = join(box.dir, "exported.csv");
    await writeFile(file, sharedStoreImportFile());
    const dry = await box.withKey(key, ["licenses", "import", file, "--dry-run", "-a", app.appId], { tty: true });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("15 would be created");
    expect(dry.stdout).toMatch(/Would be stored\s+.*revoked.*with unlimited seats.*stored differently from the file/);
    expect(dry.stdout).toMatch(/From Lemon Squeezy\s+15 keys with \d+ activations: \d+ keep working, \d+ recorded without a seat/);
    expect(box.server.licenses.size).toBe(0);
    const json = (await box.withKey(key, ["licenses", "import", file, "--dry-run", "-a", app.appId, "--json"])).json();
    expect(json.totals.lemon.licenses).toBe(15);
    expect(json.rows.find((row: { key: string }) => row.key === "AFTEST-EXPORT-MANY").license.origin.instances).toHaveLength(100);
  });
});
