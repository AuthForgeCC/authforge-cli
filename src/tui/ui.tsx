// What every screen of the interactive mode is built from: the shared state
// (`Ui`), the frame around a screen, the dialogs, and the hooks for keys and
// for loading data.

import { Box, Text, useInput, usePaste } from "ink";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Api } from "../api/endpoints.js";
import type { AccountSummary, Webhook } from "../api/types.js";
import { missingScopes } from "../core/api-errors.js";
import type { CliError } from "../core/errors.js";
import type { Services, Session } from "../core/services.js";
import { sanitizeInline } from "../core/style.js";
import { formatNumber, relativeTime } from "../core/time.js";
import { padEnd, truncate, width, wrapText } from "../core/width.js";
import { drawInput, editText, insertText, moveIndex, scrollTop, spread, type EditState } from "./text.js";
import type { Theme } from "./theme.js";

export interface AppTarget {
  appId: string;
  name: string;
}

export type Screen =
  | { name: "apps" }
  | { name: "licenses"; app: AppTarget }
  | { name: "license"; app: AppTarget | null; licenseKey: string }
  | { name: "new-license"; app: AppTarget }
  | { name: "logs"; app: AppTarget }
  | { name: "webhooks"; app: AppTarget }
  | { name: "deliveries"; app: AppTarget; webhook: Webhook }
  | { name: "account" }
  | { name: "signin"; reason?: string };

/** The key in use and what the server says about it. */
export interface KeyState {
  apiKey: string;
  source: Session["source"];
  storageLabel: string;
  prefix: string | null;
  name: string | null;
  scopes: string[];
  expiresAt: string | null;
  email: string | null;
}

export interface Hint {
  /** As shown: `n`, `⏎`, `↑↓`. */
  keys: string;
  /** Two or three words for the footer. */
  label: string;
  /** A fuller sentence for the help overlay; defaults to the label. */
  help?: string;
  /** Scopes the action needs; dimmed in the footer when the key lacks one. */
  needs?: readonly string[];
  /** In the help overlay only. */
  quiet?: boolean;
}

export type ToastKind = "ok" | "error" | "info";

export interface ChecklistItem {
  label: string;
  hint?: string;
  checked: boolean;
}

export type Modal =
  | {
      kind: "confirm";
      title: string;
      body: string[];
      danger: boolean;
      /** When set, this text must be typed instead of pressing y. */
      expect?: string;
      resolve: (ok: boolean) => void;
    }
  | {
      kind: "prompt";
      title: string;
      body: string[];
      initial: string;
      placeholder: string;
      validate: (value: string) => string | null;
      resolve: (value: string | null) => void;
    }
  | { kind: "checklist"; title: string; body: string[]; items: ChecklistItem[]; resolve: (picked: number[] | null) => void }
  | { kind: "info"; title: string; lines: string[]; copy?: { text: string; what: string }; resolve: () => void };

export interface Ui {
  services: Services;
  theme: Theme;
  columns: number;
  rows: number;
  /** The cells a screen may draw in, under the header and above the footer. */
  bodyWidth: number;
  bodyHeight: number;
  key: KeyState;
  account: AccountSummary | null;
  api: Api;
  now: () => Date;
  modal: Modal | null;
  toast: { text: string; kind: ToastKind } | null;
  busy: string | null;
  /** Data kept between visits to a screen, so going back is instant. */
  cache: Map<string, unknown>;
  /** Selections and filters kept between visits. */
  memory: Map<string, unknown>;

  can(...scopes: string[]): boolean;
  /** As `can`, and tells the user which scope is missing when it answers false. */
  need(...scopes: string[]): boolean;
  push(screen: Screen): void;
  pop(): void;
  replace(screen: Screen): void;
  quit(): void;
  notify(text: string, kind?: ToastKind): void;
  confirm(options: { title: string; body?: string[]; danger?: boolean; expect?: string }): Promise<boolean>;
  prompt(options: {
    title: string;
    body?: string[];
    initial?: string;
    placeholder?: string;
    validate?: (value: string) => string | null;
  }): Promise<string | null>;
  checklist(options: { title: string; body?: string[]; items: ChecklistItem[] }): Promise<number[] | null>;
  info(options: { title: string; lines: string[]; copy?: { text: string; what: string } }): Promise<void>;
  showHelp(title: string, hints: readonly Hint[]): void;
  /**
   * Runs one action against the API with a spinner in the status line. Resolves
   * undefined when the key lacks a scope or the request fails; the user has
   * been told either way.
   */
  run<T>(
    label: string,
    work: (api: Api, signal: AbortSignal) => Promise<T>,
    options?: { needs?: readonly string[]; done?: string | ((result: T) => string) }
  ): Promise<T | undefined>;
  /** An error as the user should read it. */
  explain(error: unknown, needs?: readonly string[]): CliError;
  /** True when the error means the key no longer works; the sign-in screen has taken over. */
  authFailed(error: CliError): boolean;
  copy(text: string, what: string): void;
  /** Reads the key again (after signing in) and starts over at the apps. */
  restart(): void;
  refreshAccount(): void;
}

