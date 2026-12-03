import type { Io } from "./io.js";
import { sanitizeInline, type Style } from "./style.js";
import { padEnd, truncate, truncateMiddle, width } from "./width.js";

export interface Column<Row> {
  header: string;
  /** Plain text for the cell. Sanitised and laid out here. */
  value: (row: Row) => string;
  /** Colours the cell's text, after it has been cut to fit. */
  paint?: (text: string, row: Row, style: Style) => string;
  align?: "left" | "right";
  /** May be shortened when the terminal is narrow. */
  shrink?: boolean;
  /** Shortened in the middle, keeping both ends (keys and IDs). */
  middle?: boolean;
  minWidth?: number;
  /**
   * Columns with a drop rank are removed, highest rank first, when shrinking
   * is not enough. Columns without one always stay.
   */
  drop?: number;
}

const GAP = 2;

interface Laid<Row> {
  column: Column<Row>;
  width: number;
}

function layout<Row>(columns: readonly Column<Row>[], cells: string[][], available: number): Laid<Row>[] {
  let laid: Laid<Row>[] = columns.map((column, index) => ({
    column,
    width: Math.max(width(column.header), ...cells.map((row) => width(row[index] ?? "")))
  }));
  const total = (list: Laid<Row>[]): number =>
    list.reduce((sum, item) => sum + item.width, 0) + GAP * Math.max(0, list.length - 1);

  for (;;) {
    let excess = total(laid) - available;
    if (excess <= 0) {
      return laid;
    }
    // Take width from the shrinkable columns, widest first, one column at a time.
    const shrinkable = laid
      .filter((item) => item.column.shrink)
      .sort((a, b) => b.width - a.width);
    for (const item of shrinkable) {
      const floor = Math.max(item.column.minWidth ?? 8, width(item.column.header));
      const take = Math.min(excess, Math.max(0, item.width - floor));
      item.width -= take;
      excess -= take;
      if (excess <= 0) {
        return laid;
      }
    }
    const droppable = laid.filter((item) => item.column.drop !== undefined);
    if (droppable.length === 0) {
      return laid;
    }
    const victim = droppable.reduce((a, b) => ((b.column.drop as number) > (a.column.drop as number) ? b : a));
    // Start again from natural widths without the dropped column.
    const keep = laid.filter((item) => item !== victim).map((item) => item.column);
    const keptIndexes = keep.map((column) => columns.indexOf(column));
    laid = keep.map((column, i) => ({
      column,
      width: Math.max(width(column.header), ...cells.map((row) => width(row[keptIndexes[i] as number] ?? "")))
    }));
  }
}

/**
 * A table for a terminal: aligned, coloured, and fitted to the window by
 * shortening and then dropping the least important columns.
 */
export function renderTable<Row>(
  rows: readonly Row[],
  columns: readonly Column<Row>[],
  options: { columns: number; style: Style }
): string[] {
  const { style } = options;
  const cells = rows.map((row) => columns.map((column) => sanitizeInline(column.value(row))));
  const laid = layout(columns, cells, options.columns);
  const indexes = laid.map((item) => columns.indexOf(item.column));

  // Padding goes outside the colour codes, so that trailing blanks can be
  // trimmed whether or not the cell is painted.
  const cell = (text: string, item: Laid<Row>, paint: (cut: string) => string): string => {
    const cut = item.column.middle
      ? truncateMiddle(text, item.width, style.sym.ellipsis)
      : truncate(text, item.width, style.sym.ellipsis);
    const blank = " ".repeat(Math.max(0, item.width - width(cut)));
    const painted = cut === "" ? "" : paint(cut);
    return item.column.align === "right" ? blank + painted : painted + blank;
  };
  const join = (parts: string[]): string => parts.join(" ".repeat(GAP)).trimEnd();

  const lines = [join(laid.map((item) => cell(item.column.header, item, style.dim)))];
  rows.forEach((row, r) => {
    lines.push(
      join(
        laid.map((item, i) =>
          cell(cells[r]?.[indexes[i] as number] ?? "", item, (cut) =>
            item.column.paint ? item.column.paint(cut, row, style) : cut
          )
        )
      )
    );
  });
  return lines;
}

/** The same rows for a pipe: tab-separated, nothing shortened, no header, no colour. */
export function renderTsv<Row>(rows: readonly Row[], columns: readonly Column<Row>[]): string[] {
  return rows.map((row) => columns.map((column) => sanitizeInline(column.value(row))).join("\t"));
}

/** Prints a table to a terminal, or tab-separated lines to a pipe. */
export function printTable<Row>(io: Io, rows: readonly Row[], columns: readonly Column<Row>[]): void {
  const lines = io.stdoutIsTTY
    ? renderTable(rows, columns, { columns: io.columns, style: io.out })
    : renderTsv(rows, columns);
  for (const line of lines) {
    io.print(line);
  }
}

export type Field = readonly [label: string, value: string | null | undefined];

/** `Label   value` pairs with the labels aligned. Empty values are left out. */
export function renderFields(fields: readonly Field[], style: Style, indent = ""): string[] {
  const shown = fields.filter((field): field is readonly [string, string] => !!field[1]);
  const labelWidth = Math.max(0, ...shown.map(([label]) => width(label)));
  return shown.flatMap(([label, value]) => {
    const [first = "", ...more] = value.split("\n");
    return [
      `${indent}${style.dim(padEnd(label, labelWidth))}  ${first}`,
      ...more.map((line) => `${indent}${" ".repeat(labelWidth)}  ${line}`)
    ];
  });
}

export function printFields(io: Io, fields: readonly Field[]): void {
  if (io.stdoutIsTTY) {
    for (const line of renderFields(fields, io.out)) {
      io.print(line);
    }
    return;
  }
  for (const [label, value] of fields) {
    if (value) {
      io.print(`${label}\t${sanitizeInline(value)}`);
    }
  }
}

/** `✓ text` on stdout: the one-line result of a command that changed something. */
export function printDone(io: Io, text: string): void {
  io.print(`${io.out.green(io.out.sym.tick)} ${text}`);
}

/** How a license or app status is coloured everywhere. */
export function paintStatus(status: string, text: string, style: Style): string {
  switch (status) {
    case "active":
    case "live":
    case "success":
    case "delivered":
    case "enabled":
      return style.green(text);
    case "revoked":
    case "failed":
    case "dead":
      return style.red(text);
    case "expired":
    case "paused":
    case "disabled":
    case "pending":
    case "retrying":
      return style.yellow(text);
    default:
      return text;
  }
}
