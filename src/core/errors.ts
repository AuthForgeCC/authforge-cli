/**
 * Exit codes, so a script can tell why a command failed without reading text.
 * Documented in the README and on the docs page; do not renumber.
 */
export const Exit = {
  ok: 0,
  /** Anything not covered below, including a declined confirmation. */
  failure: 1,
  /** Bad command line: unknown command or flag, missing argument. */
  usage: 2,
  /** Not signed in, key expired or revoked, or the key lacks a scope. */
  auth: 3,
  /** The app, license or webhook does not exist or is not this account's. */
  notFound: 4,
  /** Rate limited or over a daily quota. */
  rateLimited: 5,
  /** The account has no credits for a billed action. */
  noCredits: 6,
  /** The API could not be reached, or answered with a server error. */
  unavailable: 7,
  /** Interrupted with Ctrl+C. */
  interrupted: 130
} as const;

export type ExitCode = (typeof Exit)[keyof typeof Exit];

export interface CliErrorInit {
  /** Stable machine code, e.g. `insufficient_scope`. Appears in `--json` errors. */
  code: string;
  message: string;
  /** What to do next, as one or more lines. */
  hint?: string;
  exitCode?: ExitCode;
  /** HTTP status when the error came from the API. */
  status?: number;
  cause?: unknown;
}

/** An error that is shown to the user as it is: message, then what to do next. */
export class CliError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  readonly exitCode: ExitCode;
  readonly status: number | undefined;

  constructor(init: CliErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "CliError";
    this.code = init.code;
    this.hint = init.hint;
    this.exitCode = init.exitCode ?? Exit.failure;
    this.status = init.status;
  }
}

/** A mistake on the command line. Rendered with a pointer to `--help`. */
export class UsageError extends CliError {
  /** The command the user was trying to run, for the "see --help" line. */
  readonly commandPath: string[] | undefined;

  constructor(message: string, options: { hint?: string; commandPath?: string[] } = {}) {
    super({ code: "usage", message, hint: options.hint, exitCode: Exit.usage });
    this.name = "UsageError";
    this.commandPath = options.commandPath;
  }
}

/** The user declined a confirmation. Not a failure worth a red message. */
export class CancelledError extends CliError {
  constructor(message = "Cancelled.") {
    super({ code: "cancelled", message, exitCode: Exit.failure });
    this.name = "CancelledError";
  }
}

export class InterruptedError extends CliError {
  constructor() {
    super({ code: "interrupted", message: "Interrupted.", exitCode: Exit.interrupted });
    this.name = "InterruptedError";
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}
