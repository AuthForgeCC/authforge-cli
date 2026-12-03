import { spawn } from "node:child_process";

type Env = Record<string, string | undefined>;

/** A browser can plausibly be opened from here (not over SSH, not in CI, not headless Linux). */
export function canOpenBrowser(env: Env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY) {
    return false;
  }
  if (platform === "win32" || platform === "darwin") {
    return true;
  }
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME);
}

/**
 * Opens a web page in the user's browser. Only http(s) URLs are handed to the
 * system: the address comes from a server answer, and a `file:` or custom
 * scheme must never reach the shell's "open".
 */
export function openInBrowser(
  url: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.resolve(false);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return Promise.resolve(false);
  }
  if (!canOpenBrowser(env, platform)) {
    return Promise.resolve(false);
  }
  let command: string;
  let args: string[];
  if (platform === "win32") {
    // Not `cmd /c start`: cmd would interpret `&` and `^` in the URL.
    command = "rundll32";
    args = ["url.dll,FileProtocolHandler", parsed.href];
  } else if (platform === "darwin") {
    command = "open";
    args = [parsed.href];
  } else if (env.WSL_DISTRO_NAME) {
    command = "wslview";
    args = [parsed.href];
  } else {
    command = "xdg-open";
    args = [parsed.href];
  }
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
