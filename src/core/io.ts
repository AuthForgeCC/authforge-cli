import { createStyle, type Style } from "./style.js";

export interface OutputStream {
  write(chunk: string): unknown;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

export interface InputStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

export interface IoOptions {
  stdout: OutputStream;
  stderr: OutputStream;
  stdin: InputStream;
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  json?: boolean;
  quiet?: boolean;
  noColor?: boolean;
  /** `--no-input`: never ask a question. */
  noInput?: boolean;
}

export interface Spinner {
  /** Replace the text next to the spinner. */
  update(text: string): void;
  /** Remove the spinner line. Safe to call twice. */
  stop(): void;
}

const SPINNER_FRAMES_UNICODE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_FRAMES_ASCII = ["-", "\\", "|", "/"];
const SPINNER_INTERVAL_MS = 80;
/** A request that answers this fast shows no spinner at all, so nothing flickers. */
const SPINNER_DELAY_MS = 150;

/**
 * Everything a command writes goes through here.
 *
 * Results go to stdout; progress, hints and errors go to stderr, so
 * `authforge licenses list --json | jq` always receives clean JSON. The one
 * live element (a spinner or a countdown) is owned here too: any other write
 * first removes it and then puts it back, which is why output never tears.
 */
export class Io {
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly stdin: InputStream;
  readonly env: Record<string, string | undefined>;
  readonly json: boolean;
  readonly quiet: boolean;
  readonly noInput: boolean;
  /** Style for text written to stdout. */
  readonly out: Style;
  /** Style for text written to stderr. */
  readonly err: Style;

  private live: { render: () => string; visible: boolean } | null = null;
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private cursorHidden = false;

  constructor(options: IoOptions) {
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.stdin = options.stdin;
    this.env = options.env;
    this.json = options.json === true;
    this.quiet = options.quiet === true;
    this.noInput = options.noInput === true;
    const base = { env: options.env, platform: options.platform, noColorFlag: options.noColor };
    this.out = createStyle({ ...base, isTTY: options.stdout.isTTY === true });
    this.err = createStyle({ ...base, isTTY: options.stderr.isTTY === true });
  }

  get stdoutIsTTY(): boolean {
    return this.stdout.isTTY === true;
  }

  get stderrIsTTY(): boolean {
    return this.stderr.isTTY === true;
  }

  /** True when a person can be asked a question. */
  get canPrompt(): boolean {
    return !this.noInput && this.stdin.isTTY === true && this.stderrIsTTY;
  }

  /** Width to lay tables out for. */
  get columns(): number {
    const fromStream = this.stdout.columns;
    if (typeof fromStream === "number" && fromStream > 0) {
      return fromStream;
    }
    const fromEnv = Number(this.env.COLUMNS);
    return Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : 80;
  }

  /** A line of result text on stdout. */
  print(text = ""): void {
    this.withLiveCleared(() => this.stdout.write(`${text}\n`));
  }

  /** Raw text on stdout, no newline added (file contents, completion scripts). */
  printRaw(text: string): void {
    this.withLiveCleared(() => this.stdout.write(text));
  }

  /** One JSON document on stdout. */
  printJson(value: unknown): void {
    this.print(JSON.stringify(value, null, 2));
  }

  /** One compact JSON document per line, for streams (`logs tail --json`). */
  printJsonLine(value: unknown): void {
    this.print(JSON.stringify(value));
  }

  /** Extra information on stderr. Dropped by `--quiet`. */
  note(text = ""): void {
    if (this.quiet) {
      return;
    }
    this.withLiveCleared(() => this.stderr.write(`${text}\n`));
  }

  /** A warning on stderr. Shown even with `--quiet`. */
  warn(text: string): void {
    this.withLiveCleared(() =>
      this.stderr.write(`${this.err.yellow(this.err.sym.warning)} ${text}\n`)
    );
  }

  /** A line on stderr that `--quiet` does not drop (errors, prompts). */
  error(text: string): void {
    this.withLiveCleared(() => this.stderr.write(`${text}\n`));
  }

  /**
   * Shows a spinner on stderr while something is in flight. Does nothing when
   * stderr is not a terminal, so logs and CI output stay free of control codes.
   */
  spinner(text: string): Spinner {
    return this.startLive((frame) => `${this.err.accent(frame)} ${text}`, text);
  }

  /**
   * A live line whose text the caller recomputes on every frame (a countdown).
   * The callback receives the current spinner frame.
   */
  liveLine(render: (frame: string) => string): Spinner {
    return this.startLive(render, null);
  }

  /** Runs `work` under a spinner and always removes the spinner afterwards. */
  async task<T>(text: string, work: (spinner: Spinner) => Promise<T>): Promise<T> {
    const spinner = this.spinner(text);
    try {
      return await work(spinner);
    } finally {
      spinner.stop();
    }
  }

  /** Restores the terminal. Called on every way out, including Ctrl+C. */
  cleanup(): void {
    this.stopLive();
  }

  private startLive(render: (frame: string) => string, initialText: string | null): Spinner {
    this.stopLive();
    if (!this.stderrIsTTY || this.quiet) {
      return { update: () => undefined, stop: () => undefined };
    }
    const frames = this.err.unicode ? SPINNER_FRAMES_UNICODE : SPINNER_FRAMES_ASCII;
    let text = initialText;
    let frame = 0;
    const startedAt = Date.now();
    const live = {
      visible: false,
      render: () => {
        const glyph = frames[frame % frames.length] ?? "";
        return text === null ? render(glyph) : `${this.err.accent(glyph)} ${text}`;
      }
    };
    this.live = live;
    const draw = (): void => {
      if (this.live !== live) {
        return;
      }
      if (!live.visible && Date.now() - startedAt < SPINNER_DELAY_MS) {
        return;
      }
      if (!this.cursorHidden) {
        this.stderr.write("\u001b[?25l");
        this.cursorHidden = true;
      }
      live.visible = true;
      this.stderr.write(`\r\u001b[2K${this.fitToLine(live.render())}`);
    };
    this.liveTimer = setInterval(() => {
      frame += 1;
      draw();
    }, SPINNER_INTERVAL_MS);
    // A spinner must never keep the process alive on its own.
    this.liveTimer.unref?.();
    return {
      update: (next) => {
        text = next;
        if (live.visible) {
          draw();
        }
      },
      stop: () => {
        if (this.live === live) {
          this.stopLive();
        }
      }
    };
  }

  private stopLive(): void {
    if (this.liveTimer !== null) {
      clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
    if (this.live?.visible) {
      this.stderr.write("\r\u001b[2K");
    }
    this.live = null;
    if (this.cursorHidden) {
      this.stderr.write("\u001b[?25h");
      this.cursorHidden = false;
    }
  }

  private withLiveCleared(write: () => void): void {
    const live = this.live;
    if (live?.visible) {
      this.stderr.write("\r\u001b[2K");
    }
    write();
    if (live?.visible && this.live === live) {
      this.stderr.write(this.fitToLine(live.render()));
    }
  }

  /** A live line that wrapped could not be erased with one "clear line". */
  private fitToLine(text: string): string {
    const columns = this.stderr.columns;
    if (typeof columns !== "number" || columns <= 0) {
      return text;
    }
    // Cheap and safe: cut on the visible text only when it is plainly too long.
    // eslint-disable-next-line no-control-regex
    const visible = text.replace(/\u001b\[[0-9;]*m/g, "");
    if (visible.length < columns) {
      return text;
    }
    return visible.slice(0, Math.max(0, columns - 1));
  }
}
