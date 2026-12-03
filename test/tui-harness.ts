// A fake terminal for the interactive mode: a screen of a chosen size that
// records what is drawn, and a keyboard that can be typed on.

import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SecretBackend } from "../src/auth/store.js";
import { Io } from "../src/core/io.js";
import { Services } from "../src/core/services.js";
import { stripAnsi } from "../src/core/style.js";
import { mountTui } from "../src/tui/launch.js";
import { FakeServer, startFakeServer } from "./fake-server.js";

class Screen extends EventEmitter {
  isTTY = true;
  frames: string[] = [];
  constructor(
    public columns: number,
    public rows: number
  ) {
    super();
  }

  /** Mode switches (bracketed paste, the clipboard) that are not frames. */
  controls: string[] = [];

  write(chunk: string, done?: unknown): boolean {
    if (stripAnsi(chunk).trim() === "") {
      this.controls.push(chunk);
    } else {
      this.frames.push(chunk);
    }
    // Ink ends only once its last write is confirmed, as a real stream does.
    if (typeof done === "function") {
      queueMicrotask(done as () => void);
    }
    return true;
  }
}

class Keyboard extends EventEmitter {
  isTTY = true;
  private pending: string[] = [];

  type(data: string): void {
    this.pending.push(data);
    this.emit("readable");
    this.emit("data", data);
  }

  read(): string | null {
    return this.pending.shift() ?? null;
  }

  setEncoding(): void {}
  setRawMode(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  ref(): void {}
  unref(): void {}
}

export const KEY = {
  enter: "\r",
  esc: "\u001b",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  backspace: "\u007f",
  tab: "\t",
  ctrlC: "\u0003",
  pageDown: "\u001b[6~",
  pageUp: "\u001b[5~",
  home: "\u001b[H",
  end: "\u001b[F"
};

export interface TuiOptions {
  columns?: number;
  rows?: number;
  /** Sign in with a key that has these scopes. Omit `key` and `scopes` to start signed out. */
  scopes?: string[];
  signedOut?: boolean;
  env?: Record<string, string | undefined>;
  keychain?: SecretBackend | null;
  openBrowser?: (url: string) => Promise<boolean>;
}

export class Tui {
  readonly screen: Screen;
  readonly keyboard = new Keyboard();
  readonly opened: string[] = [];
  private sleepers: { resolve: () => void; reject: (error: unknown) => void; signal: AbortSignal | undefined }[] = [];
  private instance: ReturnType<typeof mountTui> | null = null;
  exitCode: Promise<unknown> = Promise.resolve();
  crash: unknown = null;
  key: string | null = null;

  private constructor(
    readonly server: FakeServer,
    readonly dir: string,
    private readonly options: TuiOptions
  ) {
    this.screen = new Screen(options.columns ?? 100, options.rows ?? 30);
  }

  static async create(options: TuiOptions = {}, server?: FakeServer): Promise<Tui> {
    return new Tui(server ?? (await startFakeServer()), await mkdtemp(join(tmpdir(), "authforge-tui-test-")), options);
  }

  /** Starts the interactive mode. Set the fake server up before calling this. */
  start(): this {
    const { options } = this;
    if (!options.signedOut) {
      this.key = this.server.addKey(options.scopes ? { scopes: options.scopes } : { scopes: ["*"] });
    }
    const env = {
      AUTHFORGE_API_URL: this.server.url,
      AUTHFORGE_CONFIG_DIR: this.dir,
      AUTHFORGE_KEY_STORAGE: "file",
      LANG: "en_US.UTF-8",
      NO_COLOR: "1",
      ...(this.key ? { AUTHFORGE_API_KEY: this.key } : {}),
      ...options.env
    };
    const io = new Io({
      stdout: this.screen,
      stderr: this.screen,
      stdin: this.keyboard as never,
      env,
      platform: "linux"
    });
    const services = new Services({
      io,
      env,
      platform: "linux",
      hostname: () => "test-box",
      loadKeychain: async () => options.keychain ?? null,
      openBrowser:
        options.openBrowser ??
        (async (url) => {
          this.opened.push(url);
          return true;
        }),
      // Waits (the log's polling, the pairing interval) end when the test says so.
      sleep: (_ms, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          const sleeper = { resolve, reject, signal };
          this.sleepers.push(sleeper);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        })
    });
    this.instance = mountTui(services, { debug: true });
    this.exitCode = this.instance.waitUntilExit();
    // A crash ends the app; keep the reason for the test's failure message.
    this.exitCode.catch((error: unknown) => {
      this.crash = error;
    });
    return this;
  }

  /** Lets everything that is waiting on a timer continue. */
  tick(): void {
    const waiting = this.sleepers;
    this.sleepers = [];
    for (const sleeper of waiting) {
      if (!sleeper.signal?.aborted) {
        sleeper.resolve();
      }
    }
  }

  /** The screen as a person sees it. */
  frame(): string {
    return stripAnsi(this.rawFrame());
  }

  rawFrame(): string {
    return this.screen.frames.at(-1) ?? "";
  }

  lines(): string[] {
    return this.frame().split("\n");
  }

  async press(...keys: string[]): Promise<void> {
    // A frame is drawn a moment before its key handlers are attached; no person
    // types inside that moment, so the test does not either.
    await new Promise((resolve) => setTimeout(resolve, 8));
    for (const key of keys) {
      this.keyboard.type(key);
      // A lone Esc is held back for 20 ms, in case it starts an escape sequence.
      await new Promise((resolve) => setTimeout(resolve, key === KEY.esc ? 50 : 15));
    }
  }

  /** Types text one character at a time, as a person does. */
  async type(text: string): Promise<void> {
    await this.press(...text);
  }

  async resize(columns: number, rows: number): Promise<void> {
    this.screen.columns = columns;
    this.screen.rows = rows;
    this.screen.emit("resize");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  /** Waits until the screen shows `text` (or satisfies the predicate). */
  async waitFor(expected: string | RegExp | ((frame: string) => boolean), timeoutMs = 3_000): Promise<string> {
    const matches = (frame: string): boolean =>
      typeof expected === "string" ? frame.includes(expected) : expected instanceof RegExp ? expected.test(frame) : expected(frame);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = this.frame();
      if (matches(frame)) {
        return frame;
      }
      if (this.crash) {
        throw this.crash;
      }
      if (Date.now() > deadline) {
        throw new Error(`The screen never showed ${String(expected)}. Last frame:\n${frame}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async dispose(): Promise<void> {
    this.instance?.unmount();
    await this.exitCode.catch(() => undefined);
    await this.server.close();
    await rm(this.dir, { recursive: true, force: true });
  }
}
