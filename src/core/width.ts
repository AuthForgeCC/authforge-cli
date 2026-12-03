import stringWidth from "string-width";

/** Terminal columns a string occupies; ANSI colour codes count as nothing. */
export function width(text: string): number {
  return stringWidth(text);
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Cuts plain text (no ANSI codes) to at most `max` columns, ending in the
 * ellipsis when something was cut. Works on whole graphemes, so an emoji or a
 * wide CJK character is never split.
 */
export function truncate(text: string, max: number, ellipsis = "…"): string {
  if (max <= 0) {
    return "";
  }
  if (width(text) <= max) {
    return text;
  }
  const room = max - width(ellipsis);
  if (room <= 0) {
    return ellipsis.slice(0, max);
  }
  let out = "";
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const w = width(segment);
    if (used + w > room) {
      break;
    }
    out += segment;
    used += w;
  }
  return out.trimEnd() + ellipsis;
}

/** Keeps both ends: `A3K9-…-QHDT`. For identifiers whose tail matters. */
export function truncateMiddle(text: string, max: number, ellipsis = "…"): string {
  if (width(text) <= max) {
    return text;
  }
  const room = max - width(ellipsis);
  if (room < 2) {
    return truncate(text, max, ellipsis);
  }
  const head = Math.ceil(room / 2);
  const tail = Math.floor(room / 2);
  return text.slice(0, head) + ellipsis + text.slice(text.length - tail);
}

export function padEnd(text: string, target: number): string {
  const gap = target - width(text);
  return gap > 0 ? text + " ".repeat(gap) : text;
}

export function padStart(text: string, target: number): string {
  const gap = target - width(text);
  return gap > 0 ? " ".repeat(gap) + text : text;
}

/** Wraps plain text to `max` columns on spaces; long words are left whole. */
export function wrapText(text: string, max: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.trim() === "") {
      lines.push("");
      continue;
    }
    const indent = /^\s*/.exec(paragraph)?.[0] ?? "";
    let line = indent;
    for (const word of paragraph.trim().split(/\s+/)) {
      const candidate = line.trim() === "" ? indent + word : `${line} ${word}`;
      if (width(candidate) > max && line.trim() !== "") {
        lines.push(line);
        line = indent + word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}