export const UiContext = createContext<Ui | null>(null);

export function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) {
    throw new Error("No interactive session");
  }
  return ui;
}

// --- hooks ---------------------------------------------------------------------

export interface InputKey {
  upArrow: boolean;
  downArrow: boolean;
  leftArrow: boolean;
  rightArrow: boolean;
  pageUp: boolean;
  pageDown: boolean;
  home: boolean;
  end: boolean;
  return: boolean;
  escape: boolean;
  ctrl: boolean;
  shift: boolean;
  tab: boolean;
  backspace: boolean;
  delete: boolean;
  meta: boolean;
}

/**
 * The keys of a screen. The handler answers true when it used the key; what it
 * leaves alone falls through to the keys every screen shares: `?` help, `a`
 * account, `q` quit, and esc or backspace to go back.
 */
export function useScreenKeys(
  title: string,
  hints: readonly Hint[],
  handler: (input: string, key: InputKey) => boolean | void,
  options: { typing?: boolean; back?: boolean } = {}
): void {
  const ui = useUi();
  useInput(
    (typed, key) => {
      if (key.ctrl && typed === "c") {
        return;
      }
      // A held key can arrive as "jjj" in one read: that is one press, not text.
      const chars = [...typed];
      const input = !options.typing && chars.length > 1 && chars.every((char) => char === chars[0]) ? (chars[0] as string) : typed;
      if (handler(input, key) === true || options.typing) {
        return;
      }
      if (input === "?") {
        ui.showHelp(title, hints);
      } else if (input === "q") {
        ui.quit();
      } else if (input === "a") {
        ui.push({ name: "account" });
      } else if ((key.escape || key.backspace || key.leftArrow) && options.back !== false) {
        ui.pop();
      }
    },
    { isActive: ui.modal === null }
  );
}

/** Up, down, page, home and end for a list. Answers the new index, or null for other keys. */
export function listKey(input: string, key: InputKey, index: number, count: number, page: number): number | null {
  if (key.upArrow || input === "k") {
    return moveIndex(index, -1, count);
  }
  if (key.downArrow || input === "j") {
    return moveIndex(index, 1, count);
  }
  if (key.pageUp) {
    return moveIndex(index, -Math.max(1, page - 1), count);
  }
  if (key.pageDown) {
    return moveIndex(index, Math.max(1, page - 1), count);
  }
  if (key.home || input === "g") {
    return 0;
  }
  if (key.end || input === "G") {
    return Math.max(0, count - 1);
  }
  return null;
}

/** State that survives leaving the screen and coming back. */
export function useMemory<T>(name: string, initial: T): [T, (next: T) => void] {
  const ui = useUi();
  const [value, setValue] = useState<T>(() => (ui.memory.has(name) ? (ui.memory.get(name) as T) : initial));
  return [
    value,
    (next) => {
      ui.memory.set(name, next);
      setValue(next);
    }
  ];
}

export interface Loaded<T> {
  data: T | undefined;
  error: CliError | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Loads something for a screen. What was loaded last time shows at once while
 * the fresh copy is fetched; leaving the screen cancels the request.
 */
export function useLoad<T>(
  cacheKey: string,
  fetcher: (api: Api, signal: AbortSignal) => Promise<T>,
  options: { needs?: readonly string[]; enabled?: boolean } = {}
): Loaded<T> {
  const ui = useUi();
  const latest = useRef({ ui, fetcher, needs: options.needs ?? [] });
  latest.current = { ui, fetcher, needs: options.needs ?? [] };
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; data: T | undefined; error: CliError | null; loading: boolean }>(
    () => ({ key: cacheKey, data: ui.cache.get(cacheKey) as T | undefined, error: null, loading: options.enabled !== false })
  );
  const enabled = options.enabled !== false;

