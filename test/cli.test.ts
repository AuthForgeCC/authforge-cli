// Parsing, help, and how output adapts to where it goes.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS, GROUPS, registry } from "../src/commands/index.js";
import { KNOWN_SCOPES } from "../src/auth/pairing.js";
import { renderTable, renderTsv, type Column } from "../src/core/output.js";
import { createStyle, detectColorLevel, detectUnicode, sanitize, sanitizeInline } from "../src/core/style.js";
import { formatClock, formatLocalDateTime, parseDuration, parseSince, relativeTime } from "../src/core/time.js";
import { truncate, truncateMiddle, width, wrapText } from "../src/core/width.js";
import { parseAssignments, parseValue } from "../src/core/vars.js";
import { Sandbox } from "./helpers.js";

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(async () => {
  await box.dispose();
});

describe("the command table", () => {
  it("every command loads a handler", async () => {
    for (const command of COMMANDS) {
      const handler = await command.load();
      expect(typeof handler, command.path.join(" ")).toBe("function");
    }
  });

  it("every command names scopes the pairing page can grant", () => {
    for (const command of COMMANDS) {
      for (const scope of command.scopes ?? []) {
        expect(KNOWN_SCOPES, command.path.join(" ")).toContain(scope);
      }
    }
  });

  it("every command and group has a summary without a trailing full stop", () => {
    for (const item of [...COMMANDS, ...GROUPS]) {
      expect(item.summary.length, item.path.join(" ")).toBeGreaterThan(8);
      expect(item.summary.endsWith("."), item.path.join(" ")).toBe(false);
    }
  });

  it("resolves aliases and flags placed before the command", () => {
    const commands = registry();
    expect(commands.resolve(["license", "ls"]).command?.path).toEqual(["licenses", "list"]);
    expect(commands.resolve(["--json", "apps", "list"]).command?.path).toEqual(["apps", "list"]);
    expect(commands.resolve(["apps", "frobnicate"]).unknownWord).toBe("frobnicate");
  });
});

