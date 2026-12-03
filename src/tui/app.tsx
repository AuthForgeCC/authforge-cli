import { useApp, useInput, usePaste, useStdout, useWindowSize } from "ink";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../api/client.js";
import { Api } from "../api/endpoints.js";
import type { AccountSummary } from "../api/types.js";
import { explainApiError, missingScopes } from "../core/api-errors.js";
import { copyToClipboard } from "../core/clipboard.js";
import { CliError, Exit, isAbortError } from "../core/errors.js";
import type { Services } from "../core/services.js";
import { AccountScreen } from "./screens/account.js";
import { AppsScreen } from "./screens/apps.js";
import { LicenseScreen } from "./screens/license.js";
import { LicensesScreen } from "./screens/licenses.js";
import { LogsScreen } from "./screens/logs.js";
import { NewLicenseScreen } from "./screens/new-license.js";
import { SignInScreen } from "./screens/signin.js";
import { DeliveriesScreen, WebhooksScreen } from "./screens/webhooks.js";
import { createTheme } from "./theme.js";
import {
  Frame,
  helpLines,
  Lines,
  UiContext,
  type Hint,
  type KeyState,
  type Modal,
  type Screen,
  type ToastKind,
  type Ui
} from "./ui.js";

const NO_KEY: KeyState = {
  apiKey: "",
  source: "file",
  storageLabel: "",
  prefix: null,
  name: null,
  scopes: [],
  expiresAt: null,
  email: null
};

type Phase =
  | { name: "starting" }
  | { name: "ready" }
  /** Nothing can be done from here: the key in the environment is refused, or the API cannot be reached. */
  | { name: "stopped"; error: CliError; retry: boolean };

function ScreenView({ screen }: { screen: Screen }): ReactNode {
  switch (screen.name) {
    case "apps":
      return <AppsScreen />;
    case "licenses":
      return <LicensesScreen app={screen.app} />;
    case "license":
      return <LicenseScreen app={screen.app} licenseKey={screen.licenseKey} />;
    case "new-license":
      return <NewLicenseScreen app={screen.app} />;
    case "logs":
      return <LogsScreen app={screen.app} />;
    case "webhooks":
      return <WebhooksScreen app={screen.app} />;
    case "deliveries":
      return <DeliveriesScreen app={screen.app} webhook={screen.webhook} />;
    case "account":
      return <AccountScreen />;
    default:
      return <SignInScreen {...(screen.reason ? { reason: screen.reason } : {})} />;
  }
}

function screenId(screen: Screen): string {
  switch (screen.name) {
    case "licenses":
    case "new-license":
    case "logs":
    case "webhooks":
      return `${screen.name}:${screen.app.appId}`;
    case "license":
      return `license:${screen.licenseKey}`;
    case "deliveries":
      return `deliveries:${screen.webhook.webhookId}`;
    default:
      return screen.name;
  }
}

