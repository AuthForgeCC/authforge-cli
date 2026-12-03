// Pure helpers under the screens: editing a line of text, keeping a selection
// in view, and laying text out to a width. No React here, so they are tested
// directly.

import { stripAnsi } from "../core/style.js";
import { padEnd, truncate, width } from "../core/width.js";

export interface EditState {
  value: string;
  /** Index into the characters of `value`, 0 to length. */
  cursor: number;
}

/** The keys a text field understands, as Ink reports them. */
export interface EditKey {
  leftArrow?: boolean;
  rightArrow?: boolean;
  home?: boolean;
  end?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

function clean(text: string): string {
  // One line, no control characters: this goes into a request or onto the screen.
  // eslint-disable-next-line no-control-regex
  return stripAnsi(text).replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

export function insertText(state: EditState, text: string, max = 512): EditState {
  const chars = [...state.value];
  const added = [...clean(text)].slice(0, Math.max(0, max - chars.length));
  chars.splice(state.cursor, 0, ...added);
  return { value: chars.join(""), cursor: state.cursor + added.length };
}

/** Applies one key press to a line of text. Unknown keys leave it alone. */
export function editText(state: EditState, input: string, key: EditKey, max = 512): EditState {
  const chars = [...state.value];
  const { cursor } = state;
  if (key.leftArrow) {
    return { ...state, cursor: Math.max(0, cursor - 1) };
  }
  if (key.rightArrow) {
    return { ...state, cursor: Math.min(chars.length, cursor + 1) };
  }
  if (key.home || (key.ctrl && input === "a")) {
    return { ...state, cursor: 0 };
  }
  if (key.end || (key.ctrl && input === "e")) {
    return { ...state, cursor: chars.length };
  }
  if (key.ctrl && input === "u") {
    return { value: chars.slice(cursor).join(""), cursor: 0 };
  }
  if (key.ctrl && input === "k") {
    return { value: chars.slice(0, cursor).join(""), cursor };
  }
  if (key.ctrl && input === "w") {
    let start = cursor;
    while (start > 0 && chars[start - 1] === " ") {
      start -= 1;
    }
    while (start > 0 && chars[start - 1] !== " ") {
      start -= 1;
    }
    chars.splice(start, cursor - start);
    return { value: chars.join(""), cursor: start };
  }
  // Terminals disagree on which of the two the Backspace key sends.
  if (key.backspace || key.delete) {
    if (cursor === 0) {
      return state;
    }
    chars.splice(cursor - 1, 1);
    return { value: chars.join(""), cursor: cursor - 1 };
  }
  if (key.ctrl || key.meta || input === "") {
    return state;
  }
  return insertText(state, input, max);
}

/**
 * A text field drawn into `fieldWidth` cells, scrolled so the cursor shows.
 * `paintCursor` marks the character under the cursor.
 */
export function drawInput(state: EditState, fieldWidth: number, paintCursor: (char: string) => string): string {
  const chars = [...state.value];
  const room = Math.max(4, fieldWidth);
  let start = 0;
  // Scroll by characters until the cursor (plus its own cell) fits.
  while (width(chars.slice(start, state.cursor).join("")) > room - 1) {
    start += 1;
  }
  let end = state.cursor;
  while (end < chars.length && width(chars.slice(start, end + 1).join("")) <= room - 1) {
    end += 1;
  }
  const before = chars.slice(start, state.cursor).join("");
  const under = chars[state.cursor] ?? "";
  const after = chars.slice(state.cursor + 1, Math.max(end, state.cursor + 1)).join("");
  return `${before}${paintCursor(under)}${after}`;
}

/** The first visible row of a list of `count` rows, so that `index` stays in view. */
export function scrollTop(index: number, top: number, visible: number, count: number): number {
  if (visible <= 0 || count <= visible) {
    return 0;
  }
  let next = top;
  if (index < next) {
    next = index;
  } else if (index >= next + visible) {
    next = index - visible + 1;
  }
  return Math.max(0, Math.min(next, count - visible));
}

/** Moves a selection by `delta`, staying inside 0..count-1. */
export function moveIndex(index: number, delta: number, count: number): number {
  if (count <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(count - 1, index + delta));
}

/** `left` and `right` on one line of `total` cells; `right` is dropped when both do not fit. */
export function spread(left: string, right: string, total: number): string {
  const gap = total - width(left) - width(right);
  if (right === "" || gap < 2) {
    return left;
  }
  return `${left}${" ".repeat(gap)}${right}`;
}

/** Plain text cut and padded to exactly `cells`. */
export function cell(text: string, cells: number, ellipsis: string): string {
  return padEnd(truncate(text, cells, ellipsis), cells);
}

/** Centres plain or styled text in `total` cells. */
export function centre(text: string, total: number): string {
  const space = Math.max(0, total - width(text));
  return `${" ".repeat(Math.floor(space / 2))}${text}`;
}