describe("help", () => {
  it("--help works for every command and never needs a key or the network", async () => {
    for (const command of COMMANDS.filter((candidate) => candidate.path[0] !== "help")) {
      const result = await box.cli([...command.path, "--help"]);
      expect(result.code, command.path.join(" ")).toBe(0);
      expect(result.stdout, command.path.join(" ")).toContain("Usage");
      expect(result.stdout).toContain(`authforge ${command.path.join(" ")}`);
    }
    expect(box.server.requests).toHaveLength(0);
  });

  it("names the scope a command needs, and shows examples", async () => {
    const result = await box.cli(["licenses", "create", "-h"]);
    expect(result.stdout).toContain("write:licenses");
    expect(result.stdout).toContain("Examples");
  });

  it("a group lists its commands", async () => {
    const result = await box.cli(["licenses"]);
    expect(result.code).toBe(0);
    for (const name of ["create", "list", "revoke", "extend", "reset-hwid", "set-devices", "set-email"]) {
      expect(result.stdout).toContain(name);
    }
  });

  it("`help <command>` is `<command> --help`", async () => {
    const viaHelp = await box.cli(["help", "logs", "tail"]);
    const viaFlag = await box.cli(["logs", "tail", "--help"]);
    expect(viaHelp.stdout).toBe(viaFlag.stdout);
  });

  it("wraps to the width of the terminal", async () => {
    for (const columns of [60, 80, 120]) {
      const result = await box.cli(["licenses", "create", "--help"], { tty: true, columns });
      for (const line of result.stdout.split("\n")) {
        // An example command is never broken in two, whatever its length.
        if (!line.trimStart().startsWith("authforge ")) {
          expect(width(line), `${columns}: ${line}`).toBeLessThanOrEqual(columns);
        }
      }
    }
  });

  it("without arguments and without a terminal, prints the overview instead of opening the interactive mode", async () => {
    let launched = false;
    const result = await box.cli([], {
      launchTui: async () => {
        launched = true;
        return 0;
      }
    });
    expect(launched).toBe(false);
    expect(result.stdout).toContain("authforge <command> [flags]");
  });

  it("without arguments on a terminal, opens the interactive mode", async () => {
    let launched = false;
    const result = await box.cli([], {
      tty: true,
      launchTui: async () => {
        launched = true;
        return 0;
      }
    });
    expect(launched).toBe(true);
    expect(result.stdout).toBe("");
  });

  it("--version prints the version only", async () => {
    const result = await box.cli(["--version"]);
    expect(result.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});

describe("usage errors", () => {
  it("suggest the command that was meant", async () => {
    const result = await box.cli(["licenses", "revok"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Did you mean `authforge licenses revoke`?");
  });

  it("suggest the flag that was meant", async () => {
    const result = await box.cli(["licenses", "create", "--quantty", "3"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--quantity");
    expect(result.stderr).toContain("authforge licenses create --help");
  });

  it("say which argument is missing", async () => {
    const result = await box.cli(["licenses", "show"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Missing <license-key>");
  });

  it("refuse an argument too many", async () => {
    const result = await box.cli(["licenses", "show", "A", "B"]);
    expect(result.code).toBe(2);
  });

  it("are JSON too with --json", async () => {
    const result = await box.cli(["licenses", "show", "--json"]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error.code).toBe("usage");
  });
});

describe("colour and symbols", () => {
  const env = {};

  it("no colour when piped, with NO_COLOR, or with --no-color", () => {
    expect(detectColorLevel({ env, isTTY: false })).toBe(0);
    expect(detectColorLevel({ env: { NO_COLOR: "1" }, isTTY: true })).toBe(0);
    expect(detectColorLevel({ env, isTTY: true, noColorFlag: true })).toBe(0);
    expect(detectColorLevel({ env: { TERM: "dumb" }, isTTY: true })).toBe(0);
  });

  it("colour on a terminal, and FORCE_COLOR when piped", () => {
    expect(detectColorLevel({ env: { TERM: "xterm-256color" }, isTTY: true })).toBeGreaterThan(0);
    expect(detectColorLevel({ env: { COLORTERM: "truecolor" }, isTTY: true })).toBe(3);
    expect(detectColorLevel({ env: { FORCE_COLOR: "1" }, isTTY: false })).toBeGreaterThan(0);
  });

  it("a style without colour adds nothing to the text", () => {
    const style = createStyle({ env: { NO_COLOR: "1" }, isTTY: true, platform: "linux" });
    expect(style.red(style.bold("plain"))).toBe("plain");
    expect(style.accent("plain")).toBe("plain");
  });

  it("plain symbols where the terminal may not draw the others", () => {
    expect(detectUnicode({ env: {}, isTTY: true, platform: "win32" })).toBe(false);
    expect(detectUnicode({ env: { WT_SESSION: "1" }, isTTY: true, platform: "win32" })).toBe(true);
    expect(detectUnicode({ env: { AUTHFORGE_ASCII: "1", WT_SESSION: "1" }, isTTY: true, platform: "win32" })).toBe(false);
    expect(detectUnicode({ env: { LANG: "en_US.UTF-8" }, isTTY: true, platform: "linux" })).toBe(true);
    const ascii = createStyle({ env: {}, isTTY: true, platform: "win32" });
    expect(/^[\x20-\x7e]+$/.test(Object.values(ascii.sym).join(""))).toBe(true);
  });

  it("a real command prints no escape codes with --no-color, even on a terminal", async () => {
    const key = box.server.addKey();
    box.server.addApp("Launcher", { paused: true });
    const coloured = await box.withKey(key, ["apps", "list"], { tty: true, env: { TERM: "xterm-256color" } });
    const plain = await box.withKey(key, ["apps", "list", "--no-color"], { tty: true, env: { TERM: "xterm-256color" } });
    expect(coloured.rawStdout).toContain("\u001b[");
    expect(plain.rawStdout).not.toContain("\u001b[");
    expect(plain.stdout).toBe(coloured.stdout);
  });

  it("strips control sequences from text that came from elsewhere", () => {
    expect(sanitize("a\u001b[31mb\u001b[0m\u0007c")).toBe("abc");
    expect(sanitizeInline("one\r\ntwo\tthree")).toBe("one two three");
  });
});

describe("tables", () => {
  interface Row {
    name: string;
    note: string;
    id: string;
  }
  const rows: Row[] = [
    { name: "Launcher", note: "the one everybody uses, with a long description", id: "7c1d0a52-9f6b-4c1e-8a0d-3b5e2f4a6c7d" },
    { name: "日本語アプリ", note: "wide characters", id: "0e3f1b64-aaaa-4bbb-8ccc-1234567890ab" }
  ];
  const columns: Column<Row>[] = [
    { header: "Name", value: (row) => row.name },
    { header: "Note", value: (row) => row.note, shrink: true, minWidth: 8, drop: 1 },
    { header: "ID", value: (row) => row.id }
  ];
  const style = createStyle({ env: { NO_COLOR: "1", LANG: "en_US.UTF-8" }, isTTY: true, platform: "linux" });

  it("fit the width given, shrinking and then dropping columns", () => {
    for (const columnsWide of [120, 70, 56, 40]) {
      for (const line of renderTable(rows, columns, { style, columns: columnsWide })) {
        expect(width(line), `${columnsWide}: ${line}`).toBeLessThanOrEqual(Math.max(columnsWide, 52));
      }
    }
    expect(renderTable(rows, columns, { style, columns: 120 })[0]).toContain("Note");
    expect(renderTable(rows, columns, { style, columns: 56 })[0]).not.toContain("Note");
  });

  it("align wide characters by what they occupy on screen", () => {
    const lines = renderTable(rows, columns, { style, columns: 120 });
    const at = lines.map((line) => width(line.slice(0, line.indexOf(line.includes("7c1d") ? "7c1d" : line.includes("0e3f") ? "0e3f" : "ID"))));
    expect(new Set(at).size).toBe(1);
  });

  it("as TSV: every column, nothing cut, tabs inside values removed", () => {
    const tsv = renderTsv([{ name: "a\tb", note: "x".repeat(300), id: "1" }], columns);
    expect(tsv).toEqual([`a b\t${"x".repeat(300)}\t1`]);
  });
});

describe("small parsers", () => {
  it("a log row's day is the user's own, like its time", () => {
    // Half past midnight UTC: still the evening before anywhere west of Greenwich.
    const iso = "2026-12-04T00:30:05.000Z";
    const at = new Date(iso);
    const pad = (n: number): string => String(n).padStart(2, "0");
    const local = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:05`;
    expect(formatLocalDateTime(iso)).toBe(local);
    expect(formatLocalDateTime(iso).slice(11)).toBe(formatClock(iso));
    expect(formatLocalDateTime("not a time")).toBe("not a time");
  });

  it("durations", () => {
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("7d")).toBe(604_800_000);
    expect(parseDuration("soon")).toBeNull();
  });

  it("--since takes a duration or a date", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    expect(parseSince("1h", now, "--since")).toBe("2026-12-03T11:00:00.000Z");
    expect(parseSince("2026-12-01", now, "--since")).toBe("2026-12-01T00:00:00.000Z");
    expect(() => parseSince("whenever", now, "--since")).toThrow(/not a time/);
  });

  it("relative times", () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    expect(relativeTime("2026-12-03T11:59:30.000Z", now)).toBe("30 s ago");
    expect(relativeTime("2026-12-05T12:00:00.000Z", now)).toBe("in 2 d");
    expect(relativeTime(null, now)).toBe("");
  });

  it("variable values keep their type unless told otherwise", () => {
    expect(parseValue("42", false)).toBe(42);
    expect(parseValue("-1.5", false)).toBe(-1.5);
    expect(parseValue("true", false)).toBe(true);
    expect(parseValue("0042", true)).toBe("0042");
    expect(parseValue("12345678901234567890", false)).toBe("12345678901234567890");
    expect(parseValue("1.2.3", false)).toBe("1.2.3");
    expect(parseAssignments(["url=https://x.test/?a=b"], false)).toEqual({ url: "https://x.test/?a=b" });
    expect(() => parseAssignments(["novalue"], false)).toThrow(/name=value/);
  });

  it("text is cut and wrapped by display width", () => {
    expect(truncate("abcdefghij", 5)).toBe("abcd…");
    expect(width(truncate("日本語アプリ", 7))).toBeLessThanOrEqual(7);
    expect(truncateMiddle("A3K9-BFWX-7NP2-QHDT", 11)).toBe("A3K9-…-QHDT");
    expect(wrapText("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });
});
