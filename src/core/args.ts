import { parseArgs } from "node:util";
import { UsageError } from "./errors.js";

export interface FlagDef {
  type: "string" | "boolean";
  short?: string;
  /** Placeholder in help: `--days <n>`. */
  value?: string;
  summary: string;
  multiple?: boolean;
  choices?: readonly string[];
  /** Shown in help as "(default: …)". */
  default?: string;
  hidden?: boolean;
  /** A switch that is on unless `--no-<name>` is given; help shows that form. */
  negated?: boolean;
}

export interface ArgDef {
  name: string;
  summary: string;
  optional?: boolean;
  variadic?: boolean;
}

export type FlagValues = Record<string, string | boolean | string[] | undefined>;

export interface CommandDef<Handler = unknown> {
  /** `["licenses", "create"]` */
  path: readonly string[];
  summary: string;
  /** Longer help text; paragraphs separated by blank lines. */
  description?: string;
  args?: readonly ArgDef[];
  flags?: Readonly<Record<string, FlagDef>>;
  /** Scopes the command cannot work without. */
  scopes?: readonly string[];
  /** Other names for the last word of the path (`ls` for `list`). */
  aliases?: readonly string[];
  examples?: readonly (readonly [command: string, note?: string])[];
  /** Left out of listings (still runs). */
  hidden?: boolean;
  /** Loads the code that runs the command, so unused commands cost nothing at startup. */
  load: () => Promise<Handler>;
}

export interface GroupDef {
  path: readonly string[];
  summary: string;
  description?: string;
  aliases?: readonly string[];
}

export const GLOBAL_FLAGS: Readonly<Record<string, FlagDef>> = {
  json: { type: "boolean", summary: "Print the result as JSON on stdout, for scripts" },
  yes: { type: "boolean", short: "y", summary: "Answer yes to confirmations" },
  input: { type: "boolean", negated: true, summary: "Never ask a question; fail instead" },
  color: { type: "boolean", negated: true, summary: "Plain text, no colour (NO_COLOR works too)" },
  quiet: { type: "boolean", short: "q", summary: "Print results and errors only" },
  wait: { type: "boolean", summary: "When rate limited, wait and retry instead of failing" },
  debug: { type: "boolean", summary: "Print each API request to stderr" },
  help: { type: "boolean", short: "h", summary: "Show help for a command" },
  version: { type: "boolean", short: "v", summary: "Print the version" }
};

interface Node {
  name: string;
  group?: GroupDef;
  command?: CommandDef;
  children: Map<string, Node>;
  /** alias -> canonical child name */
  aliases: Map<string, string>;
}

export class Registry<Handler = unknown> {
  private readonly root: Node = { name: "", children: new Map(), aliases: new Map() };
  readonly commands: CommandDef<Handler>[] = [];
  readonly groups: GroupDef[] = [];
  /** name -> type, across every command: tells the scanner which flags take a value. */
  private readonly flagTypes = new Map<string, "string" | "boolean">();
  private readonly shortFlags = new Map<string, string>();

  constructor(groups: readonly GroupDef[], commands: readonly CommandDef<Handler>[]) {
    for (const [name, def] of Object.entries(GLOBAL_FLAGS)) {
      this.noteFlag(name, def);
    }
    for (const group of groups) {
      const node = this.ensure(group.path);
      node.group = group;
      this.alias(group.path, group.aliases);
      this.groups.push(group);
    }
    for (const command of commands) {
      const node = this.ensure(command.path);
      node.command = command as CommandDef;
      this.alias(command.path, command.aliases);
      this.commands.push(command);
      for (const [name, def] of Object.entries(command.flags ?? {})) {
        this.noteFlag(name, def);
      }
    }
  }

  private noteFlag(name: string, def: FlagDef): void {
    const known = this.flagTypes.get(name);
    if (known !== undefined && known !== def.type) {
      throw new Error(`flag --${name} is a ${known} in one command and a ${def.type} in another`);
    }
    this.flagTypes.set(name, def.type);
    if (def.short) {
      const taken = this.shortFlags.get(def.short);
      if (taken !== undefined && taken !== name) {
        throw new Error(`-${def.short} means --${taken} and --${name}`);
      }
      this.shortFlags.set(def.short, name);
    }
  }

