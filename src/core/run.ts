import { ApiError } from "../api/client.js";
import type { SecretBackend } from "../auth/store.js";
import { registry } from "../commands/index.js";
import { checkArgs, Flags, parseFlags, suggest } from "./args.js";
import { CommandContext, type Command } from "./command.js";
import { CancelledError, CliError, Exit, InterruptedError, isAbortError, UsageError } from "./errors.js";
import { renderCommandHelp, renderGroupHelp, renderRootHelp } from "./help.js";
import { Io, type InputStream, type OutputStream } from "./io.js";
import { Services, VERSION, type Env } from "./services.js";

export interface RunOptions {
  argv: readonly string[];
  env: Env;
  stdout: OutputStream;
  stderr: OutputStream;
  stdin: InputStream;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => Date;
  loadKeychain?: (platform: NodeJS.Platform) => Promise<SecretBackend | null>;
  openBrowser?: (url: string) => Promise<boolean>;
  hostname?: () => string;
  /** Starts the interactive mode. Injected so tests need no terminal. */
  launchTui?: (services: Services) => Promise<number>;
}

/** Flags that shape how even an error is printed, read before strict parsing. */
function peek(argv: readonly string[], long: string, short?: string): boolean {
  for (const token of argv) {
    if (token === "--") {
      return false;
    }
    if (token === `--${long}` || (short !== undefined && /^-[a-zA-Z]+$/.test(token) && token.includes(short))) {
      return true;
    }
  }
  return false;
}

function printLines(io: Io, lines: readonly string[]): void {
  for (const line of lines) {
    io.print(line);
  }
}

/** Shows an error the way the mode asks: a sentence and a hint, or JSON. */
export function reportError(io: Io, error: unknown): number {
  io.cleanup();
  if (error instanceof CancelledError) {
    io.error(error.message);
    return error.exitCode;
  }
  if (error instanceof InterruptedError || isAbortError(error)) {
    return Exit.interrupted;
  }
  const cli =
    error instanceof CliError
      ? error
      : new CliError({
          code: "unexpected",
          message: error instanceof Error ? error.message : String(error),
          hint: "This looks like a bug in the CLI. Please report it: https://github.com/AuthForgeCC/authforge-cli/issues",
          cause: error
        });

  if (io.json) {
    io.error(
      JSON.stringify({
        error: {
          code: cli.code,
          message: cli.message,
          ...(cli.hint ? { hint: cli.hint } : {}),
          ...(cli.status ? { status: cli.status } : {})
        }
      })
    );
    return cli.exitCode;
  }

  const style = io.err;
  io.error(`${style.red(style.sym.cross)} ${cli.message}`);
  if (cli.hint) {
    for (const line of cli.hint.split("\n")) {
      io.error(`  ${style.dim(line)}`);
    }
  }
  if (cli instanceof UsageError) {
    const path = cli.commandPath && cli.commandPath.length > 0 ? ` ${cli.commandPath.join(" ")}` : "";
    io.error(`  ${style.dim(`See \`authforge${path} --help\`.`)}`);
  }
  if (!(error instanceof CliError) && io.env.AUTHFORGE_DEBUG && error instanceof Error && error.stack) {
    io.error(style.dim(error.stack));
  }
  return cli.exitCode;
}

/** Runs one invocation of the CLI and returns its exit code. Never throws. */
export async function run(options: RunOptions): Promise<number> {
  const argv = [...options.argv];
  const io = new Io({
    stdout: options.stdout,
    stderr: options.stderr,
    stdin: options.stdin,
    env: options.env,
    platform: options.platform,
    json: peek(argv, "json"),
    quiet: peek(argv, "quiet", "q"),
    noColor: peek(argv, "no-color"),
    noInput: peek(argv, "no-input")
  });

  try {
    return await dispatch(argv, io, options);
  } catch (error) {
    return reportError(io, error);
  } finally {
    io.cleanup();
  }
}

async function dispatch(argv: string[], io: Io, options: RunOptions): Promise<number> {
  const commands = registry();
  let resolved = commands.resolve(argv);

  // `authforge help licenses create` is `authforge licenses create --help`.
  if (resolved.path[0] === "help") {
    const words = resolved.rest.filter((token) => !token.startsWith("-"));
    resolved = commands.resolve([...words, "--help"]);
  }

  const wantsHelp = peek(resolved.rest, "help", "h");
  const { path, command } = resolved;

  if (!command) {
    if (resolved.unknownWord !== null) {
      const siblings = commands.childrenOf(path).map((child) => child.name);
      const guess = suggest(resolved.unknownWord, siblings);
      const where = path.length > 0 ? `authforge ${path.join(" ")}` : "authforge";
      throw new UsageError(`\`${where}\` has no command "${resolved.unknownWord}".`, {
        commandPath: path,
        ...(guess ? { hint: `Did you mean \`${where} ${guess}\`?` } : {})
      });
    }
    if (path.length > 0) {
      printLines(io, renderGroupHelp(commands, path, io.out, io.columns));
      return Exit.ok;
    }
    if (peek(argv, "version", "v") && !wantsHelp) {
      io.print(VERSION);
      return Exit.ok;
    }
    // Check the flags even when there is no command: `authforge --jsno` is a typo.
    const { flags } = parseFlags(resolved.rest, {}, []);
    const interactive = io.stdoutIsTTY && io.stdin.isTTY === true;
    if (wantsHelp || !interactive || flags.json === true) {
      printLines(io, renderRootHelp(commands, io.out, io.columns, VERSION));
      return Exit.ok;
    }
    const services = createServices(io, options, new Flags(flags));
    const launch = options.launchTui ?? (await import("../tui/launch.js")).launchTui;
    return launch(services);
  }

  if (wantsHelp) {
    printLines(io, renderCommandHelp(command, io.out, io.columns));
    return Exit.ok;
  }

  const parsed = parseFlags(resolved.rest, command.flags ?? {}, command.path);
  checkArgs(command, parsed.args);
  const flags = new Flags(parsed.flags);
  const services = createServices(io, options, flags);
  const handler = await command.load();
  try {
    await handler(new CommandContext({ services, def: command as Command, args: parsed.args, flags }));
  } catch (error) {
    if (error instanceof ApiError) {
      throw await services.explain(error, command.scopes ?? []);
    }
    throw error;
  }
  return Exit.ok;
}

function createServices(io: Io, options: RunOptions, flags: Flags): Services {
  return new Services({
    io,
    env: options.env,
    platform: options.platform,
    wait: flags.bool("wait"),
    debug: flags.bool("debug"),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.loadKeychain ? { loadKeychain: options.loadKeychain } : {}),
    ...(options.openBrowser ? { openBrowser: options.openBrowser } : {}),
    ...(options.hostname ? { hostname: options.hostname } : {})
  });
}
