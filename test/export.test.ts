// `authforge export`, and the scope it needs: what the file holds, how it is
// written, what happens on a rate limit and on a cursor that does not end, and
// that nothing asks for `export:account` unless the user names it.

import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client.js";
import { Api } from "../src/api/endpoints.js";
import type { ExportCsvPage, ExportPage } from "../src/api/types.js";
import { CLI_SCOPES, DEFAULT_SCOPES, KNOWN_SCOPES, parseScopes, READ_ONLY_SCOPES } from "../src/auth/pairing.js";
import { csvWarningText, exportPages } from "../src/commands/export.js";
import { COMMANDS } from "../src/commands/index.js";
import { completionScript } from "../src/commands/misc.js";
import { missingScopes } from "../src/core/api-errors.js";
import { TOOLS } from "../src/mcp/tools.js";
import { EXPORT_CSV_COLUMNS, type FakeApp } from "./fake-server.js";
import { Sandbox, type CliRunOptions } from "./helpers.js";

/** What `authforge login` asks for when told nothing, as it did before the export scope existed. */
const DEFAULT = ["read:apps", "write:apps", "read:licenses", "write:licenses", "read:logs", "read:account"];
/** What `--scopes all` asks for, as it did before the export scope existed. */
const ALL = [
  "read:apps",
  "write:apps",
  "admin:apps",
  "read:licenses",
  "write:licenses",
  "read:logs",
  "read:account",
  "read:webhooks",
  "write:webhooks"
];
const READ = ["read:apps", "read:licenses", "read:logs", "read:account", "read:webhooks"];

const SECTIONS = [
  "account",
  "apps",
  "licenses",
  "offlineMachines",
  "webhooks",
  "portalPolicies",
  "commerceMappings",
  "commerceConnections",
  "apiKeys",
  "affiliate",
  "creditTransactions",
  "auditLog",
  "auditLogAboutAccount"
];

const NOW = new Date("2026-12-22T10:00:00.000Z");

let box: Sandbox;
let key: string;
let app: FakeApp;
/** An empty folder for the files a test writes. */
let dir: string;

beforeEach(async () => {
  box = await Sandbox.create();
  key = box.server.addKey({ scopes: [...ALL, "export:account"] });
  app = box.server.addApp("Launcher");
  dir = await mkdtemp(join(tmpdir(), "authforge-export-test-"));
});

afterEach(async () => {
  await box.dispose();
  await rm(dir, { recursive: true, force: true });
});

const cli = (args: string[], options: CliRunOptions = {}) => box.withKey(key, args, { now: () => NOW, ...options });

/** Requests to the export for one section (the index when `section` is undefined). */
function exportCalls(section?: string) {
  return box.server.calls("GET", "/v1/export").filter((call) => call.query.section === section);
}

function addLicenses(count: number, appId = app.appId): string[] {
  return Array.from({ length: count }, (_unused, index) => {
    const licenseKey = `KEY${String(index + 1).padStart(2, "0")}-AAAA-BBBB-CCCC`;
    box.server.addLicense(appId, { licenseKey, email: `buyer${index + 1}@example.com`, hwidList: [`hw-${index + 1}`] });
    return licenseKey;
  });
}