  private ensure(path: readonly string[]): Node {
    let node = this.root;
    for (const word of path) {
      let child = node.children.get(word);
      if (!child) {
        child = { name: word, children: new Map(), aliases: new Map() };
        node.children.set(word, child);
      }
      node = child;
    }
    return node;
  }

  private alias(path: readonly string[], aliases: readonly string[] | undefined): void {
    if (!aliases || path.length === 0) {
      return;
    }
    const parent = this.ensure(path.slice(0, -1));
    for (const name of aliases) {
      parent.aliases.set(name, path[path.length - 1] as string);
    }
  }

  private child(node: Node, word: string): Node | undefined {
    return node.children.get(word) ?? node.children.get(node.aliases.get(word) ?? "");
  }

  private takesValue(token: string): boolean {
    if (token.includes("=")) {
      return false;
    }
    if (token.startsWith("--")) {
      return this.flagTypes.get(token.slice(2)) === "string";
    }
    // `-a value`; a cluster such as `-qy` never takes one.
    if (token.length === 2) {
      return this.flagTypes.get(this.shortFlags.get(token.slice(1)) ?? "") === "string";
    }
    return false;
  }

  /** Subcommands and subgroups directly under a path, in registration order. */
  childrenOf(path: readonly string[]): { name: string; summary: string; hidden: boolean; isGroup: boolean }[] {
    let node: Node | undefined = this.root;
    for (const word of path) {
      node = node ? this.child(node, word) : undefined;
    }
    if (!node) {
      return [];
    }
    return [...node.children.values()].map((child) => ({
      name: child.name,
      summary: child.command?.summary ?? child.group?.summary ?? "",
      hidden: child.command?.hidden === true,
      isGroup: child.command === undefined
    }));
  }

  findCommand(path: readonly string[]): CommandDef<Handler> | undefined {
    let node: Node | undefined = this.root;
    for (const word of path) {
      node = node ? this.child(node, word) : undefined;
    }
    return node?.command as CommandDef<Handler> | undefined;
  }

  findGroup(path: readonly string[]): GroupDef | undefined {
    let node: Node | undefined = this.root;
    for (const word of path) {
      node = node ? this.child(node, word) : undefined;
    }
    return node?.group;
  }

  /**
   * Splits a command line into the command it names and what is left. Flags
   * may come before, between or after the command words.
   */
  resolve(argv: readonly string[]): Resolved<Handler> {
    let node = this.root;
    const path: string[] = [];
    const rest: string[] = [];
    let unknownWord: string | null = null;
    let descending = true;

    for (let i = 0; i < argv.length; i++) {
      const token = argv[i] as string;
      if (token === "--") {
        rest.push(...argv.slice(i));
        break;
      }
      if (token.startsWith("-") && token !== "-") {
        rest.push(token);
        if (this.takesValue(token) && i + 1 < argv.length) {
          rest.push(argv[++i] as string);
        }
        continue;
      }
      if (descending) {
        const next = this.child(node, token);
        if (next) {
          node = next;
          path.push(next.name);
          if (next.command && next.children.size === 0) {
            descending = false;
          }
          continue;
        }
        descending = false;
        if (!node.command) {
          unknownWord = token;
        }
      }
      rest.push(token);
    }
    return { path, command: node.command as CommandDef<Handler> | undefined, rest, unknownWord };
  }
}

export interface Resolved<Handler> {
  /** The canonical command words that matched. */
  path: string[];
  /** Set when the path ends on a runnable command. */
  command: CommandDef<Handler> | undefined;
  /** Everything else: flags and positional arguments. */
  rest: string[];
  /** A word where a subcommand was expected that is not one. */
  unknownWord: string | null;
}

export interface ParsedFlags {
  flags: FlagValues;
  args: string[];
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j] as number;
      row[j] = Math.min(
        (row[j] as number) + 1,
        (row[j - 1] as number) + 1,
        previous + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      previous = current;
    }
  }
  return row[b.length] as number;
}

/** The closest candidate, if one is close enough to be a typo. */
export function suggest(input: string, candidates: readonly string[]): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const distance = levenshtein(input.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  const allowed = Math.max(1, Math.floor(input.length / 3));
  return best !== null && bestDistance <= allowed ? best : null;
}

