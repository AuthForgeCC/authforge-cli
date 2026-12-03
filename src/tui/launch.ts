import { render, type Instance } from "ink";
import { createElement } from "react";
import { Exit } from "../core/errors.js";
import type { Services } from "../core/services.js";
import { App } from "./app.js";

export interface MountOptions {
  /** For tests: write every frame in full instead of repainting in place. */
  debug?: boolean;
}

/** Draws the interactive mode on the streams `services` was given. */
export function mountTui(services: Services, options: MountOptions = {}): Instance {
  const { stdout, stderr, stdin } = services.io;
  return render(createElement(App, { services }), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    // The app handles Ctrl+C itself, so a dialog can be left with it too.
    exitOnCtrlC: false,
    patchConsole: false,
    ...(options.debug
      ? { debug: true }
      : {
          // A screen of its own: the scrollback is as it was after leaving.
          alternateScreen: true,
          incrementalRendering: true
        })
  });
}

/** Runs the interactive mode until the user leaves it. Answers the exit code. */
export async function launchTui(services: Services): Promise<number> {
  const instance = mountTui(services);
  const onAbort = (): void => instance.unmount();
  services.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await instance.waitUntilExit();
    if (services.signal.aborted) {
      return Exit.interrupted;
    }
    return typeof result === "number" ? result : Exit.ok;
  } finally {
    services.signal.removeEventListener("abort", onAbort);
  }
}
