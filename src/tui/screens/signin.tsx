import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../../api/client.js";
import {
  CLI_SCOPES,
  DEFAULT_SCOPES,
  SCOPE_HELP,
  startPairing,
  waitForApproval,
  type PairingStart,
  type Scope
} from "../../auth/pairing.js";
import { DASHBOARD_URL } from "../../core/config.js";
import { isAbortError } from "../../core/errors.js";
import { formatCountdown } from "../../core/time.js";
import { wrapText } from "../../core/width.js";
import { Frame, Lines, useScreenKeys, useSpinner, useUi, type Hint } from "../ui.js";

type Step =
  | { name: "intro" }
  | { name: "asking" }
  | { name: "waiting"; start: PairingStart; startedAt: number; opened: boolean }
  | { name: "saving" }
  | { name: "failed"; message: string; hint?: string };

const INTRO_HINTS: Hint[] = [
  { keys: "⏎", label: "sign in", help: "Get a pairing code and open the pairing page" },
  { keys: "s", label: "choose scopes", help: "Choose what the key may do before asking for it" },
  { keys: "q", label: "quit" }
];

const WAIT_HINTS: Hint[] = [
  { keys: "o", label: "open the page", help: "Open the pairing page in the browser again" },
  { keys: "c", label: "copy link", help: "Copy the link, to open it on another device" },
  { keys: "esc", label: "cancel", help: "Stop waiting; the code is simply left to expire" }
];

