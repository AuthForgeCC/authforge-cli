// The arguments a tool accepts. Each schema is sent to the client as it is
// (it is JSON Schema), and `checkInput` enforces the same schema here, so what
// the client is told and what the server accepts cannot drift apart.

export type Property =
  | {
      type: "string";
      description: string;
      minLength?: number;
      maxLength: number;
      enum?: readonly string[];
      /** A regular expression the whole value must match. */
      pattern?: string;
    }
  | { type: "integer"; description: string; minimum: number; maximum: number }
  | { type: "boolean"; description: string }
  | {
      type: "array";
      description: string;
      items: { type: "string"; minLength: number; maxLength: number };
      maxItems: number;
    }
  | {
      /** A map of names to text, numbers or true/false: variables. */
      type: "object";
      description: string;
      additionalProperties: { type: readonly ["string", "number", "boolean"] };
      maxProperties: number;
    };

export interface InputSchema {
  type: "object";
  properties: Readonly<Record<string, Property>>;
  required?: readonly string[];
  additionalProperties: false;
}

export type Checked = { ok: true; value: Record<string, unknown> } | { ok: false; message: string };

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Longest text a variable may hold; the API's own limit is 4,096 bytes for the whole set. */
const MAX_MAP_TEXT = 4_096;
const MAX_MAP_NAME = 64;

function checkString(name: string, value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") {
    return `${name} must be text.`;
  }
  if (CONTROL.test(value)) {
    return `${name} must not contain control characters or line breaks.`;
  }
  if (value.length < min) {
    return min === 1 ? `${name} must not be empty.` : `${name} must be at least ${min} characters.`;
  }
  if (value.length > max) {
    return `${name} can be at most ${max} characters.`;
  }
  return null;
}

function checkProperty(name: string, def: Property, value: unknown): string | null {
  switch (def.type) {
    case "string": {
      const problem = checkString(name, value, def.minLength ?? 0, def.maxLength);
      if (problem) {
        return problem;
      }
      if (def.enum && !def.enum.includes(value as string)) {
        return `${name} must be one of: ${def.enum.join(", ")}.`;
      }
      if (def.pattern && !new RegExp(def.pattern).test(value as string)) {
        return `${name} does not have the expected form.`;
      }
      return null;
    }
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value) || value < def.minimum || value > def.maximum) {
        return `${name} must be a whole number from ${def.minimum} to ${def.maximum}.`;
      }
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `${name} must be true or false.`;
    case "array": {
      if (!Array.isArray(value)) {
        return `${name} must be a list.`;
      }
      if (value.length > def.maxItems) {
        return `${name} can hold at most ${def.maxItems} entries.`;
      }
      for (const entry of value) {
        const problem = checkString(`Each entry of ${name}`, entry, def.items.minLength, def.items.maxLength);
        if (problem) {
          return problem;
        }
      }
      return null;
    }
    case "object": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return `${name} must be an object of names and values.`;
      }
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > def.maxProperties) {
        return `${name} can hold at most ${def.maxProperties} entries.`;
      }
      for (const [key, entry] of entries) {
        const problem = checkString(`Each name in ${name}`, key, 1, MAX_MAP_NAME);
        if (problem) {
          return problem;
        }
        if (typeof entry === "string") {
          if (entry.length > MAX_MAP_TEXT) {
            return `${name}.${key} can be at most ${MAX_MAP_TEXT} characters.`;
          }
        } else if (typeof entry !== "boolean" && !(typeof entry === "number" && Number.isFinite(entry))) {
          return `${name}.${key} must be text, a number, or true or false.`;
        }
      }
      return null;
    }
  }
}

/** Checks the arguments of a call against the tool's schema. Nothing is coerced. */
export function checkInput(schema: InputSchema, args: unknown): Checked {
  if (args === undefined || args === null) {
    args = {};
  }
  if (typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, message: "The arguments must be an object." };
  }
  const given = args as Record<string, unknown>;
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(schema.properties, name)) {
      const known = Object.keys(schema.properties);
      return {
        ok: false,
        message:
          known.length > 0
            ? `Unknown argument "${name.slice(0, 64)}". This tool takes: ${known.join(", ")}.`
            : `Unknown argument "${name.slice(0, 64)}". This tool takes no arguments.`
      };
    }
  }
  for (const name of schema.required ?? []) {
    if (given[name] === undefined) {
      return { ok: false, message: `${name} is required.` };
    }
  }
  const value: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(schema.properties)) {
    if (given[name] === undefined) {
      continue;
    }
    const problem = checkProperty(name, def, given[name]);
    if (problem) {
      return { ok: false, message: problem };
    }
    value[name] = given[name];
  }
  return { ok: true, value };
}
