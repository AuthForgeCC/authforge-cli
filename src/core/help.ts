import { GLOBAL_FLAGS, type CommandDef, type FlagDef, type Registry } from "./args.js";
import { DOCS_URL } from "./config.js";
import type { Style } from "./style.js";
import { padEnd, width, wrapText } from "./width.js";

const INDENT = "  ";

function flagLabel(name: string, def: FlagDef): string {
  const long = def.negated ? `--no-${name}` : `--${name}`;
  const short = def.short ? `-${def.short}, ` : "    ";
  const value = def.type === "string" ? ` <${def.value ?? "value"}>` : "";
  return `${short}${long}${value}`;
}

function flagSummary(def: FlagDef): string {
  // A sentence follows the summary below, so the summary ends as one.
  const followed = def.choices !== undefined || def.multiple === true;
  const parts = [followed && !/[.!?]$/.test(def.summary) ? `${def.summary}.` : def.summary];
  if (def.choices) {
    parts.push(`One of: ${def.choices.join(", ")}.`);
  }
  if (def.multiple) {
    parts.push("Repeatable.");
  }
  if (def.default !== undefined) {
    parts.push(`(default: ${def.default})`);
  }
  return parts.join(" ");
}

/** Two aligned columns; the right one wraps under itself. */
function twoColumns(rows: readonly (readonly [string, string])[], style: Style, columns: number): string[] {
  const left = Math.min(34, Math.max(0, ...rows.map(([label]) => width(label))));
  const room = Math.max(24, columns - INDENT.length - left - 2);
  return rows.flatMap(([label, text]) => {
    const wrapped = wrapText(text, room);
    const first = `${INDENT}${style.accent(padEnd(label, left))}  ${wrapped[0] ?? ""}`;
    if (width(label) > left) {
      return [
        `${INDENT}${style.accent(label)}`,
        ...wrapped.map((line) => `${INDENT}${" ".repeat(left)}  ${line}`)
      ];
    }
    return [first, ...wrapped.slice(1).map((line) => `${INDENT}${" ".repeat(left)}  ${line}`)];
  });
}

function heading(text: string, style: Style): string {
  return style.bold(text);
}

function globalFlagRows(): (readonly [string, string])[] {
  return Object.entries(GLOBAL_FLAGS)
    .filter(([, def]) => !def.hidden)
    .map(([name, def]) => [flagLabel(name, def), flagSummary(def)] as const);
}

const ROOT_SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ["Account", ["login", "logout", "whoami", "status", "use", "export"]],
  ["Manage", ["apps", "licenses", "logs", "webhooks", "security"]],
  ["More", ["api", "completion", "help"]]
];

export function renderRootHelp(registry: Registry, style: Style, columns: number, version: string): string[] {
  const children = new Map(registry.childrenOf([]).map((child) => [child.name, child]));
  const lines: string[] = [
    `${style.bold("authforge")} ${style.dim(version)}  ${style.dim("The AuthForge command line")}`,
    "",
    heading("Usage", style),
    ...twoColumns(
      [
        ["authforge", "Open the interactive mode"],
        ["authforge <command> [flags]", "Run one command and exit"]
      ],
      style,
      columns
    )
  ];
  for (const [title, names] of ROOT_SECTIONS) {
    const rows = names
      .map((name) => children.get(name))
      .filter((child): child is NonNullable<typeof child> => child !== undefined && !child.hidden)
      .map((child) => [child.name, child.summary] as const);
    if (rows.length > 0) {
      lines.push("", heading(title, style), ...twoColumns(rows, style, columns));
    }
  }
  lines.push(
    "",
    heading("Flags for every command", style),
    ...twoColumns(globalFlagRows(), style, columns),
    "",
    heading("Environment", style),
    ...twoColumns(
      [
        ["AUTHFORGE_API_KEY", "Use this API key instead of a stored sign-in (for CI)"],
        ["AUTHFORGE_APP", "The app to work on when --app is not given"],
        ["AUTHFORGE_KEY_STORAGE", "Where login keeps the key: keychain or file"],
        ["AUTHFORGE_CONFIG_DIR", "Where settings are kept"],
        ["NO_COLOR", "Turn colour off"]
      ],
      style,
      columns
    ),
    "",
    heading("Examples", style),
    ...twoColumns(
      [
        ["authforge login", "Pair this machine with your account"],
        ['authforge use "My Game"', "Make an app the default"],
        ["authforge licenses create --days 30", "Issue a 30-day license"],
        ["authforge logs tail --failures", "Watch failed authentications live"],
        ["authforge licenses list --json", "Machine-readable output"]
      ],
      style,
      columns
    ),
    "",
    style.dim(`Help for a command: authforge <command> --help    Docs: ${DOCS_URL}/cli`)
  );
  return lines;
}

