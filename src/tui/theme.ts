import type { Style } from "../core/style.js";

/**
 * The interactive mode draws with the same palette and symbols as the plain
 * output. Everything on screen is text styled here, so the no-colour mode is
 * the same code path with every painter turned off.
 */
export interface Theme extends Style {
  inverse(text: string): string;
  /** The character under the cursor of a text field. */
  cursor(text: string): string;
  /** A horizontal rule `width` cells wide. */
  rule(width: number): string;
  /** `●` or `○`, coloured by whether the thing is healthy. */
  dot(state: "good" | "bad" | "warn" | "off"): string;
}

export function createTheme(style: Style): Theme {
  const colour = style.level > 0;
  return {
    ...style,
    inverse: (text) => (colour && text !== "" ? `\u001b[7m${text}\u001b[27m` : text),
    // Without colour there is no inverse video to mark the cursor with.
    cursor: (text) => (colour ? `\u001b[7m${text === "" ? " " : text}\u001b[27m` : `${text}_`),
    rule: (width) => style.dim(style.sym.line.repeat(Math.max(0, width))),
    dot: (state) => {
      switch (state) {
        case "good":
          return style.green(style.sym.bullet);
        case "bad":
          return style.red(style.sym.bullet);
        case "warn":
          return style.yellow(style.sym.bullet);
        default:
          return style.dim(style.sym.hollow);
      }
    }
  };
}
