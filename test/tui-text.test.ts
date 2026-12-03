// The pure helpers under the interactive screens.

import { describe, expect, it } from "vitest";
import { osc52 } from "../src/core/clipboard.js";
import { UsageError } from "../src/core/errors.js";
import { parseExtension } from "../src/tui/screens/license-actions.js";
import { readForm } from "../src/tui/screens/new-license.js";
import { cell, centre, drawInput, editText, insertText, moveIndex, scrollTop, spread, type EditState } from "../src/tui/text.js";

const at = (value: string, cursor = [...value].length): EditState => ({ value, cursor });

describe("editing a line", () => {
  it("types at the cursor", () => {
    expect(editText(at("ac", 1), "b", {})).toEqual(at("abc", 2));
    expect(editText(at(""), "x", {})).toEqual(at("x"));
  });

  it("moves with the arrows, home and end, and stays inside the text", () => {
    expect(editText(at("abc", 0), "", { leftArrow: true }).cursor).toBe(0);
    expect(editText(at("abc", 1), "", { rightArrow: true }).cursor).toBe(2);
    expect(editText(at("abc", 3), "", { rightArrow: true }).cursor).toBe(3);
    expect(editText(at("abc", 2), "", { home: true }).cursor).toBe(0);
    expect(editText(at("abc", 0), "", { end: true }).cursor).toBe(3);
    expect(editText(at("abc", 2), "a", { ctrl: true }).cursor).toBe(0);
    expect(editText(at("abc", 0), "e", { ctrl: true }).cursor).toBe(3);
  });

  it("deletes backwards with either key a terminal sends for Backspace", () => {
    expect(editText(at("abc"), "", { backspace: true })).toEqual(at("ab"));
    expect(editText(at("abc"), "", { delete: true })).toEqual(at("ab"));
    expect(editText(at("abc", 0), "", { backspace: true })).toEqual(at("abc", 0));
  });

  it("clears to either end and deletes a word", () => {
    expect(editText(at("hello world", 6), "u", { ctrl: true })).toEqual(at("world", 0));
    expect(editText(at("hello world", 5), "k", { ctrl: true })).toEqual(at("hello", 5));
    expect(editText(at("hello world  "), "w", { ctrl: true })).toEqual(at("hello ", 6));
  });

  it("ignores other control keys", () => {
    expect(editText(at("abc"), "x", { ctrl: true })).toEqual(at("abc"));
    expect(editText(at("abc"), "x", { meta: true })).toEqual(at("abc"));
  });

  it("keeps pasted text on one line, without control characters, within the limit", () => {
    expect(insertText(at(""), "one\r\ntwo\tthree").value).toBe("one two three");
    expect(insertText(at(""), "a\u001b[31mb\u0007c").value).toBe("abc");
    expect(insertText(at("12"), "34567", 4)).toEqual(at("1234"));
  });

  it("counts an emoji as one character", () => {
    const typed = editText(at("a🙂"), "", { backspace: true });
    expect(typed).toEqual(at("a"));
  });

  it("draws a long value scrolled so the cursor shows", () => {
    const mark = (char: string): string => `[${char}]`;
    expect(drawInput(at("abc", 1), 10, mark)).toBe("a[b]c");
    expect(drawInput(at("abc"), 10, mark)).toBe("abc[]");
    const long = drawInput(at("abcdefghijklmnop"), 8, mark);
    expect(long).toBe("jklmnop[]");
    const start = drawInput(at("abcdefghijklmnop", 0), 8, mark);
    expect(start.startsWith("[a]")).toBe(true);
    expect(start.length).toBeLessThanOrEqual(8 + 2);
  });
});

describe("lists", () => {
  it("keeps the selection inside the list", () => {
    expect(moveIndex(0, -1, 5)).toBe(0);
    expect(moveIndex(4, 1, 5)).toBe(4);
    expect(moveIndex(2, 10, 5)).toBe(4);
    expect(moveIndex(3, 1, 0)).toBe(0);
  });

  it("scrolls only as far as needed to keep the selection in view", () => {
    expect(scrollTop(0, 0, 5, 3)).toBe(0);
    expect(scrollTop(4, 0, 5, 20)).toBe(0);
    expect(scrollTop(5, 0, 5, 20)).toBe(1);
    expect(scrollTop(2, 6, 5, 20)).toBe(2);
    expect(scrollTop(19, 0, 5, 20)).toBe(15);
    // A shorter list after a resize: never past the end.
    expect(scrollTop(3, 18, 5, 8)).toBe(3);
  });
});

describe("laying out", () => {
  it("puts two texts at the ends of a line, and drops the right one when both do not fit", () => {
    expect(spread("left", "right", 14)).toBe("left     right");
    expect(spread("left", "right", 10)).toBe("left");
    expect(spread("left", "", 20)).toBe("left");
  });

  it("cuts and pads to an exact width", () => {
    expect(cell("abc", 6, "…")).toBe("abc   ");
    expect(cell("abcdefgh", 6, "…")).toBe("abcde…");
  });

  it("centres", () => {
    expect(centre("ab", 6)).toBe("  ab");
    expect(centre("abcdefgh", 4)).toBe("abcdefgh");
  });
});

describe("extending a license", () => {
  it("reads days in three spellings", () => {
    expect(parseExtension("30")).toEqual({ days: 30 });
    expect(parseExtension("30d")).toEqual({ days: 30 });
    expect(parseExtension(" +7 d ")).toEqual({ days: 7 });
  });

  it("reads a date", () => {
    expect(parseExtension("2027-01-31")).toEqual({ until: "2027-01-31" });
  });

  it("refuses what is neither", () => {
    expect(() => parseExtension("0")).toThrow(UsageError);
    expect(() => parseExtension("soon")).toThrow(UsageError);
  });
});

describe("the new-license form", () => {
  const now = new Date("2026-12-03T12:00:00.000Z");
  const values = { quantity: "1", expires: "never", devices: "1", label: "", email: "" };

  it("reads the defaults as one lifetime license for one device", () => {
    expect(readForm(values, now)).toEqual({ ok: true, quantity: 1, expiresAt: null, devices: 1, unlimited: false, label: "", email: "" });
  });

  it("turns days into a date from now", () => {
    const form = readForm({ ...values, expires: "30d" }, now);
    expect(form).toMatchObject({ ok: true, expiresAt: "2027-01-02T12:00:00.000Z" });
  });

  it("accepts unlimited devices", () => {
    expect(readForm({ ...values, devices: "Unlimited" }, now)).toMatchObject({ ok: true, unlimited: true });
  });

  it("names the field that is wrong", () => {
    expect(readForm({ ...values, quantity: "0" }, now)).toMatchObject({ ok: false, field: "quantity" });
    expect(readForm({ ...values, quantity: "101" }, now)).toMatchObject({ ok: false, field: "quantity" });
    expect(readForm({ ...values, expires: "soon" }, now)).toMatchObject({ ok: false, field: "expires" });
    expect(readForm({ ...values, devices: "17" }, now)).toMatchObject({ ok: false, field: "devices" });
    expect(readForm({ ...values, label: "x".repeat(129) }, now)).toMatchObject({ ok: false, field: "label" });
    expect(readForm({ ...values, email: "not an address" }, now)).toMatchObject({ ok: false, field: "email" });
  });
});

describe("the clipboard", () => {
  it("falls back to the terminal's own clipboard sequence", () => {
    expect(osc52("hi")).toBe("\u001b]52;c;aGk=\u0007");
  });
});
