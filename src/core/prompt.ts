import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { CancelledError, InterruptedError, UsageError } from "./errors.js";
import type { Io } from "./io.js";

/** Reads one line typed by the user. The question goes to stderr. */
async function ask(io: Io, question: string): Promise<string> {
  io.cleanup();
  const rl = createInterface({ input: io.stdin, output: io.stderr as NodeJS.WritableStream, terminal: true });
  let interrupted = false;
  rl.on("SIGINT", () => {
    interrupted = true;
    rl.close();
  });
  try {
    const answer = await rl.question(question);
    return answer.trim();
  } catch (error) {
    if (interrupted) {
      io.error("");
      throw new InterruptedError();
    }
    throw error;
  } finally {
    rl.close();
  }
}

/**
 * Reads one line that must not appear on the screen (a secret). The question
 * goes to stderr; what is typed is echoed nowhere. Needs a terminal: a secret
 * is not read from a pipe, where it would have come from a file or a history.
 */
export async function askSecret(io: Io, question: string): Promise<string> {
  if (!io.canPrompt) {
    throw new UsageError("This asks for a secret, and there is no terminal to ask on.");
  }
  io.cleanup();
  io.stderr.write(question);
  // readline echoes to its output; this one goes nowhere.
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: io.stdin, output: silent, terminal: true });
  let interrupted = false;
  rl.on("SIGINT", () => {
    interrupted = true;
    rl.close();
  });
  try {
    const answer = await rl.question("");
    return answer.trim();
  } catch (error) {
    if (interrupted) {
      throw new InterruptedError();
    }
    throw error;
  } finally {
    rl.close();
    io.stderr.write("\n");
  }
}

/**
 * Asks before something that cannot be undone. `--yes` answers for the user;
 * without a terminal (or with `--no-input`) the command stops and says how to
 * go ahead, rather than guessing.
 */
export async function confirm(
  io: Io,
  question: string,
  options: { yes: boolean; flagHint?: string }
): Promise<void> {
  if (options.yes) {
    return;
  }
  if (!io.canPrompt) {
    throw new UsageError("This needs a confirmation, and there is no terminal to ask on.", {
      hint: options.flagHint ?? "Pass --yes to go ahead."
    });
  }
  const answer = await ask(io, `${io.err.yellow("?")} ${question} ${io.err.dim("[y/N]")} `);
  if (!/^y(es)?$/i.test(answer)) {
    throw new CancelledError();
  }
}

/** For the gravest actions: the user types the name of the thing to confirm. */
export async function confirmByTyping(
  io: Io,
  options: { yes: boolean; warning: string; expected: string; noun: string }
): Promise<void> {
  if (options.yes) {
    return;
  }
  if (!io.canPrompt) {
    throw new UsageError("This needs a confirmation, and there is no terminal to ask on.", {
      hint: "Pass --yes to go ahead."
    });
  }
  io.error(`${io.err.yellow(io.err.sym.warning)} ${options.warning}`);
  const answer = await ask(
    io,
    `${io.err.yellow("?")} Type the ${options.noun} ${io.err.bold(options.expected)} to confirm: `
  );
  if (answer !== options.expected) {
    throw new CancelledError(answer === "" ? "Cancelled." : "That does not match. Nothing was changed.");
  }
}

export interface Choice<T> {
  label: string;
  value: T;
  hint?: string;
  checked?: boolean;
}

interface Keypress {
  name?: string;
  ctrl?: boolean;
  sequence?: string;
}

/** A list driven by the arrow keys. With `multiple`, space ticks entries. */
async function pick<T>(
  io: Io,
  message: string,
  choices: readonly Choice<T>[],
  multiple: boolean
): Promise<T[]> {
  io.cleanup();
  const { stdin, stderr } = io;
  const style = io.err;
  const checked = choices.map((choice) => choice.checked === true);
  let cursor = 0;
  let drawnLines = 0;
  const pageSize = Math.max(3, Math.min(choices.length, (stderr.rows ?? 24) - 4));

  const draw = (final: boolean): void => {
    const lines: string[] = [];
    if (final) {
      const picked = multiple
        ? choices.filter((_, i) => checked[i]).map((choice) => choice.label)
        : [choices[cursor]?.label ?? ""];
      lines.push(`${style.green(style.sym.tick)} ${message} ${style.dim(picked.join(", ") || "none")}`);
    } else {
      const keys = multiple
        ? `${style.sym.up}${style.sym.down} move, space toggle, a all, enter confirm`
        : `${style.sym.up}${style.sym.down} move, enter choose`;
      lines.push(`${style.yellow("?")} ${message} ${style.dim(`(${keys})`)}`);
      const first = Math.max(0, Math.min(cursor - Math.floor(pageSize / 2), choices.length - pageSize));
      choices.slice(first, first + pageSize).forEach((choice, offset) => {
        const index = first + offset;
        const active = index === cursor;
        const pointer = active ? style.accent(style.sym.pointer) : " ";
        const box = multiple ? `${checked[index] ? style.green("[x]") : "[ ]"} ` : "";
        const label = active ? style.bold(choice.label) : choice.label;
        const hint = choice.hint ? `  ${style.dim(choice.hint)}` : "";
        lines.push(`${pointer} ${box}${label}${hint}`);
      });
    }
    const up = drawnLines > 0 ? `\u001b[${drawnLines}A` : "";
    stderr.write(`${up}\r\u001b[J${lines.join("\n")}\n`);
    drawnLines = lines.length;
  };

  return new Promise<T[]>((resolve, reject) => {
    emitKeypressEvents(stdin);
    stdin.setRawMode?.(true);
    stdin.resume();
    stderr.write("\u001b[?25l");

    const finish = (action: () => void): void => {
      stdin.off("keypress", onKey);
      stdin.setRawMode?.(false);
      stdin.pause();
      stderr.write("\u001b[?25h");
      action();
    };

    const onKey = (_: string | undefined, key: Keypress): void => {
      const name = key.name ?? "";
      if (key.ctrl && name === "c") {
        finish(() => reject(new InterruptedError()));
        return;
      }
      if (name === "escape") {
        finish(() => reject(new CancelledError()));
        return;
      }
      if (name === "up" || name === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
      } else if (name === "down" || name === "j") {
        cursor = (cursor + 1) % choices.length;
      } else if (multiple && name === "space") {
        checked[cursor] = !checked[cursor];
      } else if (multiple && name === "a") {
        const all = checked.every(Boolean);
        checked.fill(!all);
      } else if (name === "return" || name === "enter") {
        finish(() => {
          draw(true);
          resolve(
            multiple
              ? choices.filter((_, i) => checked[i]).map((choice) => choice.value)
              : [(choices[cursor] as Choice<T>).value]
          );
        });
        return;
      } else {
        return;
      }
      draw(false);
    };

    stdin.on("keypress", onKey);
    draw(false);
  });
}

export async function select<T>(io: Io, message: string, choices: readonly Choice<T>[]): Promise<T> {
  const [value] = await pick(io, message, choices, false);
  return value as T;
}

export function multiSelect<T>(io: Io, message: string, choices: readonly Choice<T>[]): Promise<T[]> {
  return pick(io, message, choices, true);
}