export function SignInScreen({ reason }: { reason?: string }): ReactNode {
  const ui = useUi();
  const { theme, services } = ui;
  const signedIn = ui.key.apiKey !== "";
  const [scopes, setScopes] = useState<Scope[]>(() => {
    const held = ui.key.scopes.filter((scope): scope is Scope => (CLI_SCOPES as readonly string[]).includes(scope));
    return held.length > 0 ? held : [...DEFAULT_SCOPES];
  });
  const [step, setStep] = useState<Step>({ name: "intro" });
  const [, setTick] = useState(0);
  const attempt = useRef<AbortController | null>(null);
  const latest = useRef(ui);
  latest.current = ui;
  const spinner = useSpinner(step.name === "asking" || step.name === "waiting" || step.name === "saving");

  useEffect(() => () => attempt.current?.abort(), []);

  // The countdown moves once a second.
  useEffect(() => {
    if (step.name !== "waiting") {
      return;
    }
    const timer = setInterval(() => setTick((n) => n + 1), 1_000);
    return () => clearInterval(timer);
  }, [step.name]);

  const begin = (): void => {
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    const { signal } = controller;
    const clock = (): number => services.now().getTime();
    setStep({ name: "asking" });
    void (async () => {
      try {
        const http = services.http();
        const start = await startPairing(http, {
          scopes,
          deviceName: services.hostname(),
          clientVersion: services.version,
          signal
        });
        const startedAt = clock();
        const opened = await services.openBrowser(start.verifyUrl);
        if (signal.aborted) {
          return;
        }
        setStep({ name: "waiting", start, startedAt, opened });
        const result = await waitForApproval(http, start, { sleep: services.sleep, now: clock, signal, startedAt });
        if (signal.aborted) {
          return;
        }
        if (result.status === "denied") {
          setStep({ name: "failed", message: "The request was refused on the pairing page. Nothing was stored." });
          return;
        }
        if (result.status === "expired") {
          setStep({
            name: "failed",
            message: "The code expired before it was approved.",
            hint: `If the pairing page said the account already has 25 keys, revoke one at ${DASHBOARD_URL}/api-keys first.`
          });
          return;
        }
        setStep({ name: "saving" });
        const { choice } = await services.saveLogin(result);
        const notGranted = scopes.filter((scope) => !result.scopes.includes(scope));
        latest.current.notify(
          `Signed in. The key is stored in ${choice.backend.label.replace(/\s*\(.*\)$/, "")}.${
            notGranted.length > 0 ? ` Not granted: ${notGranted.join(", ")}.` : ""
          }`,
          "ok"
        );
        latest.current.restart();
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          return;
        }
        if (error instanceof ApiError && error.status === 429) {
          setStep({ name: "failed", message: "Too many pairing requests from this network.", hint: "Wait a minute and try again." });
          return;
        }
        const explained = latest.current.explain(error);
        setStep({ name: "failed", message: explained.message, ...(explained.hint ? { hint: explained.hint } : {}) });
      }
    })();
  };

  const chooseScopes = async (): Promise<void> => {
    const picked = await ui.checklist({
      title: "What may this key do?",
      body: ["You can untick more on the pairing page, where you also choose how long the key lives."],
      items: CLI_SCOPES.map((scope) => ({ label: scope, hint: SCOPE_HELP[scope], checked: scopes.includes(scope) }))
    });
    if (picked !== null) {
      setScopes(picked.map((i) => CLI_SCOPES[i] as Scope));
    }
  };

  const leave = (): void => {
    attempt.current?.abort();
    if (signedIn) {
      ui.pop();
    } else {
      ui.quit();
    }
  };

  useScreenKeys(
    "Sign in",
    step.name === "waiting" ? WAIT_HINTS : INTRO_HINTS,
    (input, key) => {
      if (step.name === "waiting") {
        if (input === "o") {
          void services.openBrowser(step.start.verifyUrl).then((opened) => {
            if (!opened) {
              ui.notify("No browser could be opened here. Press c to copy the link instead.", "info");
            }
          });
        } else if (input === "c") {
          ui.copy(step.start.verifyUrl, "the link");
        } else if (key.escape) {
          attempt.current?.abort();
          setStep({ name: "intro" });
        } else if (input === "q") {
          leave();
        } else if (input === "?") {
          return false;
        }
        return true;
      }
      if (step.name === "asking" || step.name === "saving") {
        if (key.escape || input === "q") {
          leave();
        }
        return true;
      }
      if (key.return) {
        begin();
      } else if (input === "s") {
        void chooseScopes();
      } else if (key.escape || input === "q") {
        leave();
      } else if (input === "?") {
        return false;
      }
      return true;
    },
    { back: false }
  );

  const wrapWidth = Math.max(30, Math.min(72, ui.columns - 6));
  let lines: string[];
  if (step.name === "waiting") {
    const left = step.startedAt + step.start.expiresIn * 1_000 - services.now().getTime();
    lines = [
      "",
      `  ${theme.bold("Pair this device")}`,
      "",
      `  ${theme.dim("1.")} ${step.opened ? "The pairing page should have opened in your browser. If not, open:" : "Open this page in a browser:"}`,
      `     ${theme.underline(step.start.verifyUrl)}`,
      "",
      `  ${theme.dim("2.")} Check that it shows this code:`,
      "",
      `       ${theme.bold(theme.accent(step.start.userCode.split("").join(" ")))}`,
      "",
      `  ${theme.dim("3.")} Choose how long the key lives, and approve.`,
      "",
      `  ${theme.accent(spinner)} Waiting for approval ${theme.dim(`${theme.sym.middot} the code expires in ${formatCountdown(left)}`)}`
    ];
  } else if (step.name === "asking" || step.name === "saving") {
    lines = ["", `  ${theme.accent(spinner)} ${step.name === "asking" ? "Asking AuthForge for a pairing code" : "Storing the key"}${theme.sym.ellipsis}`];
  } else {
    lines = [
      "",
      `  ${theme.bold(signedIn ? "Sign in again" : "Welcome to AuthForge")}`,
      "",
      ...(reason ? [`  ${theme.yellow(theme.sym.warning)} ${reason}`, ""] : []),
      ...(step.name === "failed"
        ? [
            `  ${theme.red(theme.sym.cross)} ${step.message}`,
            ...(step.hint ? wrapText(step.hint, wrapWidth).map((line) => `    ${theme.dim(line)}`) : []),
            ""
          ]
        : []),
      ...wrapText(
        signedIn
          ? "Pairing again gives this machine a new key, with the scopes you choose and a new expiry. The key in use now is revoked once the new one is stored."
          : "This pairs the device with your account: you approve it in the browser, and the CLI gets its own API key. No password is typed here, and the key can be revoked at any time.",
        wrapWidth
      ).map((line) => `  ${line}`),
      "",
      `  ${theme.dim("The key will be allowed to:")}`,
      ...scopes.map((scope) => `    ${theme.green(theme.sym.tick)} ${scope}  ${theme.dim(SCOPE_HELP[scope])}`),
      "",
      `  ${theme.bold(theme.sym.enter)} ${step.name === "failed" ? "try again" : "sign in"}    ${theme.bold("s")} ${theme.dim("change what the key may do")}`
    ];
  }

  return (
    <Frame crumbs={["Sign in"]} hints={step.name === "waiting" ? WAIT_HINTS : INTRO_HINTS}>
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
