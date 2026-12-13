// What an MCP tool may return is decided here, one field at a time.
//
// A tool never hands on what the API answered. It names the fields it returns
// in a shape, and `pick` reads those fields, and only those, out of the
// answer, each through a picker that checks its type. A field no shape names
// stays in this process: the app secret that `POST /v1/apps` returns, the
// signing secret of a new webhook, whatever a stored license row carries, and
// anything the API adds later.

/** Reads one field. `undefined` leaves the field out of the result. */
export type Picker = (value: unknown) => unknown;

/** The fields of one object in a tool result, by name. */
export type Shape = Readonly<Record<string, Picker>>;

// Control characters, and the characters that hide or reorder text (zero
// width, bidirectional overrides): a label or a device ID is written by
// someone else and is read by a model.
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;

/** Text on one line, without control characters, cut at `max` characters. */
export function clean(text: string, max: number): string {
  const plain = text.replace(UNPRINTABLE, " ").trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

/** A string of at most `max` characters. */
export function text(max = 256): Picker {
  return (value) => (typeof value === "string" ? clean(value, max) : undefined);
}

export const number: Picker = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

export const boolean: Picker = (value) => (typeof value === "boolean" ? value : undefined);

/** The field is always there: `null` when the API has no value of the right type. */
export function orNull(picker: Picker): Picker {
  return (value) => (value === null || value === undefined ? null : (picker(value) ?? null));
}

/** A list of strings; entries that are not strings are dropped. */
export function textList(maxItems: number, maxLength = 256): Picker {
  return (value) =>
    Array.isArray(value)
      ? value
          .filter((entry): entry is string => typeof entry === "string")
          .slice(0, maxItems)
          .map((entry) => clean(entry, maxLength))
      : undefined;
}

/** A list of objects, each built from `shape`. */
export function listOf(shape: Shape, maxItems: number): Picker {
  return (value) => (Array.isArray(value) ? value.slice(0, maxItems).map((entry) => pick(entry, shape)) : undefined);
}

const MAX_VARIABLES = 50;
const MAX_VARIABLE_NAME = 64;
const MAX_VARIABLE_TEXT = 4_096;

/**
 * App and license variables: a map the seller named themselves, so the names
 * cannot be listed here. Only text, numbers and true/false get through, which
 * is all a variable can be; anything nested is dropped.
 */
export const variables: Picker = (value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_VARIABLES)) {
    const key = clean(name, MAX_VARIABLE_NAME);
    if (key === "") {
      continue;
    }
    if (typeof entry === "string") {
      out[key] = clean(entry, MAX_VARIABLE_TEXT);
    } else if (typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry))) {
      out[key] = entry;
    }
  }
  return out;
};

/** Builds an object from the fields `shape` names, and from nothing else. */
export function pick(source: unknown, shape: Shape): Record<string, unknown> {
  const from = source !== null && typeof source === "object" && !Array.isArray(source) ? (source as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [name, picker] of Object.entries(shape)) {
    // Own fields only: nothing is read off a prototype.
    const value = picker(Object.hasOwn(from, name) ? from[name] : undefined);
    if (value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}
