import { readFile } from "node:fs/promises";
import type { HttpMethod } from "../api/client.js";
import { GLOBAL_FLAGS, type FlagDef, type Registry } from "../core/args.js";
import type { Handler } from "../core/command.js";
import { CliError, UsageError } from "../core/errors.js";
import type { InputStream } from "../core/io.js";
import { registry } from "./index.js";

async function readAll(stream: InputStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export const api: Handler = async (ctx) => {
  const { io, flags, services } = ctx;
  const path = [...ctx.def.path];
  const method = ctx.arg(0).toUpperCase();
  const route = ctx.arg(1);
  if (!["GET", "POST", "PUT", "DELETE"].includes(method)) {
    throw new UsageError(`"${ctx.arg(0)}" is not a method. Use GET, POST, PUT or DELETE.`, { commandPath: path });
  }
  if (!route.startsWith("/v1/")) {
    throw new UsageError("The path must start with /v1/, for example /v1/apps.", { commandPath: path });
  }

  let body: unknown;
  const data = flags.str("data");
  if (data !== undefined) {
    let text = data;
    if (data === "@-") {
      text = await readAll(io.stdin);
    } else if (data.startsWith("@")) {
      try {
        text = await readFile(data.slice(1), "utf8");
      } catch (error) {
        throw new CliError({ code: "file_unreadable", message: `Could not read ${data.slice(1)}: ${(error as Error).message}` });
      }
    }
    try {
      body = JSON.parse(text);
    } catch {
      throw new UsageError("--data is not valid JSON.", {
        hint: "In PowerShell, wrap the JSON in single quotes; or put it in a file and pass --data @file.json.",
        commandPath: path
      });
    }
  }

  const query: Record<string, string> = {};
  const [pathname = route, search = ""] = route.split("?");
  for (const [name, value] of new URLSearchParams(search)) {
    query[name] = value;
  }
  for (const pair of flags.list("query")) {
    const at = pair.indexOf("=");
    if (at <= 0) {
      throw new UsageError(`--query "${pair}" is not name=value.`, { commandPath: path });
    }
    query[pair.slice(0, at)] = pair.slice(at + 1);
  }

  const session = await services.session();
  if (!session) {
    await services.api();
  }
  const http = services.http(session?.apiKey);
  const idempotencyKey = flags.str("idempotency-key");
  const answer = await io.task(`${method} ${pathname}`, () =>
    http.request<unknown>(method as HttpMethod, pathname, {
      query,
      signal: ctx.signal,
      ...(body !== undefined ? { body } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {})
    })
  );
  if (answer !== null && answer !== undefined) {
    io.printJson(answer);
  }
};

// --- shell completion ----------------------------------------------------------

interface Node {
  /** Command words joined by a space; "" for the root. */
  path: string;
  children: { name: string; summary: string }[];
  flags: { name: string; summary: string }[];
}

function flagNames(flags: Readonly<Record<string, FlagDef>>): { name: string; summary: string }[] {
  return Object.entries(flags)
    .filter(([, def]) => !def.hidden)
    .map(([name, def]) => ({ name: def.negated ? `--no-${name}` : `--${name}`, summary: def.summary }));
}

/** Every point in the command tree, with what may come next there. */
export function completionNodes(commands: Registry): Node[] {
  const nodes: Node[] = [];
  const globals = flagNames(GLOBAL_FLAGS);
  const visit = (path: string[]): void => {
    const children = commands.childrenOf(path).filter((child) => !child.hidden);
    const command = commands.findCommand(path);
    nodes.push({
      path: path.join(" "),
      children: children.map((child) => ({ name: child.name, summary: child.summary })),
      flags: [...(command ? flagNames(command.flags ?? {}) : []), ...globals]
    });
    for (const child of children) {
      visit([...path, child.name]);
    }
  };
  visit([]);
  return nodes;
}

function bashScript(nodes: Node[]): string {
  const known = nodes
    .filter((node) => node.path !== "")
    .map((node) => `"${node.path}"`)
    .join("|");
  const cases = nodes
    .map((node) => {
      const words = [...node.children.map((c) => c.name), ...node.flags.map((f) => f.name)].join(" ");
      return `    "${node.path}") opts="${words}" ;;`;
    })
    .join("\n");
  return `# bash completion for authforge
_authforge() {
  local cur path candidate opts i
  cur="\${COMP_WORDS[COMP_CWORD]}"
  path=""
  for ((i = 1; i < COMP_CWORD; i++)); do
    case "\${COMP_WORDS[i]}" in
      -*) continue ;;
    esac
    candidate="\${path:+$path }\${COMP_WORDS[i]}"
    case "$candidate" in
      ${known}) path="$candidate" ;;
    esac
  done
  opts=""
  case "$path" in
${cases}
  esac
  COMPREPLY=($(compgen -W "$opts" -- "$cur"))
}
complete -o default -F _authforge authforge
`;
}

function zshScript(nodes: Node[]): string {
  const known = nodes
    .filter((node) => node.path !== "")
    .map((node) => `"${node.path}"`)
    .join("|");
  const escape = (text: string): string => text.replace(/\\/g, "\\\\").replace(/'/g, "'\\''").replace(/:/g, "\\:");
  const cases = nodes
    .map((node) => {
      const commands = node.children.map((c) => `'${escape(c.name)}:${escape(c.summary)}'`).join(" ");
      const flags = node.flags.map((f) => `'${escape(f.name)}:${escape(f.summary)}'`).join(" ");
      return `    "${node.path}") commands=(${commands}); flags=(${flags}) ;;`;
    })
    .join("\n");
  return `#compdef authforge
# zsh completion for authforge
_authforge() {
  local path="" candidate word
  local -a commands flags
  for word in "\${(@)words[2,CURRENT-1]}"; do
    [[ "$word" == -* ]] && continue
    candidate="\${path:+$path }$word"
    case "$candidate" in
      ${known}) path="$candidate" ;;
    esac
  done
  case "$path" in
${cases}
  esac
  if [[ "\${words[CURRENT]}" == -* ]]; then
    _describe -t flags 'flag' flags
  else
    (( \${#commands} )) && _describe -t commands 'command' commands
    _files
  fi
}
if [[ "\${zsh_eval_context[-1]}" == "loadautofunc" ]]; then
  _authforge "$@"
else
  compdef _authforge authforge
fi
`;
}

function fishScript(nodes: Node[]): string {
  const quote = (text: string): string => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const known = nodes
    .filter((node) => node.path !== "")
    .map((node) => quote(node.path))
    .join(" ");
  const lines = nodes.flatMap((node) => [
    ...node.children.map(
      (c) => `complete -c authforge -n ${quote(`__authforge_at ${quote(node.path)}`)} -f -a ${quote(c.name)} -d ${quote(c.summary)}`
    ),
    ...node.flags.map(
      (f) => `complete -c authforge -n ${quote(`__authforge_at ${quote(node.path)}`)} -l ${quote(f.name.slice(2))} -d ${quote(f.summary)}`
    )
  ]);
  return `# fish completion for authforge
function __authforge_path
    set -l known ${known}
    set -l path ''
    set -l words (commandline -opc)
    for word in $words[2..-1]
        if string match -q -- '-*' $word
            continue
        end
        set -l candidate (string trim -- "$path $word")
        if contains -- $candidate $known
            set path $candidate
        end
    end
    echo $path
end
function __authforge_at
    test (__authforge_path) = $argv[1]
end
${lines.join("\n")}
`;
}

function powershellScript(nodes: Node[]): string {
  const quote = (text: string): string => `'${text.replace(/'/g, "''")}'`;
  const table = nodes
    .map((node) => {
      const items = [...node.children, ...node.flags].map((item) => `@(${quote(item.name)}, ${quote(item.summary)})`).join(", ");
      return `    ${quote(node.path)} = @(${items})`;
    })
    .join("\n");
  return `# PowerShell completion for authforge
Register-ArgumentCompleter -Native -CommandName authforge -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $tree = @{
${table}
  }
  $words = @($commandAst.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() })
  if ($wordToComplete -ne '' -and $words.Count -gt 0) { $words = @($words | Select-Object -SkipLast 1) }
  $path = ''
  foreach ($word in $words) {
    if ($word.StartsWith('-')) { continue }
    $candidate = ("$path $word").Trim()
    if ($tree.ContainsKey($candidate)) { $path = $candidate }
  }
  foreach ($item in $tree[$path]) {
    if ($item[0] -like "$wordToComplete*") {
      [System.Management.Automation.CompletionResult]::new($item[0], $item[0], 'ParameterValue', $item[1])
    }
  }
}
`;
}

export function completionScript(shell: string, commands: Registry = registry()): string | null {
  const nodes = completionNodes(commands);
  switch (shell.toLowerCase()) {
    case "bash":
      return bashScript(nodes);
    case "zsh":
      return zshScript(nodes);
    case "fish":
      return fishScript(nodes);
    case "powershell":
    case "pwsh":
      return powershellScript(nodes);
    default:
      return null;
  }
}

export const completion: Handler = async (ctx) => {
  const script = completionScript(ctx.arg(0));
  if (script === null) {
    throw new UsageError(`No completion script for "${ctx.arg(0)}". Use bash, zsh, fish or powershell.`, {
      commandPath: [...ctx.def.path]
    });
  }
  ctx.io.printRaw(script);
};