export function App({ services }: { services: Services }): ReactNode {
  const { exit } = useApp();
  const { write } = useStdout();
  const size = useWindowSize();
  const columns = Math.max(1, size.columns || 80);
  const rows = Math.max(1, size.rows || 24);
  const theme = useMemo(() => createTheme(services.io.out), [services]);

  const [phase, setPhase] = useState<Phase>({ name: "starting" });
  const [stack, setStack] = useState<Screen[]>([]);
  const [key, setKey] = useState<KeyState>(NO_KEY);
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [toast, setToast] = useState<Ui["toast"]>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const cache = useRef(new Map<string, unknown>()).current;
  const memory = useRef(new Map<string, unknown>()).current;
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyRef = useRef(key);
  keyRef.current = key;
  // Where the key came from. Set as soon as it is read, before any render knows.
  const fromEnv = useRef(false);

  const api = useMemo(() => new Api(services.http(key.apiKey || null)), [services, key.apiKey]);

  const notify = useCallback((text: string, kind: ToastKind = "info") => {
    if (toastTimer.current) {
      clearTimeout(toastTimer.current);
    }
    setToast({ text, kind });
    toastTimer.current = setTimeout(() => setToast(null), kind === "error" ? 9_000 : 4_000);
  }, []);

  useEffect(() => {
    // Anything the HTTP layer wants to say goes to the status line, never
    // straight to the terminal the screen is drawn on.
    services.notify = (text) => notify(text, "info");
    services.debugLog = () => undefined;
    return () => {
      if (toastTimer.current) {
        clearTimeout(toastTimer.current);
      }
    };
  }, [services, notify]);

  const quit = useCallback(() => exit(Exit.ok), [exit]);

  const explain = useCallback(
    (error: unknown, needs: readonly string[] = []): CliError => {
      const current = keyRef.current;
      const ctx = { needed: needs, held: current.scopes, keySource: fromEnv.current ? ("env" as const) : ("stored" as const) };
      if (error instanceof ApiError) {
        return explainApiError(error, ctx);
      }
      if (error instanceof CliError) {
        return error;
      }
      if (error instanceof Error && "scopeRefusal" in error) {
        return explainApiError(
          new ApiError({ status: 403, code: "insufficient_scope", message: "", method: "GET", path: "/" }),
          ctx
        );
      }
      return new CliError({ code: "unexpected", message: error instanceof Error ? error.message : String(error) });
    },
    []
  );

  const authFailed = useCallback(
    (error: CliError): boolean => {
      if (error.code !== "invalid_api_key" && error.code !== "key_expired") {
        return false;
      }
      if (fromEnv.current) {
        setPhase({ name: "stopped", error, retry: false });
      } else {
        setStack([{ name: "signin", reason: error.message }]);
      }
      return true;
    },
    []
  );

  // Reads the key, asks the server about it, and opens the first screen.
  useEffect(() => {
    const controller = new AbortController();
    setPhase({ name: "starting" });
    void (async () => {
      try {
        services.resetSession();
        const session = await services.session();
        if (controller.signal.aborted) {
          return;
        }
        fromEnv.current = session?.source === "env";
        if (!session) {
          setKey(NO_KEY);
          setStack([{ name: "signin" }]);
          setPhase({ name: "ready" });
          return;
        }
        const base: KeyState = {
          apiKey: session.apiKey,
          source: session.source,
          storageLabel: session.storageLabel,
          prefix: session.meta?.prefix ?? null,
          name: null,
          scopes: session.meta?.scopes ?? [],
          expiresAt: session.meta?.expiresAt ?? null,
          email: null
        };
        const http = new Api(services.http(session.apiKey));
        const info = await http.keyInfo(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        const next: KeyState = {
          ...base,
          prefix: info.key.prefix ?? base.prefix,
          name: info.key.name,
          scopes: info.key.scopes ?? [],
          expiresAt: info.key.expiresAt,
          email: info.account?.email ?? null
        };
        cache.clear();
        memory.clear();
        setKey(next);
        setAccount(null);
        setStack([{ name: "apps" }]);
        setPhase({ name: "ready" });
        if (session.meta && session.source !== "env") {
          // Keep what is remembered about the stored key in step with the server.
          void services.config
            .setSession({ ...session.meta, prefix: next.prefix, scopes: next.scopes, expiresAt: next.expiresAt })
            .catch(() => undefined);
        }
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          return;
        }
        const explained = explain(error);
        if (explained.code === "invalid_api_key" || explained.code === "key_expired") {
          if (fromEnv.current) {
            setPhase({ name: "stopped", error: explained, retry: false });
          } else {
            setKey(NO_KEY);
            setStack([{ name: "signin", reason: explained.message }]);
            setPhase({ name: "ready" });
          }
        } else {
          setPhase({ name: "stopped", error: explained, retry: true });
        }
      }
    })();
    return () => controller.abort();
  }, [services, epoch, cache, memory, explain]);

  const refreshAccount = useCallback(() => {
    const current = keyRef.current;
    if (!current.apiKey || missingScopes(["read:account"], current.scopes).length > 0) {
      return;
    }
    new Api(services.http(current.apiKey)).account().then(
      (summary) => setAccount(summary),
      () => undefined
    );
  }, [services]);

  useEffect(() => {
    if (phase.name === "ready" && key.apiKey) {
      refreshAccount();
    }
  }, [phase.name, key.apiKey, refreshAccount]);

  const ask = <T,>(build: (resolve: (value: T) => void) => Modal): Promise<T> =>
    new Promise<T>((resolve) => {
      setModal(
        build((value) => {
          setModal(null);
          resolve(value);
        })
      );
    });

  const ui: Ui = {
    services,
    theme,
    columns,
    rows,
    bodyWidth: columns,
    bodyHeight: Math.max(1, rows - 4),
    key,
    account,
    api,
    now: services.now,
    modal,
    toast,
    busy,
    cache,
    memory,
    can: (...scopes) => missingScopes(scopes, key.scopes).length === 0,
    need: (...scopes) => {
      const missing = missingScopes(scopes, key.scopes);
      if (missing.length === 0) {
        return true;
      }
      notify(
        `This key lacks ${missing.join(" and ")}. Press a, then s, to sign in with ${missing.length > 1 ? "them" : "it"}.`,
        "error"
      );
      return false;
    },
    push: (screen) => setStack((before) => [...before, screen]),
    pop: () => setStack((before) => (before.length > 1 ? before.slice(0, -1) : before)),
    replace: (screen) => setStack((before) => [...before.slice(0, -1), screen]),
    quit,
    notify,
    confirm: (options) =>
      ask<boolean>((resolve) => ({
        kind: "confirm",
        title: options.title,
        body: options.body ?? [],
        danger: options.danger === true,
        ...(options.expect !== undefined ? { expect: options.expect } : {}),
        resolve
      })),
    prompt: (options) =>
      ask<string | null>((resolve) => ({
        kind: "prompt",
        title: options.title,
        body: options.body ?? [],
        initial: options.initial ?? "",
        placeholder: options.placeholder ?? "",
        validate: options.validate ?? (() => null),
        resolve
      })),
    checklist: (options) =>
      ask<number[] | null>((resolve) => ({ kind: "checklist", title: options.title, body: options.body ?? [], items: options.items, resolve })),
    info: (options) =>
      ask<void>((resolve) => ({
        kind: "info",
        title: options.title,
        lines: options.lines,
        ...(options.copy ? { copy: options.copy } : {}),
        resolve: () => resolve()
      })),
    showHelp: (title: string, hints: readonly Hint[]) => {
      void ui.info({ title: `Keys ${theme.sym.middot} ${title}`, lines: helpLines(ui, hints) });
    },
    run: async (label, work, options = {}) => {
      const needs = options.needs ?? [];
      if (!ui.need(...needs)) {
        return undefined;
      }
      setBusy(label);
      try {
        const result = await work(api, services.signal);
        if (options.done !== undefined) {
          notify(typeof options.done === "function" ? options.done(result) : options.done, "ok");
        }
        return result;
      } catch (error) {
        if (isAbortError(error)) {
          return undefined;
        }
        const explained = explain(error, needs);
        if (!authFailed(explained)) {
          notify(explained.hint ? `${explained.message} ${theme.dim(explained.hint.split("\n")[0] ?? "")}` : explained.message, "error");
        }
        return undefined;
      } finally {
        setBusy(null);
      }
    },
    explain,
    authFailed,
    copy: (text, what) => {
      void copyToClipboard(text, { platform: services.platform, env: services.env, write: (sequence) => write(sequence) }).then(
        (copied) => notify(copied ? `Copied ${what}.` : `Could not reach the clipboard to copy ${what}.`, copied ? "ok" : "error")
      );
    },
    restart: () => setEpoch((n) => n + 1),
    refreshAccount
  };

  // Pasted text is text, never key presses: a paste into a list must not run
  // as commands. Text fields take it through their own paste handlers.
  usePaste(() => undefined);

  // Ctrl+C leaves from anywhere, dialogs included.
  useInput((input, inputKey) => {
    if (inputKey.ctrl && input === "c") {
      exit(Exit.interrupted);
      return;
    }
    if (phase.name === "stopped") {
      if (input === "r" && phase.retry) {
        setEpoch((n) => n + 1);
      } else if (input === "q" || inputKey.escape) {
        exit(phase.retry ? Exit.unavailable : Exit.auth);
      }
    } else if (phase.name === "starting" && (input === "q" || inputKey.escape)) {
      exit(Exit.ok);
    }
  });

  const top = stack.at(-1);
  let content: ReactNode;
  if (phase.name === "stopped") {
    content = (
      <Frame crumbs={[]} help={false} hints={[...(phase.retry ? [{ keys: "r", label: "try again" }] : []), { keys: "q", label: "quit" }]}>
        <Lines
          width={columns}
          height={ui.bodyHeight}
          lines={[
            "",
            `  ${theme.red(theme.sym.cross)} ${phase.error.message}`,
            ...(phase.error.hint ?? "").split("\n").filter(Boolean).map((line) => `    ${theme.dim(line)}`)
          ]}
        />
      </Frame>
    );
  } else if (phase.name === "starting" || !top) {
    content = (
      <Frame crumbs={[]} help={false} hints={[{ keys: "q", label: "quit" }]}>
        <Lines width={columns} height={ui.bodyHeight} lines={["", `  ${theme.dim(`Starting${theme.sym.ellipsis}`)}`]} />
      </Frame>
    );
  } else {
    content = <ScreenView key={`${stack.length}:${screenId(top)}`} screen={top} />;
  }

  return <UiContext.Provider value={ui}>{content}</UiContext.Provider>;
}