  useEffect(() => {
    const current = latest.current;
    if (!enabled) {
      setState({ key: cacheKey, data: current.ui.cache.get(cacheKey) as T | undefined, error: null, loading: false });
      return;
    }
    const controller = new AbortController();
    setState({ key: cacheKey, data: current.ui.cache.get(cacheKey) as T | undefined, error: null, loading: true });
    const missing = missingScopes(current.needs, current.ui.key.scopes);
    const work =
      missing.length > 0
        ? Promise.reject(current.ui.explain(scopeRefusal(), current.needs))
        : current.fetcher(current.ui.api, controller.signal);
    work.then(
      (data) => {
        if (!controller.signal.aborted) {
          latest.current.ui.cache.set(cacheKey, data);
          setState({ key: cacheKey, data, error: null, loading: false });
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        const explained = latest.current.ui.explain(error, latest.current.needs);
        if (!latest.current.ui.authFailed(explained)) {
          setState((before) => ({ key: cacheKey, data: before.key === cacheKey ? before.data : undefined, error: explained, loading: false }));
        }
      }
    );
    return () => controller.abort();
  }, [cacheKey, tick, enabled]);

  // The state of another cache key is not this one's: show the cache instead.
  const fresh = state.key === cacheKey;
  return {
    data: fresh ? state.data : (ui.cache.get(cacheKey) as T | undefined),
    error: fresh ? state.error : null,
    loading: fresh ? state.loading : enabled,
    reload: () => setTick((n) => n + 1)
  };
}

/** A stand-in for the API's own refusal, so the wording is the same either way. */
export function scopeRefusal(): Error {
  return Object.assign(new Error("insufficient_scope"), { scopeRefusal: true });
}

/** `value` once it has stopped changing for `ms`: for work that follows the selection. */
export function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

const SPINNER_UNICODE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_ASCII = ["-", "\\", "|", "/"];

/** The current spinner glyph while `active`, redrawn about twelve times a second. */
export function useSpinner(active: boolean): string {
  const ui = useUi();
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!active) {
      return;
    }
    const timer = setInterval(() => setFrame((n) => n + 1), 80);
    return () => clearInterval(timer);
  }, [active]);
  const frames = ui.theme.unicode ? SPINNER_UNICODE : SPINNER_ASCII;
  return frames[frame % frames.length] ?? "";
}

// --- drawing -------------------------------------------------------------------

/** Lines of text in a box of exactly `width` by `height` cells. */
export function Lines(props: { lines: readonly string[]; width: number; height: number }): ReactNode {
  const { lines, width: boxWidth, height } = props;
  return (
    <Box flexDirection="column" width={boxWidth} height={height} overflow="hidden" flexShrink={0}>
      {lines.slice(0, Math.max(0, height)).map((line, index) => (
        <Text key={index} wrap="truncate-end">
          {line === "" ? " " : line}
        </Text>
      ))}
    </Box>
  );
}

/** What a screen shows instead of its content while loading, or when loading failed. */
export function statusLines(ui: Ui, loaded: { error: CliError | null; loading: boolean }, what: string): string[] | null {
  const { theme } = ui;
  if (loaded.error) {
    return [
      "",
      `  ${theme.red(theme.sym.cross)} ${loaded.error.message}`,
      ...(loaded.error.hint ? wrapText(loaded.error.hint, Math.max(20, ui.bodyWidth - 6)).map((line) => `    ${theme.dim(line)}`) : []),
      "",
      `    ${theme.dim("Press r to try again.")}`
    ];
  }
  if (loaded.loading) {
    return ["", `  ${theme.dim(`Loading ${what}${theme.sym.ellipsis}`)}`];
  }
  return null;
}

