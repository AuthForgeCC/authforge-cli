import { UsageError } from "./errors.js";

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000
};

/** `90s`, `15m`, `1h`, `7d`, `2w`, and sums such as `1h30m`. */
export function parseDuration(input: string): number | null {
  const text = input.trim().toLowerCase();
  if (text === "") {
    return null;
  }
  const pattern = /(\d+(?:\.\d+)?)\s*([smhdw])/g;
  let total = 0;
  let consumed = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index !== consumed) {
      return null;
    }
    total += Number(match[1]) * (UNIT_MS[match[2] ?? ""] ?? 0);
    consumed = match.index + match[0].length;
  }
  if (consumed !== text.length || total <= 0) {
    return null;
  }
  return Math.round(total);
}

/**
 * A point in the past given either as a duration back from now (`1h`, `2d`)
 * or as a date or date-time. Returns an ISO 8601 UTC string.
 */
export function parseSince(input: string, now: Date, flag: string): string {
  const duration = parseDuration(input);
  if (duration !== null) {
    return new Date(now.getTime() - duration).toISOString();
  }
  const at = Date.parse(input);
  if (Number.isNaN(at)) {
    throw new UsageError(`${flag}: "${input}" is not a time.`, {
      hint: "Use a duration such as 30m, 1h or 7d, or a date such as 2026-12-01 or 2026-12-01T09:00:00Z."
    });
  }
  return new Date(at).toISOString();
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A license expiry as the user typed it. Passed to the API as it is when it is
 * a date or date-time (the API accepts `2026-12-31`, `2026-12-31T23:59:59` and
 * a date-time with an offset, and decides what a bare date means).
 */
export function parseExpiryInput(input: string, flag: string): string {
  const text = input.trim();
  if (DATE_ONLY.test(text)) {
    const at = Date.parse(`${text}T00:00:00Z`);
    if (!Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === text) {
      return text;
    }
  } else if (!Number.isNaN(Date.parse(text)) && /^\d{4}-\d{2}-\d{2}T/.test(text)) {
    return text;
  }
  throw new UsageError(`${flag}: "${input}" is not a date.`, {
    hint: "Use 2026-12-31, 2026-12-31T23:59:59 (UTC) or a date-time with an offset such as 2026-12-31T18:00:00-05:00."
  });
}

export function parsePositiveInt(input: string, flag: string, range: { min: number; max: number }): number {
  const value = Number(input);
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new UsageError(`${flag} must be a whole number from ${range.min} to ${range.max}.`);
  }
  return value;
}

/** `3 s`, `5 min`, `2 h`, `12 d`: how long ago, or how far ahead. */
export function formatSpan(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < 60_000) {
    return `${Math.max(1, Math.round(abs / 1_000))} s`;
  }
  if (abs < 3_600_000) {
    return `${Math.round(abs / 60_000)} min`;
  }
  if (abs < 48 * 3_600_000) {
    return `${Math.round(abs / 3_600_000)} h`;
  }
  return `${Math.round(abs / 86_400_000)} d`;
}

export function relativeTime(iso: string | null | undefined, now: Date): string {
  if (!iso) {
    return "";
  }
  const at = Date.parse(iso);
  if (Number.isNaN(at)) {
    return "";
  }
  const delta = at - now.getTime();
  return delta >= 0 ? `in ${formatSpan(delta)}` : `${formatSpan(delta)} ago`;
}

/** `2026-12-03` */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : new Date(at).toISOString().slice(0, 10);
}

/** `2026-12-03 09:00 UTC` */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  const at = Date.parse(iso);
  if (Number.isNaN(at)) {
    return iso;
  }
  const text = new Date(at).toISOString();
  return `${text.slice(0, 10)} ${text.slice(11, 16)} UTC`;
}

/** The wall-clock time of a log row in the user's own time zone: `09:00:04`. */
export function formatClock(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return iso;
  }
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/**
 * The day and wall-clock time of a log row, both in the user's own time zone:
 * `2026-12-03 19:40:45`. The day is not the one in the timestamp, which is
 * UTC: in the evening west of Greenwich that is already tomorrow.
 */
export function formatLocalDateTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return iso;
  }
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${formatClock(iso)}`;
}

/** `m:ss`, for the pairing countdown. */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${formatNumber(count)} ${count === 1 ? singular : pluralForm}`;
}
