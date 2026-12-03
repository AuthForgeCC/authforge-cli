import { useState, type ReactNode } from "react";
import { boundDevices, effectiveStatus, type License } from "../../api/types.js";
import { devicesText } from "../../commands/licenses.js";
import { paintStatus, renderFields } from "../../core/output.js";
import { sanitizeInline } from "../../core/style.js";
import { formatDateTime, relativeTime } from "../../core/time.js";
import { formatValue } from "../../core/vars.js";
import { Frame, Lines, statusLines, useLoad, useScreenKeys, useUi, type AppTarget, type Hint } from "../ui.js";
import { isLicenseAction, LICENSE_HINTS, licenseAction } from "./license-actions.js";

const HINTS: Hint[] = [
  ...LICENSE_HINTS,
  { keys: "↑↓", label: "scroll", help: "Scroll when the details do not fit", quiet: true },
  { keys: "R", label: "refresh", help: "Load the license again", quiet: true }
];

export function LicenseScreen({ app, licenseKey }: { app: AppTarget | null; licenseKey: string }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const loaded = useLoad(`license:${licenseKey}`, (api, signal) => api.license(licenseKey, signal), { needs: ["read:licenses"] });
  const [override, setOverride] = useState<License | null>(null);
  const [top, setTop] = useState(0);
  const license = override ?? loaded.data;

  let lines: string[] = [];
  if (license) {
    const now = ui.now();
    const status = effectiveStatus(license, now);
    const devices = boundDevices(license);
    const variables = Object.entries(license.variables ?? {});
    lines = [
      "",
      ...renderFields(
        [
          ["Key", theme.bold(license.licenseKey)],
          [
            "Status",
            `${theme.dot(status === "active" ? "good" : status === "expired" ? "warn" : "bad")} ${paintStatus(status, status, theme)}`
          ],
          ["Expires", license.expiresAt ? `${formatDateTime(license.expiresAt)} (${relativeTime(license.expiresAt, now)})` : "never"],
          ["Devices", devicesText(license, theme)],
          ["Bound to", devices.length > 0 ? devices.map(sanitizeInline).join("\n") : theme.dim("no device yet")],
          ["Label", license.label ? sanitizeInline(license.label) : null],
          ["Email", license.email ? sanitizeInline(license.email) : null],
          ["Created", formatDateTime(license.createdAt)],
          ["Import", typeof license.importId === "string" ? license.importId : null],
          [
            "Variables",
            variables.length > 0
              ? variables.map(([name, value]) => `${sanitizeInline(name)} = ${sanitizeInline(formatValue(value))}`).join("\n")
              : null
          ]
        ],
        theme,
        "  "
      )
    ];
  }
  const most = Math.max(0, lines.length - ui.bodyHeight);
  const scroll = Math.min(top, most);

  useScreenKeys("License", HINTS, (input, key) => {
    if (key.downArrow || input === "j") {
      setTop(Math.min(most, scroll + 1));
    } else if (key.upArrow || input === "k") {
      setTop(Math.max(0, scroll - 1));
    } else if (input === "R" || (input === "r" && !license)) {
      setOverride(null);
      loaded.reload();
    } else if (license && isLicenseAction(input)) {
      void licenseAction(ui, input, license).then((updated) => {
        if (updated === null) {
          // Gone: the list it came from must not show it either.
          for (const name of [...ui.cache.keys()]) {
            if (name.startsWith("licenses:")) {
              ui.cache.delete(name);
            }
          }
          ui.cache.delete(`license:${licenseKey}`);
          ui.pop();
        } else if (updated !== undefined) {
          ui.cache.set(`license:${licenseKey}`, updated);
          for (const [name, value] of ui.cache) {
            if (name.startsWith("licenses:") && value && typeof value === "object" && "rows" in value) {
              const listing = value as { rows: License[]; cursor: string | null };
              ui.cache.set(name, {
                ...listing,
                rows: listing.rows.map((row) => (row.licenseKey === licenseKey ? updated : row))
              });
            }
          }
          setOverride(updated);
        }
      });
    } else {
      return false;
    }
    return true;
  });

  const waiting = license ? null : statusLines(ui, loaded, "the license");
  return (
    <Frame
      crumbs={[...(app ? [sanitizeInline(app.name)] : []), "Licenses", licenseKey]}
      hints={HINTS}
      status={loaded.loading && license ? "refreshing" : ""}
    >
      <Lines lines={waiting ?? lines.slice(scroll)} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