function headerRight(ui: Ui, room: number): string {
  const { theme, key, account } = ui;
  const parts: string[] = [];
  if (key.email) {
    parts.push(sanitizeInline(key.email));
  }
  if (account) {
    parts.push(`${formatNumber(account.creditBalance)} credits`);
  }
  if (key.expiresAt) {
    const left = Date.parse(key.expiresAt) - ui.now().getTime();
    const text = `key expires ${relativeTime(key.expiresAt, ui.now())}`;
    parts.push(left < 7 * 86_400_000 ? theme.yellow(text) : text);
  }
  // Drop from the left (the email first) until it fits.
  while (parts.length > 0 && width(parts.join("   ")) > room) {
    parts.shift();
  }
  return parts.map((part) => (part.includes("\u001b") ? part : theme.dim(part))).join(theme.dim(` ${theme.sym.middot} `));
}

/** Key names as this terminal can draw them. */
export function keyLabel(theme: Theme, keys: string): string {
  return theme.unicode ? keys : keys.replace("↑↓", "up/down").replace("⏎", "enter").replace("←", "left").replace("→", "right");
}

function footerLine(ui: Ui, hints: readonly Hint[], help: boolean): string {
  const { theme } = ui;
  const always = help ? `${theme.bold("?")} ${theme.dim("help")}` : "";
  const parts: string[] = [];
  let used = width(always);
  for (const hint of hints) {
    if (hint.quiet) {
      continue;
    }
    const allowed = ui.can(...(hint.needs ?? []));
    const keys = keyLabel(theme, hint.keys);
    const text = allowed ? `${theme.bold(keys)} ${theme.dim(hint.label)}` : theme.dim(`${keys} ${hint.label}`);
    if (used + width(text) + 3 > ui.columns - 2) {
      break;
    }
    parts.push(text);
    used += width(text) + 3;
  }
  return ` ${[...parts, ...(always ? [always] : [])].join("   ")}`;
}

/**
 * The frame around every screen: where you are and who you are on top, the
 * screen's content, then one line of status and one of keys.
 */
export function Frame(props: {
  crumbs: readonly string[];
  hints: readonly Hint[];
  /** Left of the status line: counts, the filter in force. */
  status?: string;
  /** False where `?` does nothing: before a screen is open. */
  help?: boolean;
  children: ReactNode;
}): ReactNode {
  const ui = useUi();
  const { theme, columns, rows } = ui;
  const spinner = useSpinner(ui.busy !== null);

  if (columns < 40 || rows < 10) {
    return <Lines lines={["", " Make the window a little larger."]} width={columns} height={rows} />;
  }

  const trail = [theme.bold(theme.accent("AuthForge")), ...props.crumbs.map((crumb, index) =>
    index === props.crumbs.length - 1 ? theme.bold(crumb) : crumb
  )].join(theme.dim(` ${theme.sym.info} `));
  const left = ` ${trail}`;
  const header = spread(truncateStyled(left, columns - 1), headerRight(ui, columns - width(left) - 4), columns - 1);

  let status: string;
  if (ui.toast) {
    const mark =
      ui.toast.kind === "ok"
        ? theme.green(theme.sym.tick)
        : ui.toast.kind === "error"
          ? theme.red(theme.sym.cross)
          : theme.accent(theme.sym.info);
    status = ` ${mark} ${ui.toast.text}`;
  } else if (ui.busy !== null) {
    status = ` ${theme.accent(spinner)} ${ui.busy}${theme.sym.ellipsis}`;
  } else {
    status = props.status ? ` ${theme.dim(props.status)}` : "";
  }

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      <Lines lines={[header, theme.rule(columns)]} width={columns} height={2} />
      <Box width={columns} height={ui.bodyHeight} overflow="hidden" flexShrink={0}>
        {ui.modal ? <ModalView modal={ui.modal} /> : props.children}
      </Box>
      <Lines lines={[status, ui.modal ? "" : footerLine(ui, props.hints, props.help !== false)]} width={columns} height={2} />
    </Box>
  );
}

/** Cuts styled text to a width. Only used where the text is known to end plain. */
function truncateStyled(text: string, max: number): string {
  return width(text) <= max ? text : text.slice(0, Math.max(0, text.length - (width(text) - max)));
}

// --- dialogs -------------------------------------------------------------------