describe("export: the JSON file", () => {
  it("is the file the dashboard saves: the sections in the index's order, account and affiliate as objects, the rest as arrays", async () => {
    box.server.addLicense(app.appId, { licenseKey: "A3K9-BFWX-7NP2-QHDT", email: "sam@example.com", label: 'line one\nline "two" \u2713' });
    box.server.addWebhook(app.appId);
    box.server.exportRows.set("affiliate", [{ code: "FORGE", clicks: 12 }]);
    box.server.exportRows.set("auditLog", [{ action: "license.created" }, { action: "account.export" }]);
    // A section this CLI has never heard of, as an API newer than it would list.
    box.server.exportRows.set("futureThings", [{ id: 1 }, { id: 2 }]);

    const file = join(dir, "account.json");
    const result = await cli(["export", "--out", file]);
    expect(result.code).toBe(0);

    const text = await readFile(file, "utf8");
    const doc = JSON.parse(text);
    expect(Object.keys(doc)).toEqual(["format", "exportedAt", "notIncluded", ...SECTIONS, "futureThings"]);
    // Laid out as the dashboard lays it out: JSON.stringify(document, null, 2).
    expect(text).toBe(`${JSON.stringify(doc, null, 2)}\n`);

    expect(doc.format).toBe("authforge-account-export-v1");
    expect(doc.exportedAt).toBe(NOW.toISOString());
    expect(doc.notIncluded).toHaveLength(3);
    expect(doc.notIncluded[0]).toContain("Request logs");
    expect(doc.account).toEqual({ email: "dev@example.com", creditBalance: 12_400, autoRefillEnabled: false });
    expect(doc.affiliate).toEqual({ code: "FORGE", clicks: 12 });
    expect(doc.apps).toEqual([expect.objectContaining({ appId: app.appId, name: "Launcher" })]);
    expect(doc.licenses).toEqual([
      expect.objectContaining({ licenseKey: "A3K9-BFWX-7NP2-QHDT", email: "sam@example.com", label: 'line one\nline "two" \u2713' })
    ]);
    expect(doc.webhooks).toHaveLength(1);
    expect(doc.auditLog).toEqual([{ action: "license.created" }, { action: "account.export" }]);
    expect(doc.futureThings).toEqual([{ id: 1 }, { id: 2 }]);
    for (const name of ["offlineMachines", "portalPolicies", "commerceMappings", "commerceConnections", "creditTransactions", "auditLogAboutAccount"]) {
      expect(doc[name], name).toEqual([]);
    }
    // Nothing secret: the fake keeps a webhook secret and whole API keys, and neither is in the file.
    expect(text).not.toContain(key);
    expect(text).not.toContain(box.server.apps.get(app.appId)?.webhooks[0]?.secret as string);

    // The sections were taken from the index, each read once from its start.
    expect(exportCalls(undefined)).toHaveLength(1);
    expect(box.server.calls("GET", "/v1/export").slice(1).map((call) => call.query.section)).toEqual([...SECTIONS, "futureThings"]);
  });

  it("writes null for an account or an affiliate section without a row", async () => {
    box.server.exportRows.set("account", []);
    const file = join(dir, "account.json");
    expect((await cli(["export", "--out", file])).code).toBe(0);
    const doc = JSON.parse(await readFile(file, "utf8"));
    expect(doc.account).toBeNull();
    expect(doc.affiliate).toBeNull();
    expect(Object.keys(doc).slice(3)).toEqual(SECTIONS);
  });

  it("names the file by the UTC date, in the current folder", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    // Still the 22nd in New York, already the 23rd in UTC.
    const result = await cli(["export"], { now: () => new Date("2026-12-22T23:30:00-05:00") });
    expect(result.code).toBe(0);
    expect(await readdir(dir)).toEqual(["authforge-account-export-2026-12-23.json"]);
    expect(result.stdout).toContain(join(dir, "authforge-account-export-2026-12-23.json"));
  });

  it("reads a section page after page, through a page with no items and a cursor", async () => {
    const keys = addLicenses(5);
    box.server.exportPageSize = 2;
    box.server.exportEmptyFirstPage.add("licenses");
    box.server.exportEmptyFirstPage.add("apps");

    const file = join(dir, "account.json");
    const result = await cli(["export", "--out", file]);
    expect(result.code).toBe(0);
    const text = await readFile(file, "utf8");
    const doc = JSON.parse(text);
    expect(doc.licenses.map((license: { licenseKey: string }) => license.licenseKey)).toEqual(keys);
    expect(doc.apps).toHaveLength(1);
    expect(text).toBe(`${JSON.stringify(doc, null, 2)}\n`);

    // The empty page, then 2 + 2 + 1; every page after the first was asked for with the cursor before it.
    const pages = exportCalls("licenses");
    expect(pages).toHaveLength(4);
    expect(pages[0]?.query.cursor).toBeUndefined();
    expect(new Set(pages.slice(1).map((call) => call.query.cursor)).size).toBe(3);
  });

  it("stops with a clear error when the API answers with the cursor it was sent", async () => {
    box.server.exportEndless = { section: "webhooks", cursor: "same" };
    const file = join(dir, "account.json");
    const result = await cli(["export", "--out", file]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The export of webhooks did not end");
    expect(result.stderr).toContain("the cursor it was sent");
    expect(exportCalls("webhooks")).toHaveLength(2);
    // Four sections had been written by then: nothing is left of them.
    expect(await readdir(dir)).toEqual([]);
  });

  it("stops at the page cap when every cursor is new", async () => {
    box.server.exportEndless = { section: "licenses", cursor: "new" };
    const api = new Api(new ApiClient({ baseUrl: box.server.url, apiKey: key, userAgent: "t", sleep: async () => undefined }));
    const read = async (): Promise<number> => {
      let pages = 0;
      for await (const _page of exportPages<ExportPage>(
        "licenses",
        (cursor) => api.exportPage({ section: "licenses", ...(cursor ? { cursor } : {}) }),
        { sleep: async () => undefined, maxPages: 5 }
      )) {
        pages += 1;
      }
      return pages;
    };
    await expect(read()).rejects.toMatchObject({
      code: "export_endless",
      message: "The export of licenses did not end: there was still more after 5 pages."
    });
    expect(exportCalls("licenses")).toHaveLength(5);
  });

  it("exports only the sections named with --section, in the index's order", async () => {
    addLicenses(1);
    const file = join(dir, "some.json");
    const result = await cli(["export", "--section", "licenses,apps", "--section", "auditLog", "--out", file, "--json"]);
    expect(result.code).toBe(0);
    const doc = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(doc)).toEqual(["format", "exportedAt", "notIncluded", "apps", "licenses", "auditLog"]);
    expect(result.json().sections).toEqual({ apps: 1, licenses: 1, auditLog: 0 });
    expect(box.server.calls("GET", "/v1/export").slice(1).map((call) => call.query.section)).toEqual(["apps", "licenses", "auditLog"]);
  });

  it("refuses a section the export does not have, and --app without --csv", async () => {
    const unknown = await cli(["export", "--section", "passwords", "--out", join(dir, "x.json")]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('"passwords" is not a section of the export');
    expect(unknown.stderr).toContain("offlineMachines");

    const withApp = await cli(["export", "--app", "Launcher", "--out", join(dir, "x.json")]);
    expect(withApp.code).toBe(2);
    expect(withApp.stderr).toContain("--app goes with --csv");
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("export: what it prints", () => {
  it("--json prints one object: the file, the format, and the rows of each section", async () => {
    addLicenses(3);
    const file = join(dir, "account.json");
    const result = await cli(["export", "--out", file, "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.json()).toEqual({
      file,
      format: "authforge-account-export-v1",
      exportedAt: NOW.toISOString(),
      sections: {
        account: 1,
        apps: 1,
        licenses: 3,
        offlineMachines: 0,
        webhooks: 0,
        portalPolicies: 0,
        commerceMappings: 0,
        commerceConnections: 0,
        apiKeys: 1,
        affiliate: 0,
        creditTransactions: 0,
        auditLog: 0,
        auditLogAboutAccount: 0
      },
      rows: 6
    });
    expect(Object.keys(result.json().sections)).toEqual(SECTIONS);
  });

  it("on a terminal shows a line for each section with its rows, then where the file is", async () => {
    addLicenses(3);
    const file = join(dir, "account.json");
    const result = await cli(["export", "--out", file], { tty: true });
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/account\s+1 row\n/);
    expect(result.stderr).toMatch(/licenses\s+3 rows\n/);
    expect(result.stderr).toMatch(/auditLogAboutAccount\s+0 rows\n/);
    expect(result.stderr).toContain("buyers' emails and device IDs");
    expect(result.stdout).toContain(`Wrote ${file}`);
    expect(result.stdout).toContain("13 sections");
    expect(result.stdout).toContain("6 rows");
  });

  it("--out - puts the JSON on stdout and nothing else there", async () => {
    addLicenses(3);
    box.server.exportPageSize = 2;
    const result = await cli(["export", "--out", "-"]);
    expect(result.code).toBe(0);
    const doc = JSON.parse(result.stdout);
    expect(result.stdout).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(Object.keys(doc).slice(3)).toEqual(SECTIONS);
    expect(doc.licenses).toHaveLength(3);
    // What happened is on stderr.
    expect(result.stderr).toMatch(/licenses\s+3 rows/);
    expect(result.stderr).toContain("to stdout");

    // With --json too, stdout is the export itself and not a description of it.
    const asJson = await cli(["export", "--out", "-", "--json"]);
    expect(asJson.code).toBe(0);
    expect(JSON.parse(asJson.stdout).format).toBe("authforge-account-export-v1");
    expect(JSON.parse(asJson.stdout).licenses).toHaveLength(3);
  });

  it("--out - is refused when stdout is a terminal, before anything is read", async () => {
    // A device ID can hold escape sequences, and the export prints it as stored.
    const before = box.server.calls("GET", "/v1/export").length;
    for (const args of [["export", "--out", "-"], ["export", "--csv", "--app", "Launcher", "--out", "-"]]) {
      const result = await cli(args, { tty: true });
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("stdout is this terminal");
    }
    expect(box.server.calls("GET", "/v1/export")).toHaveLength(before);
  });

  it("--out - prints nothing on stdout when the export fails midway", async () => {
    box.server.exportEndless = { section: "webhooks", cursor: "same" };
    const result = await cli(["export", "--out", "-"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
  });

  it("the help names the scope, how to get it, and the audit log", async () => {
    const help = await box.cli(["export", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("export:account");
    expect(help.stdout).toContain("authforge login --scopes +export:account");
    expect(help.stdout).toContain("Each export is recorded in your account's audit log.");
    expect(help.stdout).toContain("--csv");
    expect(help.stdout).toContain("--force");
    expect((await box.cli(["--help"])).stdout).toMatch(/\n\s+export\s+Download everything/);
    expect(completionScript("bash")).toContain('"export") opts="--csv --app --section --out --force');
    expect(box.server.requests).toHaveLength(0);
  });
});

describe("export --csv", () => {
  /** The pages of the app's CSV as the API sends them, read without the CLI. */
  async function csvPages(appId: string): Promise<ExportCsvPage[]> {
    const api = new Api(new ApiClient({ baseUrl: box.server.url, apiKey: key, userAgent: "t", sleep: async () => undefined }));
    const pages: ExportCsvPage[] = [];
    let cursor: string | null = null;
    do {
      const page: ExportCsvPage = await api.exportLicensesCsv({ appId, ...(cursor ? { cursor } : {}) });
      pages.push(page);
      cursor = page.cursor;
    } while (cursor !== null);
    return pages;
  }

  it("writes the API's pages joined byte for byte, with the header once", async () => {
    addLicenses(4);
    box.server.addLicense(app.appId, { licenseKey: "FORM-ULAS-AREN-OTRU", label: "=SUM(A1)", email: 'quo"te@example.com' });
    const other = box.server.addApp("Editor");
    box.server.addLicense(other.appId, { licenseKey: "OTHR-APPS-LICE-NSE1" });
    box.server.exportPageSize = 2;
    box.server.exportEmptyFirstPage.add("licenses");

    const expected = await csvPages(app.appId);
    expect(expected).toHaveLength(4);
    const before = box.server.requests.length;

    const file = join(dir, "licenses.csv");
    const result = await cli(["export", "--csv", "--app", "Launcher", "--out", file]);
    expect(result.code).toBe(0);
    const text = await readFile(file, "utf8");
    expect(text).toBe(expected.map((page) => page.csv).join(""));

    const lines = text.split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines).toHaveLength(1 + 5 + 1);
    expect(lines[0]).toBe(EXPORT_CSV_COLUMNS.map((column) => `"${column}"`).join(","));
    expect(text.split('"License Key"')).toHaveLength(2);
    // Cells as the API wrote them: the tab in front of a formula, the doubled quote.
    expect(text).toContain('"\t=SUM(A1)"');
    expect(text).toContain('"quo""te@example.com"');
    expect(text).not.toContain("OTHR-APPS-LICE-NSE1");

    const asked = box.server.requests.slice(before).filter((call) => call.path === "/v1/export");
    expect(asked).toHaveLength(4);
    expect(asked.every((call) => call.query.section === "licenses" && call.query.format === "csv" && call.query.appId === app.appId)).toBe(true);
    expect(result.stdout).toContain(`Wrote ${file}`);
    expect(result.stdout).toContain("5 licenses");
    expect(result.stderr).not.toContain("!");
  });

  it("says in plain words what a line could not carry, and still exits 0", async () => {
    box.server.addLicense(app.appId, { licenseKey: "GOOD-KEYS-HAVE-DEVS", hwidList: ["a;b", " edge", "fine"], maxHwidSlots: 3 });
    box.server.addLicense(app.appId, { licenseKey: "ONE1-BAD1-DEV1-ID11", hwidList: ["x|y"] });
    box.server.addLicense(app.appId, { licenseKey: "short" });
    const file = join(dir, "licenses.csv");
    const result = await cli(["export", "--csv", "--app", app.appId, "--out", file]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      "2 device IDs of license GOOD-KEYS-HAVE-DEVS could not be written: they contain ; or | or a space at an edge"
    );
    expect(result.stderr).toContain(
      "1 device ID of license ONE1-BAD1-DEV1-ID11 could not be written: it contains ; or | or a space at an edge"
    );
    expect(result.stderr).toContain(
      "License short would be refused by an import: its key is not 8 to 64 letters, digits, dots, dashes or underscores"
    );
    expect(await readFile(file, "utf8")).toContain('"fine"');
  });

  it("lists at most ten warnings and counts the rest", async () => {
    for (let index = 0; index < 13; index++) {
      box.server.addLicense(app.appId, { licenseKey: `bad${index}` });
    }
    const result = await cli(["export", "--csv", "--app", app.appId, "--out", join(dir, "licenses.csv")]);
    expect(result.code).toBe(0);
    expect(result.stderr.match(/would be refused by an import/g)).toHaveLength(10);
    expect(result.stderr).toContain("and 3 more. --json lists every one.");
  });

  it("puts a warning code it does not know into words too", () => {
    expect(csvWarningText({ licenseKey: "A3K9", code: "something_new", count: 3 })).toBe("License A3K9: something_new (3)");
    expect(csvWarningText({ licenseKey: "A3K9", code: "status_not_carried", count: 1 })).toContain("written as revoked");
    expect(csvWarningText({ licenseKey: "A3K9", code: "expiry_not_carried", count: 1 })).toContain("never expires");
  });

  it("--json prints the file, the app, the rows and every warning", async () => {
    addLicenses(2);
    for (let index = 0; index < 12; index++) {
      box.server.addLicense(app.appId, { licenseKey: `bad${index}` });
    }
    const file = join(dir, "licenses.csv");
    const result = await cli(["export", "--csv", "--app", "Launcher", "--out", file, "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const out = result.json();
    expect(out).toMatchObject({ file, format: "csv", appId: app.appId, rows: 14, columns: EXPORT_CSV_COLUMNS });
    expect(out.warnings).toHaveLength(12);
    expect(out.warnings[0]).toEqual({ licenseKey: "bad0", code: "key_not_importable", count: 1 });
  });

  it("--out - puts the CSV on stdout and nothing else there", async () => {
    addLicenses(3);
    box.server.addLicense(app.appId, { licenseKey: "short" });
    box.server.exportPageSize = 2;
    const expected = (await csvPages(app.appId)).map((page) => page.csv).join("");
    const result = await cli(["export", "--csv", "--app", "Launcher", "--out", "-", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(expected);
    expect(result.stderr).toContain("License short would be refused by an import");
  });

  it("names the file by the app's ID and the UTC date", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    addLicenses(1);
    const result = await cli(["export", "--csv", "--app", "laun"]);
    expect(result.code).toBe(0);
    expect(await readdir(dir)).toEqual([`authforge-licenses-${app.appId}-2026-12-22.csv`]);
  });

  it("takes the default app, and without any app says that a CSV is of one app", async () => {
    box.server.addApp("Editor");
    addLicenses(2);
    const none = await cli(["export", "--csv", "--out", join(dir, "licenses.csv")]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("Which app? An import is into one app, so a CSV is of one app.");
    expect(none.stderr).toContain("Pass --app <id or name>");
    expect(none.stderr).toContain("Editor");
    expect(box.server.calls("GET", "/v1/export")).toHaveLength(0);
    expect(await readdir(dir)).toEqual([]);

    const fromEnv = await cli(["export", "--csv", "--out", join(dir, "licenses.csv")], { env: { AUTHFORGE_APP: "Launcher" } });
    expect(fromEnv.code).toBe(0);
    expect(fromEnv.stdout).toContain("2 licenses");
  });

  it("a key that can only export takes the app by ID, and is told so when given a name", async () => {
    addLicenses(2);
    const exportOnly = box.server.addKey({ scopes: ["export:account"] });
    const byId = await box.withKey(exportOnly, ["export", "--csv", "--app", app.appId, "--out", join(dir, "licenses.csv")]);
    expect(byId.code).toBe(0);
    expect(box.server.calls("GET", "/v1/apps")).toHaveLength(0);

    const byName = await box.withKey(exportOnly, ["export", "--csv", "--app", "Launcher", "--out", join(dir, "other.csv")]);
    expect(byName.code).toBe(2);
    expect(byName.stderr).toContain('"Launcher" is not an app ID.');
    expect(byName.stderr).toContain("it lacks read:apps");
    expect(byName.stderr).not.toContain("Export all account data");
  });

  it("says that an app ID is not the account's", async () => {
    const result = await cli(["export", "--csv", "--app", "7c1d0a52-3b9e-4f60-9a1c-2d5e8f7a6b40", "--out", join(dir, "licenses.csv")]);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("No app of this account has the ID 7c1d0a52-3b9e-4f60-9a1c-2d5e8f7a6b40.");
    expect(await readdir(dir)).toEqual([]);
  });

  it("refuses --section with --csv", async () => {
    const result = await cli(["export", "--csv", "--app", "Launcher", "--section", "licenses"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--section goes with the JSON export");
  });
});

describe("export: the scope", () => {
  const BOTH_WAYS = [
    "This key lacks the export:account scope.",
    "authforge login --scopes +export:account",
    'tick "Export all account data" on the pairing page, where it is shown unticked',
    'a key with "Export all account data" ticked on the API Keys page (https://app.authforge.cc/api-keys)'
  ];

  it("a key with the wildcard is refused, and the hint says both ways to get the scope", async () => {
    const wildcard = box.server.addKey({ scopes: ["*"] });
    const file = join(dir, "account.json");
    const result = await box.withKey(wildcard, ["export", "--out", file]);
    expect(result.code).toBe(3);
    for (const text of BOTH_WAYS) {
      expect(result.stderr).toContain(text);
    }
    // The key came from the environment, so the dashboard's way is first.
    expect(result.stderr.indexOf("API Keys page")).toBeLessThan(result.stderr.indexOf("authforge login --scopes"));
    expect(box.server.calls("GET", "/v1/export").map((call) => call.status)).toEqual([403]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("a key with every other scope is refused the same way, for the CSV too", async () => {
    const everythingElse = box.server.addKey({ scopes: ALL });
    const result = await box.withKey(everythingElse, ["export", "--csv", "--app", app.appId, "--out", join(dir, "licenses.csv"), "--json"]);
    expect(result.code).toBe(3);
    const { error } = JSON.parse(result.stderr);
    expect(error).toMatchObject({ code: "insufficient_scope", message: "This key lacks the export:account scope.", status: 403 });
    for (const text of BOTH_WAYS.slice(1)) {
      expect(error.hint).toContain(text);
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("a paired key without the scope is told so before any request, the sign-in first", async () => {
    await box.cli(["login", "--scopes", "all"]);
    const before = box.server.requests.length;
    const result = await box.cli(["export", "--out", join(dir, "account.json")]);
    expect(result.code).toBe(3);
    for (const text of BOTH_WAYS) {
      expect(result.stderr).toContain(text);
    }
    expect(result.stderr).toContain("`--scopes all` does not include it");
    expect(result.stderr.indexOf("authforge login --scopes")).toBeLessThan(result.stderr.indexOf("API Keys page"));
    expect(box.server.requests).toHaveLength(before);
  });

  it("`authforge api GET /v1/export` names the scope as well", async () => {
    const everythingElse = box.server.addKey({ scopes: ALL });
    const result = await box.withKey(everythingElse, ["api", "GET", "/v1/export"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("This key lacks the export:account scope.");
  });

  it("the wildcard covers every scope but this one", () => {
    expect(missingScopes(["read:apps", "write:webhooks"], ["*"])).toEqual([]);
    expect(missingScopes(["read:apps", "export:account"], ["*"])).toEqual(["export:account"]);
    expect(missingScopes(["export:account"], ["*", "export:account"])).toEqual([]);
    expect(missingScopes(["export:account"], null)).toEqual([]);
  });

  it("is the only command that needs the scope, and no MCP tool has it", () => {
    const needing = COMMANDS.filter((command) => (command.scopes ?? []).includes("export:account")).map((command) => command.path.join(" "));
    expect(needing).toEqual(["export"]);
    expect(TOOLS.filter((tool) => tool.scopes.includes("export:account") || /export/i.test(tool.name))).toEqual([]);
  });
});

describe("export: the rate limit", () => {
  it("waits out a 429 and goes on to the end", async () => {
    addLicenses(5);
    box.server.exportPageSize = 2;
    // The index and three sections' pages are answered, then two refusals in a row.
    box.server.rateLimitExport(2, 4);
    const slept: number[] = [];
    const file = join(dir, "account.json");
    const result = await cli(["export", "--out", file], { sleep: async (ms) => void slept.push(ms) });
    expect(result.code).toBe(0);
    expect(slept).toEqual([60_000, 60_000]);
    expect(result.stderr.match(/Rate limited; waiting 60 s, then the export goes on\./g)).toHaveLength(2);
    expect(box.server.calls("GET", "/v1/export").filter((call) => call.status === 429)).toHaveLength(2);

    const doc = JSON.parse(await readFile(file, "utf8"));
    expect(doc.licenses).toHaveLength(5);
    expect(Object.keys(doc).slice(3)).toEqual(SECTIONS);
  });

  it("waits on a CSV page too", async () => {
    addLicenses(3);
    box.server.exportPageSize = 2;
    box.server.rateLimitExport(1, 1);
    const slept: number[] = [];
    const file = join(dir, "licenses.csv");
    const result = await cli(["export", "--csv", "--app", app.appId, "--out", file], { sleep: async (ms) => void slept.push(ms) });
    expect(result.code).toBe(0);
    expect(slept).toEqual([60_000]);
    expect((await readFile(file, "utf8")).split("\n")).toHaveLength(1 + 3 + 1);
  });

  it("gives up when one request is refused over and over, and leaves no file", async () => {
    box.server.rateLimitExport(100, 2);
    const slept: number[] = [];
    const result = await cli(["export", "--out", join(dir, "account.json")], { sleep: async (ms) => void slept.push(ms) });
    expect(result.code).toBe(5);
    expect(slept).toHaveLength(10);
    expect(result.stderr).toContain("Export rate limit exceeded");
    expect(await readdir(dir)).toEqual([]);
  });

  it("stops waiting when interrupted", async () => {
    box.server.rateLimitExport(100, 2);
    const controller = new AbortController();
    const result = await cli(["export", "--out", join(dir, "account.json")], {
      signal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort(Object.assign(new Error("Interrupted"), { name: "AbortError" }));
        signal?.throwIfAborted();
      }
    });
    expect(result.code).toBe(130);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("export: the file", () => {
  it("is readable by the user alone", async () => {
    const file = join(dir, "account.json");
    expect((await cli(["export", "--out", file])).code).toBe(0);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    const csv = join(dir, "licenses.csv");
    expect((await cli(["export", "--csv", "--app", app.appId, "--out", csv])).code).toBe(0);
    if (process.platform !== "win32") {
      expect((await stat(csv)).mode & 0o777).toBe(0o600);
    }
    expect((await readdir(dir)).sort()).toEqual(["account.json", "licenses.csv"]);
  });

  it("does not replace an existing file, and asks nothing of the API first", async () => {
    const file = join(dir, "account.json");
    await writeFile(file, "mine");
    const result = await cli(["export", "--out", file]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${file} already exists.`);
    expect(result.stderr).toContain("--force");
    expect(await readFile(file, "utf8")).toBe("mine");
    expect(box.server.requests).toHaveLength(0);
    expect(await readdir(dir)).toEqual(["account.json"]);

    const asJson = await cli(["export", "--csv", "--app", app.appId, "--out", file, "--json"]);
    expect(JSON.parse(asJson.stderr).error.code).toBe("file_exists");
    expect(await readFile(file, "utf8")).toBe("mine");
  });

  it("replaces it with --force, and with --yes as `licenses offline mint` does", async () => {
    const file = join(dir, "account.json");
    for (const flag of ["--force", "--yes"]) {
      await writeFile(file, "mine");
      const result = await cli(["export", "--out", file, flag]);
      expect(result.code, flag).toBe(0);
      expect(JSON.parse(await readFile(file, "utf8")).format, flag).toBe("authforge-account-export-v1");
      if (process.platform !== "win32") {
        expect((await stat(file)).mode & 0o777).toBe(0o600);
      }
    }
    expect(await readdir(dir)).toEqual(["account.json"]);
  });

  it("does not replace a file that appeared under the name while the export ran", async () => {
    const file = join(dir, "account.json");
    const release = box.server.hold("GET", "/v1/export");
    const running = cli(["export", "--out", file]);
    // The command has looked for the file and is waiting for the API's first answer.
    await vi.waitFor(() => expect(box.server.requests.length).toBeGreaterThan(0));
    await writeFile(file, "someone else's");
    release();
    const result = await running;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(await readFile(file, "utf8")).toBe("someone else's");
    expect(await readdir(dir)).toEqual(["account.json"]);
  });

  it("leaves no file under the name, and no temporary one, when the export fails midway", async () => {
    addLicenses(5);
    box.server.exportPageSize = 2;
    const file = join(dir, "account.json");
    // The licenses' second page is refused for good: three sections and a page are written by then.
    let pages = 0;
    const result = await cli(["export", "--out", file], {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/export" && url.searchParams.get("section") === "licenses" && ++pages > 1) {
          return new Response(JSON.stringify({ error: "internal_error", message: "boom" }), { status: 500 });
        }
        return fetch(input, init);
      }
    });
    expect(result.code).toBe(7);
    expect(await readdir(dir)).toEqual([]);

    const csv = join(dir, "licenses.csv");
    pages = 0;
    const second = await cli(["export", "--csv", "--app", app.appId, "--out", csv], {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/export" && ++pages > 1) {
          return new Response(JSON.stringify({ error: "internal_error", message: "boom" }), { status: 500 });
        }
        return fetch(input, init);
      }
    });
    expect(second.code).toBe(7);
    expect(await readdir(dir)).toEqual([]);
  });

  it("explains a folder given as --out, and a folder that does not exist", async () => {
    const folder = await cli(["export", "--out", dir]);
    expect(folder.code).toBe(2);
    expect(folder.stderr).toContain("is a folder");

    const missing = await cli(["export", "--out", join(dir, "nowhere", "account.json")]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("does not exist");
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("the export scope at sign-in", () => {
  const asked = (): string[][] =>
    box.server.calls("POST", "/device/pairing").map((call) => (call.body as { scopes: string[] }).scopes);

  it("login, --scopes all and --scopes read ask for exactly what they asked for before", async () => {
    await box.cli(["login"]);
    await box.cli(["logout"]);
    await box.cli(["login", "--scopes", "all"]);
    await box.cli(["login", "--scopes", "read"]);
    await box.cli(["login", "--scopes", "default"]);
    expect(asked()).toEqual([
      ["read:apps", "write:apps", "read:licenses", "write:licenses", "read:logs", "read:account"],
      [
        "read:apps",
        "write:apps",
        "admin:apps",
        "read:licenses",
        "write:licenses",
        "read:logs",
        "read:account",
        "read:webhooks",
        "write:webhooks"
      ],
      ["read:apps", "read:licenses", "read:logs", "read:account", "read:webhooks"],
      ["read:apps", "write:apps", "read:licenses", "write:licenses", "read:logs", "read:account"]
    ]);
    expect(asked().flat()).not.toContain("export:account");
  });

  it("the lists the words stand for do not hold the scope", () => {
    expect([...DEFAULT_SCOPES]).toEqual(DEFAULT);
    expect([...CLI_SCOPES]).toEqual(ALL);
    expect([...READ_ONLY_SCOPES]).toEqual(READ);
    expect([...KNOWN_SCOPES]).toEqual([...ALL, "export:account"]);
  });

  it("asks for it only when it is named: +export:account, or in a list", async () => {
    await box.cli(["login", "--scopes", "+export:account"]);
    await box.cli(["logout"]);
    await box.cli(["login", "--scopes", "all,export:account"]);
    await box.cli(["logout"]);
    await box.cli(["login", "--scopes", "export:account"]);
    await box.cli(["logout"]);
    await box.cli(["login", "--scopes", "read:licenses,export:account"]);
    expect(asked()).toEqual([[...DEFAULT, "export:account"], [...ALL, "export:account"], ["export:account"], ["read:licenses", "export:account"]]);
  });

  it("parseScopes: the words never include it, a name does, and a held one is not carried over", () => {
    expect(parseScopes("all")).toEqual({ scopes: ALL });
    expect(parseScopes("read")).toEqual({ scopes: READ });
    expect(parseScopes("default")).toEqual({ scopes: DEFAULT });
    expect(parseScopes("all default read")).toEqual({ scopes: ALL });
    expect(parseScopes("+export:account")).toEqual({ scopes: [...DEFAULT, "export:account"] });
    expect(parseScopes("all,export:account")).toEqual({ scopes: [...ALL, "export:account"] });
    expect(parseScopes("export:account")).toEqual({ scopes: ["export:account"] });
    expect(parseScopes("export:account, read:apps")).toEqual({ scopes: ["read:apps", "export:account"] });
    expect(parseScopes("all,+export:account")).toMatchObject({ error: expect.stringContaining("not both") });
    // Held now, but not named this time.
    expect(parseScopes("+admin:apps", ["read:apps", "export:account"])).toEqual({ scopes: ["read:apps", "admin:apps"] });
    expect(parseScopes("-read:apps", ["read:apps", "export:account"])).toMatchObject({ error: "That leaves no scope at all." });
    expect(parseScopes("+export:account,-export:account", ["read:apps"])).toEqual({ scopes: ["read:apps"] });
    expect(parseScopes("export:everything")).toMatchObject({ error: expect.stringContaining("export:account") });
  });

  it("a key that has the scope does not pass it on to the next sign-in", async () => {
    box.server.pairing.tickOptIn = true;
    await box.cli(["login", "--scopes", "+export:account"]);
    expect((await box.cli(["whoami", "--json"])).json().key.scopes).toEqual([...DEFAULT, "export:account"]);
    const plain = await box.cli(["login"]);
    expect(plain.stderr).toContain("The key before this one had export:account; this one does not");
    const again = await box.cli(["login", "--scopes", "+export:account"]);
    expect(again.stderr).not.toContain("The key before this one");
    await box.cli(["login", "--scopes", "+admin:apps"]);
    expect(asked().slice(1)).toEqual([DEFAULT, [...DEFAULT, "export:account"], ["read:apps", "write:apps", "admin:apps", "read:licenses", "write:licenses", "read:logs", "read:account"]]);
  });

  it("says in one line that the scope was left unticked on the pairing page", async () => {
    // The pair page shows it unticked, and here nobody ticks it.
    const result = await box.cli(["login", "--scopes", "+export:account"]);
    expect(result.code).toBe(0);
    // Before the wait: what to do on the page.
    expect(result.stderr).toContain('To grant export:account, tick "Export all account data" there: the page shows it unticked.');
    const lines = result.stderr.split("\n").filter((line) => line.includes("not granted"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('export:account was not granted: "Export all account data" was not ticked on the pairing page');
    expect(result.stderr).not.toContain("Not granted (unticked on the pairing page)");
    expect(result.stdout).toMatch(/Scopes\s+read:apps, write:apps, read:licenses, write:licenses, read:logs, read:account\n/);

    const asJson = await box.cli(["login", "--scopes", "+export:account", "--json"]);
    expect(asJson.json().notGranted).toEqual(["export:account"]);
    expect(asJson.json().scopes).toEqual(DEFAULT);
  });

  it("with the scope ticked, says nothing more, and the export then works with the stored key", async () => {
    box.server.pairing.tickOptIn = true;
    const result = await box.cli(["login", "--scopes", "+export:account"]);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("not granted");
    expect(result.stdout).toContain("read:account, export:account");
    expect((await box.cli(["whoami"])).stdout).toContain("read:account, export:account");

    const file = join(dir, "account.json");
    const exported = await box.cli(["export", "--out", file]);
    expect(exported.code).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8")).apps).toHaveLength(1);
  });

  it("names the other scopes that were left unticked as before, and the export scope apart", async () => {
    box.server.pairing.grant = ["read:apps"];
    const result = await box.cli(["login", "--scopes", "read:apps,read:logs,export:account"]);
    expect(result.stderr).toContain("Not granted (unticked on the pairing page): read:logs\n");
    expect(result.stderr).toContain("export:account was not granted");
  });

  it("says that an API from before the export does not offer the scope", async () => {
    box.server.exportKnown = false;
    const result = await box.cli(["login", "--scopes", "+export:account"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("This AuthForge API does not offer the export scope (export:account) yet.");
    expect(result.stderr).toContain("leave export:account out of --scopes");
    expect(box.server.calls("POST", "/device/pairing/poll")).toHaveLength(0);
    expect((await box.cli(["whoami"])).code).toBe(3);

    // Without the scope, the same API pairs as it always did.
    const plain = await box.cli(["login", "--scopes", "all"]);
    expect(plain.code).toBe(0);
    expect(plain.stderr).not.toContain("export:account");
  });

  it("says that an API from before the export does not have it", async () => {
    box.server.exportKnown = false;
    for (const args of [["export"], ["export", "--csv", "--app", app.appId]]) {
      const result = await cli([...args, "--out", join(dir, "out")]);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr).toContain("This AuthForge API does not have the account export yet.");
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects a scope that does not exist, and lists the export scope among those that do", async () => {
    const result = await box.cli(["login", "--scopes", "export:everything"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('"export:everything" is not a scope');
    expect(result.stderr).toContain("write:webhooks, export:account.");
    expect(box.server.requests).toHaveLength(0);
  });
});
