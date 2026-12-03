import { randomUUID } from "node:crypto";
import { usePaste } from "ink";
import { useRef, useState, type ReactNode } from "react";
import type { License } from "../../api/types.js";
import { sanitizeInline } from "../../core/style.js";
import { formatDate, parseExpiryInput, plural } from "../../core/time.js";
import { padEnd } from "../../core/width.js";
import { drawInput, editText, insertText, moveIndex, type EditState } from "../text.js";
import { Frame, Lines, useScreenKeys, useUi, type AppTarget, type Hint } from "../ui.js";

const DAY_MS = 86_400_000;

interface Field {
  name: "quantity" | "expires" | "devices" | "label" | "email";
  label: string;
  hint: string;
  initial: string;
}

const FIELDS: Field[] = [
  { name: "quantity", label: "How many", hint: "1 to 100", initial: "1" },
  { name: "expires", label: "Expires", hint: "never, a number of days (30d), or a date (2027-01-31)", initial: "never" },
  { name: "devices", label: "Devices", hint: "1 to 16 per license, or unlimited", initial: "1" },
  { name: "label", label: "Label", hint: "optional: a note for yourself", initial: "" },
  { name: "email", label: "Email", hint: "optional: the customer, for the customer portal", initial: "" }
];

const FORM_HINTS: Hint[] = [
  { keys: "↑↓", label: "field", help: "Move between the fields (also tab)" },
  { keys: "⏎", label: "create", help: "Create the licenses" },
  { keys: "esc", label: "cancel", help: "Back to the list without creating anything" }
];

const DONE_HINTS: Hint[] = [
  { keys: "c", label: "copy", help: "Copy the new keys, one per line" },
  { keys: "⏎", label: "done", help: "Back to the list" }
];

type Values = Record<Field["name"], string>;

/** Reads the form. Answers the request, or which field is wrong and why. */
export function readForm(
  values: Values,
  now: Date
):
  | { ok: true; quantity: number; expiresAt: string | null; devices: number; unlimited: boolean; label: string; email: string }
  | { ok: false; field: Field["name"]; message: string } {
  const quantity = Number(values.quantity.trim());
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    return { ok: false, field: "quantity", message: "A whole number from 1 to 100." };
  }
  const expires = values.expires.trim().toLowerCase();
  let expiresAt: string | null = null;
  if (expires !== "" && expires !== "never") {
    const days = /^\+?(\d{1,5})\s*d?$/.exec(expires);
    if (days) {
      const count = Number(days[1]);
      if (count < 1 || count > 36_500) {
        return { ok: false, field: "expires", message: "Between 1 and 36,500 days." };
      }
      expiresAt = new Date(now.getTime() + count * DAY_MS).toISOString();
    } else {
      try {
        expiresAt = parseExpiryInput(values.expires.trim(), "Expires");
      } catch {
        return { ok: false, field: "expires", message: "Write never, a number of days such as 30d, or a date such as 2027-01-31." };
      }
    }
  }
  const devicesText = values.devices.trim().toLowerCase();
  const unlimited = devicesText === "unlimited" || devicesText === "any";
  const devices = unlimited ? 1 : Number(devicesText);
  if (!unlimited && (!Number.isInteger(devices) || devices < 1 || devices > 16)) {
    return { ok: false, field: "devices", message: "A whole number from 1 to 16, or unlimited." };
  }
  const label = values.label.trim();
  if (label.length > 128) {
    return { ok: false, field: "label", message: "At most 128 characters." };
  }
  const email = values.email.trim();
  if (email !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, field: "email", message: "That is not an email address." };
  }
  return { ok: true, quantity, expiresAt, devices, unlimited, label, email };
}