function ModalFrame(props: { title: string; danger?: boolean; lines: readonly string[]; keys: string }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const inner = Math.min(ui.bodyWidth - 6, Math.max(36, ...props.lines.map((line) => width(line)), width(props.keys), width(props.title) + 2));
  const title = props.danger ? theme.red(theme.bold(props.title)) : theme.bold(props.title);
  const lines = [title, "", ...props.lines, "", theme.dim(props.keys)];
  const height = Math.min(ui.bodyHeight, lines.length + 2);
  return (
    <Box width={ui.bodyWidth} height={ui.bodyHeight} alignItems="center" justifyContent="center">
      <Box
        borderStyle={theme.unicode ? "round" : "classic"}
        borderDimColor={theme.level > 0}
        paddingX={1}
        width={inner + 4}
        height={height}
        flexDirection="column"
        overflow="hidden"
      >
        <Lines lines={lines} width={inner} height={height - 2} />
      </Box>
    </Box>
  );
}

function ConfirmModal({ modal }: { modal: Extract<Modal, { kind: "confirm" }> }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [typed, setTyped] = useState<EditState>({ value: "", cursor: 0 });
  const [wrong, setWrong] = useState(false);
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      modal.resolve(false);
      return;
    }
    if (modal.expect === undefined) {
      if (input === "y" || input === "Y") {
        modal.resolve(true);
      } else if (input === "n" || input === "N" || key.return) {
        modal.resolve(false);
      }
      return;
    }
    if (key.return) {
      if (typed.value.trim() === modal.expect) {
        modal.resolve(true);
      } else {
        setWrong(true);
      }
      return;
    }
    setWrong(false);
    setTyped(editText(typed, input, key));
  });
  usePaste((text) => setTyped(insertText(typed, text)), { isActive: modal.expect !== undefined });

  const body = modal.body.flatMap((line) => wrapText(line, Math.max(30, Math.min(64, ui.bodyWidth - 10))));
  if (modal.expect === undefined) {
    return <ModalFrame title={modal.title} danger={modal.danger} lines={body} keys="y yes   n no" />;
  }
  return (
    <ModalFrame
      title={modal.title}
      danger={modal.danger}
      lines={[
        ...body,
        "",
        `Type ${theme.bold(modal.expect)} to confirm:`,
        `${theme.accent(theme.sym.pointer)} ${drawInput(typed, 40, theme.cursor)}`,
        wrong ? theme.red("That does not match.") : ""
      ]}
      keys={`${theme.sym.enter} confirm   esc cancel`}
    />
  );
}

function PromptModal({ modal }: { modal: Extract<Modal, { kind: "prompt" }> }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [edit, setEdit] = useState<EditState>({ value: modal.initial, cursor: [...modal.initial].length });
  const [problem, setProblem] = useState<string | null>(null);
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      modal.resolve(null);
      return;
    }
    if (key.return) {
      const complaint = modal.validate(edit.value.trim());
      if (complaint) {
        setProblem(complaint);
      } else {
        modal.resolve(edit.value.trim());
      }
      return;
    }
    setProblem(null);
    setEdit(editText(edit, input, key));
  });
  usePaste((text) => setEdit(insertText(edit, text)));
  const field =
    edit.value === "" && modal.placeholder !== ""
      ? `${theme.cursor("")}${theme.dim(modal.placeholder)}`
      : drawInput(edit, Math.max(20, Math.min(56, ui.bodyWidth - 14)), theme.cursor);
  return (
    <ModalFrame
      title={modal.title}
      lines={[
        ...modal.body.flatMap((line) => wrapText(line, Math.max(30, Math.min(60, ui.bodyWidth - 10)))).map((line) => theme.dim(line)),
        ...(modal.body.length > 0 ? [""] : []),
        `${theme.accent(theme.sym.pointer)} ${field}`,
        problem ? theme.red(problem) : ""
      ]}
      keys={`${theme.sym.enter} save   esc cancel`}
    />
  );
}