/** Parses the flags and arguments left over after the command words. */
export function parseFlags(
  rest: readonly string[],
  commandFlags: Readonly<Record<string, FlagDef>>,
  commandPath: readonly string[]
): ParsedFlags {
  const defs: Record<string, FlagDef> = { ...GLOBAL_FLAGS, ...commandFlags };
  const options: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> = {};
  for (const [name, def] of Object.entries(defs)) {
    options[name] = {
      type: def.type,
      ...(def.short ? { short: def.short } : {}),
      ...(def.multiple ? { multiple: true } : {})
    };
  }

  let parsed: { values: Record<string, unknown>; positionals: string[] };
  try {
    parsed = parseArgs({
      args: [...rest],
      options,
      strict: true,
      allowPositionals: true,
      allowNegative: true
    }) as { values: Record<string, unknown>; positionals: string[] };
  } catch (error) {
    throw toUsageError(error, defs, commandPath);
  }

  const flags: FlagValues = {};
  for (const [name, value] of Object.entries(parsed.values)) {
    const def = defs[name];
    if (!def) {
      continue;
    }
    if (def.choices) {
      for (const one of Array.isArray(value) ? value : [value]) {
        if (typeof one === "string" && !def.choices.includes(one)) {
          throw new UsageError(`--${name} must be one of: ${def.choices.join(", ")}.`, {
            commandPath: [...commandPath]
          });
        }
      }
    }
    flags[name] = value as string | boolean | string[];
  }
  return { flags, args: parsed.positionals };
}

function toUsageError(
  error: unknown,
  defs: Record<string, FlagDef>,
  commandPath: readonly string[]
): UsageError {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error instanceof Error ? error.message : String(error);
  const path = [...commandPath];
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const name = /'(-{1,2}[^' ]+)'/.exec(message)?.[1] ?? "";
    const bare = name.replace(/^-+/, "").replace(/^no-/, "");
    const guess = suggest(bare, Object.keys(defs));
    return new UsageError(`Unknown flag ${name}.`, {
      commandPath: path,
      ...(guess ? { hint: `Did you mean --${defs[guess]?.negated ? "no-" : ""}${guess}?` } : {})
    });
  }
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
    const name = /'(?:-\w, )?(--[^' <]+)/.exec(message)?.[1];
    if (name && /argument missing|ambiguous/.test(message)) {
      const def = defs[name.slice(2)];
      return new UsageError(`${name} needs a value${def?.value ? `: ${name} <${def.value}>` : ""}.`, {
        commandPath: path,
        hint: /ambiguous/.test(message)
          ? `If the value starts with a dash, write it as ${name}=<value>.`
          : undefined
      });
    }
    if (name) {
      return new UsageError(`${name} does not take a value.`, { commandPath: path });
    }
  }
  return new UsageError(message, { commandPath: path });
}

/** Checks the positional arguments against what the command declares. */
export function checkArgs(command: CommandDef, args: readonly string[]): void {
  const defs = command.args ?? [];
  const required = defs.filter((def) => !def.optional).length;
  const variadic = defs.some((def) => def.variadic);
  const path = [...command.path];
  if (args.length < required) {
    const missing = defs[args.length] as ArgDef;
    throw new UsageError(`Missing <${missing.name}>: ${lowerFirst(missing.summary)}.`, { commandPath: path });
  }
  if (!variadic && args.length > defs.length) {
    const extra = args[defs.length] as string;
    throw new UsageError(
      defs.length === 0
        ? `\`authforge ${path.join(" ")}\` takes no arguments, but got "${extra}".`
        : `Too many arguments: "${extra}" was not expected.`,
      { commandPath: path }
    );
  }
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Typed reads of parsed flags. */
export class Flags {
  constructor(private readonly values: FlagValues) {}

  has(name: string): boolean {
    return this.values[name] !== undefined;
  }

  bool(name: string): boolean {
    return this.values[name] === true;
  }

  /** True when `--no-<name>` was given. */
  negated(name: string): boolean {
    return this.values[name] === false;
  }

  str(name: string): string | undefined {
    const value = this.values[name];
    return typeof value === "string" ? value : undefined;
  }

  list(name: string): string[] {
    const value = this.values[name];
    if (Array.isArray(value)) {
      return value;
    }
    return typeof value === "string" ? [value] : [];
  }
}
