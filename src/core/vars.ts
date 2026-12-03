import type { Variables, VariableValue } from "../api/types.js";
import { UsageError } from "./errors.js";

export const MAX_VARIABLES = 50;
export const MAX_VARIABLE_NAME = 64;
export const MAX_VARIABLES_BYTES = 4096;

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** `true`, `false` and numbers become what they look like; `asText` keeps everything text. */
export function parseValue(raw: string, asText: boolean): VariableValue {
  if (asText) {
    return raw;
  }
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  if (NUMBER.test(raw)) {
    const value = Number(raw);
    if (Number.isFinite(value) && (!/^-?\d+$/.test(raw) || Number.isSafeInteger(value))) {
      return value;
    }
  }
  return raw;
}

/** Reads `name=value` arguments. */
export function parseAssignments(args: readonly string[], asText: boolean): Variables {
  const out: Variables = {};
  for (const arg of args) {
    const at = arg.indexOf("=");
    if (at <= 0) {
      throw new UsageError(`"${arg}" is not an assignment. Write name=value.`);
    }
    const name = arg.slice(0, at);
    if (name.length > MAX_VARIABLE_NAME) {
      throw new UsageError(`The variable name "${name.slice(0, 20)}…" is longer than ${MAX_VARIABLE_NAME} characters.`);
    }
    out[name] = parseValue(arg.slice(at + 1), asText);
  }
  return out;
}

/** The limits the API enforces, checked here so the message can say which one. */
export function checkVariables(variables: Variables): void {
  const count = Object.keys(variables).length;
  if (count > MAX_VARIABLES) {
    throw new UsageError(`That would make ${count} variables; the most is ${MAX_VARIABLES}.`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(variables), "utf8");
  if (bytes > MAX_VARIABLES_BYTES) {
    throw new UsageError(`The variables would take ${bytes} bytes together; the most is ${MAX_VARIABLES_BYTES}.`);
  }
}

export function formatValue(value: VariableValue): string {
  return typeof value === "string" ? value : String(value);
}

export function valueType(value: VariableValue): string {
  return typeof value === "string" ? "text" : typeof value;
}
