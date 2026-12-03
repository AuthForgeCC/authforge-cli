import type { ReactNode } from "react";
import { DASHBOARD_URL, DEFAULT_API_URL } from "../../core/config.js";
import { renderFields } from "../../core/output.js";
import { sanitizeInline } from "../../core/style.js";
import { formatDate, formatNumber, relativeTime } from "../../core/time.js";
import { wrapText } from "../../core/width.js";
import { Frame, Lines, useScreenKeys, useUi, type Hint } from "../ui.js";

const HINTS: Hint[] = [
  { keys: "s", label: "sign in again", help: "Pair a new key, for other scopes or a later expiry; it replaces this one" },
  { keys: "b", label: "buy credits", help: "Open the dashboard's credits page in the browser" },
  { keys: "k", label: "manage keys", help: "Open the dashboard's API keys page in the browser" },
  { keys: "L", label: "sign out", help: "Revoke this key and remove it from this machine" },
  { keys: "r", label: "refresh", help: "Read the balance again", quiet: true }
];

export function AccountScreen(): ReactNode {
  const ui = useUi();
  const { theme, key, account } = ui;
  const fromEnv = key.source === "env";
  const now = ui.now();

  const open = (url: string, what: string): void => {
    void ui.services.openBrowser(url).then((opened) => {
      if (opened) {
        ui.notify(`Opened ${what} in your browser.`, "ok");
      } else {
        ui.copy(url, `the link to ${what} (no browser could be opened)`);
      }
    });
  };

  const signOut = async (): Promise<void> => {
    if (fromEnv) {
      ui.notify("This key comes from AUTHFORGE_API_KEY, so there is nothing stored to sign out of. Unset the variable instead.", "info");
      return;
    }
    const ok = await ui.confirm({
      title: "Sign out?",
      body: ["The key is revoked on AuthForge and removed from this machine. `authforge login` pairs a new one."]
    });
    if (!ok) {
      return;
    }
    const result = await ui.run("Signing out", () => ui.services.logout());
    if (result) {
      if (result.revokeError) {
        ui.notify(`Removed here, but not revoked on the server: revoke it at ${DASHBOARD_URL}/api-keys.`, "error");
      }
      ui.restart();
    }
  };

  useScreenKeys("Account", HINTS, (input) => {
    if (input === "s") {
      if (fromEnv) {
        ui.notify("AUTHFORGE_API_KEY is set and would still be used. Unset it, then run `authforge login`.", "info");
      } else {
        ui.push({ name: "signin" });
      }
    } else if (input === "b") {
      open(`${DASHBOARD_URL}/buy-credits`, "the credits page");
    } else if (input === "k") {
      open(`${DASHBOARD_URL}/api-keys`, "the API keys page");
    } else if (input === "L") {
      void signOut();
    } else if (input === "r") {
      ui.refreshAccount();
      ui.notify("Balance refreshed.", "ok");
    } else if (input === "a") {
      // Already here.
    } else {
      return false;
    }
    return true;
  });

  const expiresSoon = key.expiresAt !== null && Date.parse(key.expiresAt) - now.getTime() < 7 * 86_400_000;
  const scopeWidth = Math.max(24, ui.columns - 20);
  const lines = [
    "",
    `  ${theme.bold(key.email ? sanitizeInline(key.email) : "Your account")}`,
    "",
    ...(account
      ? renderFields(
          [
            ["Credits", theme.bold(formatNumber(account.creditBalance))],
            ["Used today", formatNumber(account.creditsUsedToday)],
            ["Daily average", `${formatNumber(Math.round(account.avgDailyBurn7d))} over the last 7 days`],
            [
              "Lasts",
              account.runwayDays === null
                ? "no usage to estimate from"
                : account.runwayDays < 7
                  ? theme.yellow(`about ${formatNumber(account.runwayDays)} days at this rate`)
                  : `about ${formatNumber(account.runwayDays)} days at this rate`
            ],
            ["Auto-refill", account.autoRefillEnabled ? "on" : "off"]
          ],
          theme,
          "  "
        )
      : [`  ${theme.dim(ui.can("read:account") ? `Reading the balance${theme.sym.ellipsis}` : "The balance needs the read:account scope.")}`]),
    "",
    ...renderFields(
      [
        ["Key", `${key.prefix ?? "af_live_"}${theme.sym.ellipsis}${key.name ? `  ${theme.dim(sanitizeInline(key.name))}` : ""}`],
        ["May", wrapText(key.scopes.join(", ") || "nothing", scopeWidth).join("\n")],
        [
          "Expires",
          key.expiresAt
            ? `${formatDate(key.expiresAt)} (${relativeTime(key.expiresAt, now)})${expiresSoon ? theme.yellow("  press s to renew") : ""}`
            : "never"
        ],
        ["Stored in", wrapText(key.storageLabel, scopeWidth).join("\n")],
        ["API", ui.services.apiUrl === DEFAULT_API_URL ? null : ui.services.apiUrl]
      ],
      theme,
      "  "
    )
  ];

  return (
    <Frame crumbs={["Account"]} hints={HINTS}>
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
