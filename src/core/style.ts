// Colour and symbols for the plain (non-interactive) output. The interactive
// mode gets its colours from Ink, but reads the same palette and symbol set so
// both look alike.

export type ColorLevel = 0 | 1 | 3;

export interface Symbols {
  tick: string;
  cross: string;
  bullet: string;
  hollow: string;
  pointer: string;
  ellipsis: string;
  dash: string;
  line: string;
  vertical: string;
  arrow: string;
  warning: string;
  info: string;
  times: string;
  middot: string;
  enter: string;
  up: string;
  down: string;
}

const UNICODE: Symbols = {
  tick: "✓",
  cross: "✗",
  bullet: "●",
  hollow: "○",
  pointer: "❯",
  ellipsis: "…",
  dash: "—",
  line: "─",
  vertical: "│",
  arrow: "→",
  warning: "!",
  info: "›",
  times: "×",
  middot: "·",
  enter: "⏎",
  up: "↑",
  down: "↓"
};

const ASCII: Symbols = {
  tick: "ok",
  cross: "x",
  bullet: "*",
  hollow: "o",
  pointer: ">",
  ellipsis: "...",
  dash: "-",
  line: "-",
  vertical: "|",
  arrow: "->",
  warning: "!",
  info: ">",
  times: "x",
  middot: "-",
  enter: "enter",
  up: "up",
  down: "down"
};

export interface Style {
  level: ColorLevel;
  unicode: boolean;
  sym: Symbols;
  bold(text: string): string;
  dim(text: string): string;
  underline(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
  magenta(text: string): string;
  /** The AuthForge green: exact on truecolor terminals, plain green elsewhere. */
  accent(text: string): string;
}

type Env = Record<string, string | undefined>;

export interface StyleInput {
  env: Env;
  isTTY: boolean;
  platform?: NodeJS.Platform;
  /** `--no-color` was passed. */
  noColorFlag?: boolean;
}

export function detectColorLevel({ env, isTTY, noColorFlag }: StyleInput): ColorLevel {
  if (noColorFlag) {
    return 0;
  }
  // https://no-color.org: any non-empty value turns colour off.
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return 0;
  }
  const force = env.FORCE_COLOR;
  if (force !== undefined) {
    if (force === "0" || force === "false") {
      return 0;
    }
    return force === "3" ? 3 : 1;
  }
  if (!isTTY || env.TERM === "dumb") {
    return 0;
  }
  if (
    env.COLORTERM === "truecolor" ||
    env.COLORTERM === "24bit" ||
    env.WT_SESSION !== undefined ||
    env.TERM_PROGRAM === "vscode" ||
    env.TERM_PROGRAM === "iTerm.app"
  ) {
    return 3;
  }
  return 1;
}

/**
 * Whether box-drawing characters and symbols such as "✓" will show properly.
 *
 * Piped output on Windows is decoded with the console's legacy code page by
 * PowerShell unless the user changed it, so anything not going to a terminal
 * there stays ASCII. The old console host with a raster font cannot draw the
 * symbols either; Windows Terminal, VS Code and the other modern terminals
 * announce themselves in the environment.
 */
export function detectUnicode({ env, isTTY, platform = process.platform }: StyleInput): boolean {
  if (env.AUTHFORGE_ASCII !== undefined && env.AUTHFORGE_ASCII !== "" && env.AUTHFORGE_ASCII !== "0") {
    return false;
  }
  if (platform === "win32") {
    if (!isTTY) {
      return false;
    }
    return (
      env.WT_SESSION !== undefined ||
      env.TERM_PROGRAM !== undefined ||
      env.TERM !== undefined ||
      env.ConEmuANSI === "ON" ||
      env.ALACRITTY_WINDOW_ID !== undefined ||
      env.WEZTERM_PANE !== undefined
    );
  }
  if (env.TERM === "linux" || env.TERM === "dumb") {
    return false;
  }
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (locale === "") {
    // macOS terminals are UTF-8 even when no locale is exported.
    return platform === "darwin" || isTTY;
  }
  return /utf-?8/i.test(locale);
}

function wrap(open: string, close: string): (text: string) => string {
  return (text) => (text === "" ? "" : `\u001b[${open}m${text}\u001b[${close}m`);
}

const plain = (text: string): string => text;

export function createStyle(input: StyleInput): Style {
  const level = detectColorLevel(input);
  const unicode = detectUnicode(input);
  const sym = unicode ? UNICODE : ASCII;
  if (level === 0) {
    return {
      level,
      unicode,
      sym,
      bold: plain,
      dim: plain,
      underline: plain,
      red: plain,
      green: plain,
      yellow: plain,
      cyan: plain,
      magenta: plain,
      accent: plain
    };
  }
  return {
    level,
    unicode,
    sym,
    bold: wrap("1", "22"),
    dim: wrap("2", "22"),
    underline: wrap("4", "24"),
    red: wrap("31", "39"),
    green: wrap("32", "39"),
    yellow: wrap("33", "39"),
    cyan: wrap("36", "39"),
    magenta: wrap("35", "39"),
    accent: level === 3 ? wrap("38;2;92;184;138", "39") : wrap("32", "39")
  };
}

/** The brand green as Ink wants it. */
export const ACCENT_HEX = "#5cb88a";

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * Text from the server (app names, labels, log details) goes to a terminal, so
 * control characters in it are removed: an app named with an escape sequence
 * must not be able to move the cursor or recolour the screen.
 */
export function sanitize(text: string): string {
  return stripAnsi(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/** As `sanitize`, and on one line: for table cells. */
export function sanitizeInline(text: string): string {
  return sanitize(text).replace(/[\r\n\t]+/g, " ");
}
