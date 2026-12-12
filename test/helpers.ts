import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SecretBackend } from "../src/auth/store.js";
import type { InputStream } from "../src/core/io.js";
import { run, type RunOptions } from "../src/core/run.js";
import { stripAnsi } from "../src/core/style.js";
import { FakeServer, startFakeServer } from "./fake-server.js";

export class Capture {
  readonly chunks: string[] = [];
  isTTY: boolean;
  columns: number;
  rows = 30;

  constructor(isTTY = false, columns = 100) {
    this.isTTY = isTTY;
    this.columns = columns;
  }

  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }

  /** Everything written, colour codes included. */
  get raw(): string {
    return this.chunks.join("");
  }

  /** Everything written, as a person reads it. */
  get text(): string {
    return stripAnsi(this.raw);
  }

  // Enough of a stream for readline to write its prompt to.
  on(): this {
    return this;
  }
  once(): this {
    return this;
  }
  off(): this {
    return this;
  }
  removeListener(): this {
    return this;
  }
  emit(): boolean {
    return true;
  }
  end(): void {}
}

export function fakeStdin(options: { tty?: boolean; text?: string } = {}): InputStream & PassThrough {
  const stream = new PassThrough() as PassThrough & InputStream;
  stream.isTTY = options.tty === true;
  stream.setRawMode = () => stream;
  if (options.text !== undefined) {
    stream.end(options.text);
  } else if (!options.tty) {
    stream.end();
  }
  return stream;
}

/** A credential store kept in memory, standing in for the OS one. */
export function memoryKeychain(overrides: Partial<SecretBackend> = {}): SecretBackend & { value: string | null } {
  const backend: SecretBackend & { value: string | null } = {
    kind: "keychain",
    label: "Windows Credential Manager",
    value: null,
    async get(): Promise<string | null> {
      return backend.value;
    },
    async set(_account: string, secret: string): Promise<void> {
      backend.value = secret;
    },
    async delete(): Promise<void> {
      backend.value = null;
    },
    ...overrides
  };
  return backend;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout with colour codes left in. */
  rawStdout: string;
  rawStderr: string;
  /** stdout parsed as JSON. Throws when it is not JSON. */
  json<T = any>(): T;
}

export interface CliRunOptions {
  env?: Record<string, string | undefined>;
  /** Run as if in a terminal: stdout, stderr and stdin are TTYs. */
  tty?: boolean;
  columns?: number;
  /** Text piped to stdin, or typed when `tty` is set. */
  stdin?: string;
  keychain?: SecretBackend | null;
  platform?: NodeJS.Platform;
  now?: () => Date;
  signal?: AbortSignal;
  sleep?: RunOptions["sleep"];
  openBrowser?: RunOptions["openBrowser"];
  launchTui?: RunOptions["launchTui"];
  /** The fetch every request goes through: how a test stands in for a host that is not AuthForge. */
  fetch?: typeof fetch;
}

/**
 * One fake AuthForge and one settings folder, shared by the commands a test
 * runs. Commands run in-process through `run()`, exactly as the binary calls it.
 */
export class Sandbox {
  private constructor(
    readonly server: FakeServer,
    readonly dir: string
  ) {}

  static async create(): Promise<Sandbox> {
    return new Sandbox(await startFakeServer(), await mkdtemp(join(tmpdir(), "authforge-cli-test-")));
  }

  async dispose(): Promise<void> {
    await this.server.close();
    await rm(this.dir, { recursive: true, force: true });
  }

  env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      AUTHFORGE_API_URL: this.server.url,
      AUTHFORGE_CONFIG_DIR: this.dir,
      AUTHFORGE_KEY_STORAGE: "file",
      ...extra
    };
  }

  async cli(args: string[], options: CliRunOptions = {}): Promise<CliResult> {
    const tty = options.tty === true;
    const stdout = new Capture(tty, options.columns ?? 100);
    const stderr = new Capture(tty, options.columns ?? 100);
    const stdin = fakeStdin({ tty, ...(options.stdin !== undefined && !tty ? { text: options.stdin } : {}) });
    if (tty && options.stdin !== undefined) {
      // Typed after the prompt is up.
      setTimeout(() => stdin.write(options.stdin as string), 20);
    }
    const code = await run({
      argv: args,
      env: this.env(options.env),
      stdout,
      stderr,
      stdin,
      platform: options.platform ?? "linux",
      sleep: options.sleep ?? (async () => undefined),
      hostname: () => "test-box",
      openBrowser: options.openBrowser ?? (async () => false),
      loadKeychain: async () => options.keychain ?? null,
      ...(options.now ? { now: options.now } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.launchTui ? { launchTui: options.launchTui } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {})
    });
    stdin.destroy();
    return {
      code,
      stdout: stdout.text,
      stderr: stderr.text,
      rawStdout: stdout.raw,
      rawStderr: stderr.raw,
      json: () => JSON.parse(stdout.text)
    };
  }

  /** Runs with a key from the environment, as CI does. */
  async withKey(key: string, args: string[], options: CliRunOptions = {}): Promise<CliResult> {
    return this.cli(args, { ...options, env: { AUTHFORGE_API_KEY: key, ...options.env } });
  }
}