export function NewLicenseScreen({ app }: { app: AppTarget }): ReactNode {
  const ui = useUi();
  const { theme } = ui;
  const [edits, setEdits] = useState<EditState[]>(() => FIELDS.map((field) => ({ value: field.initial, cursor: [...field.initial].length })));
  const [focus, setFocus] = useState(0);
  const [problem, setProblem] = useState<{ field: Field["name"]; message: string } | null>(null);
  const [created, setCreated] = useState<License[] | null>(null);
  const [sending, setSending] = useState(false);
  // One key for the whole form: pressing enter twice never issues twice.
  const idempotencyKey = useRef(randomUUID());

  const setEdit = (index: number, next: EditState): void => {
    setEdits(edits.map((edit, i) => (i === index ? next : edit)));
  };

  const submit = async (): Promise<void> => {
    const values = Object.fromEntries(FIELDS.map((field, i) => [field.name, edits[i]?.value ?? ""])) as Values;
    const form = readForm(values, ui.now());
    if (!form.ok) {
      setProblem({ field: form.field, message: form.message });
      setFocus(FIELDS.findIndex((field) => field.name === form.field));
      return;
    }
    setProblem(null);
    setSending(true);
    const result = await ui.run(
      form.quantity === 1 ? "Creating the license" : `Creating ${form.quantity} licenses`,
      (api, signal) =>
        api.createLicenses(
          {
            appId: app.appId,
            quantity: form.quantity,
            expiresAt: form.expiresAt,
            maxHwidSlots: form.devices,
            ...(form.unlimited ? { unlimitedHwidSlots: true } : {}),
            ...(form.label ? { label: form.label } : {}),
            ...(form.email ? { email: form.email } : {})
          },
          idempotencyKey.current,
          signal
        ),
      { needs: ["write:licenses"] }
    );
    setSending(false);
    if (result) {
      for (const name of [...ui.cache.keys()]) {
        if (name.startsWith(`licenses:${app.appId}:`)) {
          ui.cache.delete(name);
        }
      }
      ui.refreshAccount();
      setCreated(result.licenses);
    }
  };

  useScreenKeys(
    "New license",
    created ? DONE_HINTS : FORM_HINTS,
    (input, key) => {
      if (created) {
        if (input === "c") {
          ui.copy(created.map((license) => license.licenseKey).join("\n"), created.length === 1 ? "the key" : `${created.length} keys`);
        } else if (key.return || key.escape) {
          ui.pop();
        } else {
          return false;
        }
        return true;
      }
      if (key.escape) {
        ui.pop();
      } else if (sending) {
        return true;
      } else if (key.return) {
        void submit();
      } else if (key.upArrow || (key.tab && key.shift)) {
        setFocus(moveIndex(focus, -1, FIELDS.length));
      } else if (key.downArrow || key.tab) {
        setFocus(moveIndex(focus, 1, FIELDS.length));
      } else {
        setProblem(null);
        setEdit(focus, editText(edits[focus] as EditState, input, key, 200));
      }
      return true;
    },
    { typing: !created }
  );
  usePaste((text) => setEdit(focus, insertText(edits[focus] as EditState, text, 200)), { isActive: !created && ui.modal === null });

  let lines: string[];
  if (created) {
    const first = created[0];
    lines = [
      "",
      `  ${theme.green(theme.sym.tick)} Created ${plural(created.length, "license")} for ${sanitizeInline(app.name)}`,
      `    ${theme.dim(`expires ${first?.expiresAt ? formatDate(first.expiresAt) : "never"}`)}`,
      "",
      ...created.map((license) => `    ${theme.bold(license.licenseKey)}`)
    ];
  } else {
    const labelWidth = Math.max(...FIELDS.map((field) => field.label.length));
    const fieldWidth = Math.max(16, Math.min(40, ui.columns - labelWidth - 12));
    lines = ["", `  ${theme.bold("New licenses")} ${theme.dim(`for ${sanitizeInline(app.name)}`)}`, ""];
    FIELDS.forEach((field, i) => {
      const active = i === focus;
      const edit = edits[i] as EditState;
      const value = active ? drawInput(edit, fieldWidth, theme.cursor) : edit.value === "" ? theme.dim(theme.sym.dash) : edit.value;
      lines.push(
        `  ${active ? theme.accent(theme.sym.pointer) : " "} ${active ? theme.bold(padEnd(field.label, labelWidth)) : theme.dim(padEnd(field.label, labelWidth))}  ${value}`
      );
      if (problem?.field === field.name) {
        lines.push(`    ${" ".repeat(labelWidth)}  ${theme.red(problem.message)}`);
      } else if (active) {
        lines.push(`    ${" ".repeat(labelWidth)}  ${theme.dim(field.hint)}`);
      }
    });
  }

  return (
    <Frame crumbs={[sanitizeInline(app.name), "Licenses", "New"]} hints={created ? DONE_HINTS : FORM_HINTS}>
      <Lines lines={lines} width={ui.columns} height={ui.bodyHeight} />
    </Frame>
  );
}
