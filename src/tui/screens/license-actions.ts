// What can be done to one license, shared by the list and the detail screen.

import { boundDevices, effectiveStatus, type License } from "../../api/types.js";
import { UsageError } from "../../core/errors.js";
import { formatDateTime, parseExpiryInput, plural } from "../../core/time.js";
import type { Hint, Ui } from "../ui.js";

const WRITE = ["write:licenses"] as const;
const DAY_MS = 86_400_000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const LICENSE_HINTS: Hint[] = [
  { keys: "r", label: "revoke", help: "Revoke the license, or activate it again", needs: WRITE },
  { keys: "e", label: "extend", help: "Extend: 30d adds days, a date sets the expiry", needs: WRITE },
  { keys: "h", label: "reset devices", help: "Forget the devices bound to it", needs: WRITE },
  { keys: "s", label: "seats", help: "Set how many devices may use it", needs: WRITE, quiet: true },
  { keys: "m", label: "email", help: "Set or clear the customer's email", needs: WRITE, quiet: true },
  { keys: "c", label: "copy", help: "Copy the license key" },
  { keys: "d", label: "delete", help: "Delete the license for good", needs: WRITE, quiet: true }
];

export function isLicenseAction(input: string): boolean {
  return ["r", "e", "h", "s", "m", "c", "d"].includes(input);
}

/** `30`, `30d` or `+30d` as days; anything else as a date. Throws a UsageError for neither. */
export function parseExtension(text: string): { days: number } | { until: string } {
  const days = /^\+?(\d{1,5})\s*d?$/i.exec(text.trim());
  if (days) {
    const count = Number(days[1]);
    if (count < 1 || count > 36_500) {
      throw new UsageError("Between 1 and 36,500 days.");
    }
    return { days: count };
  }
  return { until: parseExpiryInput(text, "The date") };
}

/**
 * Runs the action a key stands for. Resolves the license as it is afterwards,
 * null when it was deleted, and undefined when nothing changed.
 */
export async function licenseAction(ui: Ui, input: string, license: License): Promise<License | null | undefined> {
  const key = license.licenseKey;
  const now = ui.now();

  if (input === "c") {
    ui.copy(key, "the license key");
    return undefined;
  }
  if (!ui.need(...WRITE)) {
    return undefined;
  }

  if (input === "r") {
    if (license.status === "revoked") {
      return ui.run("Activating", (api, signal) => api.updateLicense(key, { action: "activate" }, signal), {
        needs: WRITE,
        done: (updated) =>
          effectiveStatus(updated, now) === "expired" ? `Activated ${key}, but it has expired: extend it with e.` : `Activated ${key}.`
      });
    }
    const ok = await ui.confirm({
      title: `Revoke ${key}?`,
      body: ["It stops validating until it is activated again."]
    });
    return ok
      ? ui.run("Revoking", (api, signal) => api.updateLicense(key, { action: "revoke" }, signal), { needs: WRITE, done: `Revoked ${key}.` })
      : undefined;
  }

  if (input === "e") {
    const answer = await ui.prompt({
      title: `Extend ${key}`,
      body: [
        license.expiresAt ? `Expires ${formatDateTime(license.expiresAt)} now.` : "It never expires now; a date here gives it one, and that cannot be undone.",
        "Days to add (30d), or the new expiry date (2027-01-31)."
      ],
      placeholder: license.expiresAt ? "30d" : "2027-01-31",
      validate: (value) => {
        try {
          const parsed = parseExtension(value);
          return "days" in parsed && !license.expiresAt ? "It never expires, so there is nothing to add days to. Give a date." : null;
        } catch (error) {
          return error instanceof Error ? error.message.replace(/^The date: /, "") : "Not a date.";
        }
      }
    });
    if (answer === null) {
      return undefined;
    }
    const parsed = parseExtension(answer);
    const expiresAt =
      "until" in parsed
        ? parsed.until
        : new Date(Math.max(now.getTime(), Date.parse(license.expiresAt as string)) + parsed.days * DAY_MS).toISOString();
    return ui.run("Saving", (api, signal) => api.updateLicense(key, { action: "extend", expiresAt }, signal), {
      needs: WRITE,
      done: (updated) => `${key} now expires ${formatDateTime(updated.expiresAt)}.`
    });
  }

  if (input === "h") {
    const bound = boundDevices(license).length;
    const ok = await ui.confirm({
      title: `Reset the devices of ${key}?`,
      body: [
        bound > 0
          ? `${plural(bound, "device")} bound now. The next devices to use the license take the seats.`
          : "No device is bound now; this changes nothing."
      ]
    });
    return ok
      ? ui.run("Resetting devices", (api, signal) => api.updateLicense(key, { action: "reset-hwid" }, signal), {
          needs: WRITE,
          done: `Devices reset on ${key}.`
        })
      : undefined;
  }

  if (input === "s") {
    const answer = await ui.prompt({
      title: `Seats for ${key}`,
      body: ["How many devices may use this license, 1 to 16."],
      initial: String(license.maxHwidSlots ?? 1),
      validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 16 ? null : "A whole number from 1 to 16.")
    });
    if (answer === null) {
      return undefined;
    }
    const count = Number(answer);
    return ui.run("Saving", (api, signal) => api.updateLicense(key, { action: "set-hwid-slots", maxHwidSlots: count }, signal), {
      needs: WRITE,
      done: `${key} may now be used on ${plural(count, "device")}.`
    });
  }

  if (input === "m") {
    const answer = await ui.prompt({
      title: `Customer email for ${key}`,
      body: ["Lets the customer use the customer portal. Leave empty to remove it."],
      initial: license.email ?? "",
      placeholder: "sam@example.com",
      validate: (value) => (value === "" || EMAIL.test(value) ? null : "That is not an email address.")
    });
    if (answer === null) {
      return undefined;
    }
    const stored = await ui.run("Saving", (api, signal) => api.setLicenseEmail(key, answer === "" ? null : answer, signal), {
      needs: WRITE,
      done: (email) => (email ? `${key} now belongs to ${email}.` : `Email removed from ${key}.`)
    });
    if (stored === undefined) {
      return undefined;
    }
    const { email: _old, ...rest } = license;
    return stored ? { ...rest, email: stored } : (rest as License);
  }

  if (input === "d") {
    const ok = await ui.confirm({
      title: `Delete ${key}?`,
      body: ["The license is removed for good. To stop it but keep it, revoke it instead."],
      danger: true
    });
    if (!ok) {
      return undefined;
    }
    const done = await ui.run("Deleting", (api, signal) => api.deleteLicense(key, signal), { needs: WRITE, done: `Deleted ${key}.` });
    return done ? null : undefined;
  }
  return undefined;
}
