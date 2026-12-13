import { describe, expect, it } from "vitest";
import { boolean, clean, listOf, number, orNull, pick, text, textList, variables } from "../src/mcp/fields.js";
import { checkInput, type InputSchema } from "../src/mcp/input.js";

describe("pick", () => {
  const shape = { id: text(8), count: number, on: boolean, note: orNull(text(20)) };

  it("returns the named fields and nothing else", () => {
    const out = pick({ id: "abc", count: 3, on: true, note: "hello", appSecret: "afs_x", extra: { secret: "y" } }, shape);
    expect(out).toEqual({ id: "abc", count: 3, on: true, note: "hello" });
  });

  it("leaves out a field of the wrong type, and keeps a nullable one as null", () => {
    expect(pick({ id: 7, count: "3", on: "yes", note: { text: "x" } }, shape)).toEqual({ note: null });
    expect(pick({}, shape)).toEqual({ note: null });
    expect(pick({ count: Number.NaN }, shape)).toEqual({ note: null });
  });

  it("builds an object from anything, even when the answer is not an object", () => {
    for (const source of [null, undefined, "text", 5, ["a"]]) {
      expect(pick(source, shape)).toEqual({ note: null });
    }
  });

  it("reads own fields only, never a prototype's", () => {
    const source = Object.create({ id: "inherited", count: 1 }) as Record<string, unknown>;
    source.on = false;
    expect(pick(source, shape)).toEqual({ on: false, note: null });
    expect(pick({}, { toString: text(), constructor: text() })).toEqual({});
  });

  it("applies a shape to each entry of a list, and stops at the limit", () => {
    const rows = listOf({ id: text(8) }, 2);
    expect(rows([{ id: "a", secret: "s" }, "junk", { id: "c" }])).toEqual([{ id: "a" }, {}]);
    expect(rows("not a list")).toBeUndefined();
  });
});

describe("text", () => {
  it("is one line without control characters or hidden text, cut at a length", () => {
    expect(clean("  a\r\nb\tc\u0000d\u001b[31me\u200bf\u202eg\u2028h\ufeff  ", 50)).toBe("a b c d [31me f g h");
    expect(clean("abcdef", 3)).toBe("abc…");
    expect(text(4)("abcdef")).toBe("abcd…");
    expect(text()(5)).toBeUndefined();
  });

  it("keeps only the strings of a list", () => {
    expect(textList(3, 4)(["a", 1, null, "bcdefg", "c", "d"])).toEqual(["a", "bcde…", "c"]);
    expect(textList(3)({})).toBeUndefined();
  });
});

describe("variables", () => {
  it("lets through text, numbers and true or false, by the seller's own names", () => {
    expect(variables({ tier: "pro", seats: 5, beta: false, ratio: 0.5 })).toEqual({ tier: "pro", seats: 5, beta: false, ratio: 0.5 });
  });

  it("drops anything nested, empty names, and what is not a finite number", () => {
    expect(
      variables({ ok: 1, nested: { appSecret: "afs_x" }, list: ["a"], nothing: null, "": "x", inf: Number.POSITIVE_INFINITY })
    ).toEqual({ ok: 1 });
    expect(variables(["a"])).toBeUndefined();
    expect(variables(null)).toBeUndefined();
  });

  it("holds at most 50 entries and cleans names and text", () => {
    const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`v${i}`, i]));
    expect(Object.keys(variables(many) as object)).toHaveLength(50);
    expect(variables({ "a\nb": "c\u0007d" })).toEqual({ "a b": "c d" });
  });
});

describe("checkInput", () => {
  const schema: InputSchema = {
    type: "object",
    properties: {
      id: { type: "string", description: "", minLength: 1, maxLength: 8, pattern: "^[a-z]+$" },
      mode: { type: "string", description: "", maxLength: 8, enum: ["a", "b"] },
      n: { type: "integer", description: "", minimum: 1, maximum: 10 },
      flag: { type: "boolean", description: "" },
      names: { type: "array", description: "", items: { type: "string", minLength: 1, maxLength: 4 }, maxItems: 2 },
      map: { type: "object", description: "", additionalProperties: { type: ["string", "number", "boolean"] }, maxProperties: 2 }
    },
    required: ["id"],
    additionalProperties: false
  };
  const problem = (args: unknown): string => {
    const checked = checkInput(schema, args);
    return checked.ok ? "" : checked.message;
  };

  it("accepts what the schema describes, and hands back only that", () => {
    const args = { id: "abc", mode: "b", n: 10, flag: false, names: ["x", "y"], map: { a: "t", b: 2 } };
    expect(checkInput(schema, args)).toEqual({ ok: true, value: args });
    expect(checkInput(schema, { id: "abc" })).toEqual({ ok: true, value: { id: "abc" } });
  });

  it("says what is wrong, one thing at a time", () => {
    expect(problem(undefined)).toBe("id is required.");
    expect(problem("id=abc")).toBe("The arguments must be an object.");
    expect(problem([])).toBe("The arguments must be an object.");
    expect(problem({ id: "abc", other: 1 })).toContain('Unknown argument "other"');
    expect(problem({ id: "" })).toBe("id must not be empty.");
    expect(problem({ id: "abcdefghi" })).toBe("id can be at most 8 characters.");
    expect(problem({ id: "ABC" })).toBe("id does not have the expected form.");
    expect(problem({ id: "a\u0000" })).toContain("control characters");
    expect(problem({ id: "a", mode: "c" })).toBe("mode must be one of: a, b.");
    expect(problem({ id: "a", n: 1.5 })).toContain("whole number from 1 to 10");
    expect(problem({ id: "a", n: "3" })).toContain("whole number from 1 to 10");
    expect(problem({ id: "a", n: 11 })).toContain("whole number from 1 to 10");
    expect(problem({ id: "a", flag: "true" })).toBe("flag must be true or false.");
    expect(problem({ id: "a", names: ["x", "y", "z"] })).toContain("at most 2 entries");
    expect(problem({ id: "a", names: ["x", 5] })).toContain("must be text");
    expect(problem({ id: "a", names: ["abcde"] })).toContain("at most 4 characters");
    expect(problem({ id: "a", map: { a: 1, b: 2, c: 3 } })).toContain("at most 2 entries");
    expect(problem({ id: "a", map: { a: [1] } })).toContain("text, a number, or true or false");
    expect(problem({ id: "a", map: { a: null } })).toContain("text, a number, or true or false");
    expect(problem({ id: "a", map: [] })).toContain("object of names and values");
  });

  it("does not take a name from the prototype for an argument", () => {
    expect(problem({ id: "a", constructor: 1 })).toContain('Unknown argument "constructor"');
    expect(problem(JSON.parse('{"id":"a","__proto__":{"x":1}}'))).toContain('Unknown argument "__proto__"');
  });
});