function ChecklistModal({ modal }: { modal: Extract<Modal, { kind: "checklist" }> }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [checked, setChecked] = useState(() => modal.items.map((item) => item.checked));
  const [index, setIndex] = useState(0);
  const [problem, setProblem] = useState(false);
  const visible = Math.max(3, ui.bodyHeight - 8 - modal.body.length);
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      modal.resolve(null);
      return;
    }
    const moved = listKey(input, key as InputKey, index, modal.items.length, visible);
    if (moved !== null) {
      setIndex(moved);
    } else if (input === " ") {
      setProblem(false);
      setChecked(checked.map((value, i) => (i === index ? !value : value)));
    } else if (input === "a") {
      const all = checked.every(Boolean);
      setChecked(checked.map(() => !all));
    } else if (key.return) {
      const picked = checked.flatMap((value, i) => (value ? [i] : []));
      if (picked.length === 0) {
        setProblem(true);
      } else {
        modal.resolve(picked);
      }
    }
  });
  const top = scrollTop(index, 0, visible, modal.items.length);
  const labelWidth = Math.max(...modal.items.map((item) => width(item.label)));
  const rows = modal.items.slice(top, top + visible).map((item, offset) => {
    const i = top + offset;
    const pointer = i === index ? theme.accent(theme.sym.pointer) : " ";
    const box = checked[i] ? theme.green("[x]") : "[ ]";
    const label = i === index ? theme.bold(padEnd(item.label, labelWidth)) : padEnd(item.label, labelWidth);
    return `${pointer} ${box} ${label}${item.hint ? `  ${theme.dim(item.hint)}` : ""}`;
  });
  return (
    <ModalFrame
      title={modal.title}
      lines={[...modal.body.map((line) => theme.dim(line)), ...(modal.body.length > 0 ? [""] : []), ...rows, problem ? theme.red("Tick at least one.") : ""]}
      keys={`${theme.sym.up}${theme.sym.down} move   space tick   a all   ${theme.sym.enter} continue   esc cancel`}
    />
  );
}

function InfoModal({ modal }: { modal: Extract<Modal, { kind: "info" }> }): ReactNode {
  const ui = useUi();
  const [top, setTop] = useState(0);
  const visible = Math.max(3, ui.bodyHeight - 6);
  const most = Math.max(0, modal.lines.length - visible);
  useInput((input, key) => {
    if (modal.copy && input === "c") {
      ui.copy(modal.copy.text, modal.copy.what);
    } else if (key.downArrow || input === "j") {
      setTop(Math.min(most, top + 1));
    } else if (key.upArrow || input === "k") {
      setTop(Math.max(0, top - 1));
    } else if (key.pageDown) {
      setTop(Math.min(most, top + visible));
    } else if (key.pageUp) {
      setTop(Math.max(0, top - visible));
    } else if (!(key.ctrl && input === "c")) {
      modal.resolve();
    }
  });
  const scrolls = modal.lines.length > visible;
  const keys = [modal.copy ? `c copy ${modal.copy.what}` : "", scrolls ? `${ui.theme.sym.up}${ui.theme.sym.down} scroll` : "", "any other key closes"]
    .filter(Boolean)
    .join("   ");
  return <ModalFrame title={modal.title} lines={modal.lines.slice(top, top + visible)} keys={keys} />;
}

export function ModalView({ modal }: { modal: Modal }): ReactNode {
  switch (modal.kind) {
    case "confirm":
      return <ConfirmModal modal={modal} />;
    case "prompt":
      return <PromptModal modal={modal} />;
    case "checklist":
      return <ChecklistModal modal={modal} />;
    default:
      return <InfoModal modal={modal} />;
  }
}

/** The lines of the help overlay: this screen's keys, then the ones every screen has. */
export function helpLines(ui: Ui, hints: readonly Hint[]): string[] {
  const { theme } = ui;
  const shared: Hint[] = [
    { keys: "a", label: "account", help: "Account, key and sign-in" },
    { keys: "esc", label: "back", help: "Back to the previous screen (also backspace or the left arrow)" },
    { keys: "q", label: "quit", help: "Quit (Ctrl+C works everywhere)" },
    { keys: "?", label: "help", help: "This overview" }
  ];
  const keyWidth = Math.max(...[...hints, ...shared].map((hint) => width(keyLabel(theme, hint.keys))));
  const draw = (hint: Hint): string => {
    const missing = missingScopes(hint.needs ?? [], ui.key.scopes);
    const text = truncate(hint.help ?? hint.label, Math.max(20, ui.bodyWidth - keyWidth - 14), theme.sym.ellipsis);
    return missing.length > 0
      ? theme.dim(`${padEnd(keyLabel(theme, hint.keys), keyWidth)}  ${text}  (needs ${missing.join(", ")})`)
      : `${theme.bold(padEnd(keyLabel(theme, hint.keys), keyWidth))}  ${text}`;
  };
  return [...hints.map(draw), "", ...shared.map(draw)];
}