export function renderGroupHelp(
  registry: Registry,
  path: readonly string[],
  style: Style,
  columns: number
): string[] {
  const group = registry.findGroup(path);
  const children = registry.childrenOf(path).filter((child) => !child.hidden);
  const prefix = `authforge ${path.join(" ")}`;
  const lines: string[] = [];
  if (group) {
    lines.push(group.summary, "");
    if (group.description) {
      lines.push(...wrapText(group.description, Math.min(columns, 88)), "");
    }
  }
  lines.push(heading("Usage", style), `${INDENT}${prefix} <command> [flags]`, "", heading("Commands", style));
  lines.push(
    ...twoColumns(
      children.map((child) => [child.isGroup ? `${child.name} …` : child.name, child.summary] as const),
      style,
      columns
    )
  );
  lines.push("", style.dim(`Help for a command: ${prefix} <command> --help`));
  return lines;
}

export function usageLine(command: CommandDef): string {
  const args = (command.args ?? []).map((arg) => {
    const name = arg.variadic ? `${arg.name}...` : arg.name;
    return arg.optional ? `[${name}]` : `<${name}>`;
  });
  const hasFlags = Object.values(command.flags ?? {}).some((def) => !def.hidden);
  return ["authforge", ...command.path, ...args, ...(hasFlags ? ["[flags]"] : [])].join(" ");
}

export function renderCommandHelp(command: CommandDef, style: Style, columns: number): string[] {
  const lines: string[] = [command.summary, ""];
  if (command.description) {
    lines.push(...wrapText(command.description, Math.min(columns, 88)), "");
  }
  lines.push(heading("Usage", style), `${INDENT}${usageLine(command)}`);
  if (command.aliases && command.aliases.length > 0) {
    const parent = command.path.slice(0, -1).join(" ");
    lines.push(
      `${INDENT}${style.dim(`Also: ${command.aliases.map((alias) => `authforge ${parent ? `${parent} ` : ""}${alias}`).join(", ")}`)}`
    );
  }

  const args = command.args ?? [];
  if (args.length > 0) {
    lines.push("", heading("Arguments", style));
    lines.push(
      ...twoColumns(
        args.map((arg) => [`<${arg.name}>`, arg.optional ? `${arg.summary} (optional)` : arg.summary] as const),
        style,
        columns
      )
    );
  }

  const flags = Object.entries(command.flags ?? {}).filter(([, def]) => !def.hidden);
  if (flags.length > 0) {
    lines.push("", heading("Flags", style));
    lines.push(
      ...twoColumns(
        flags.map(([name, def]) => [flagLabel(name, def), flagSummary(def)] as const),
        style,
        columns
      )
    );
  }

  lines.push("", heading("Flags for every command", style), ...twoColumns(globalFlagRows(), style, columns));

  if (command.scopes && command.scopes.length > 0) {
    lines.push(
      "",
      heading(command.scopes.length > 1 ? "Needs the scopes" : "Needs the scope", style),
      `${INDENT}${command.scopes.join(", ")}`
    );
  }

  if (command.examples && command.examples.length > 0) {
    lines.push("", heading("Examples", style));
    for (const [example, note] of command.examples) {
      if (note) {
        lines.push(`${INDENT}${style.dim(`# ${note}`)}`);
      }
      lines.push(`${INDENT}${example}`);
    }
  }
  lines.push("", style.dim(`Docs: ${DOCS_URL}/cli`));
  return lines;
}
