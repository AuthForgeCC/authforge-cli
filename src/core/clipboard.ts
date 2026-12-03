import { spawn } from "node:child_process";

function pipeTo(command: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
      child.stdin.on("error", () => resolve(false));
      child.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
}

/** The escape sequence that asks the terminal itself to copy (works over SSH). */
export function osc52(text: string): string {
  return `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
}

/**
 * Copies text to the clipboard: with the platform's own tool where there is
 * one, otherwise by asking the terminal (OSC 52). Resolves false when neither
 * could be tried, so the caller can say so instead of claiming it worked.
 */
export async function copyToClipboard(
  text: string,
  options: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    /** Writes to the terminal, for the OSC 52 fallback. */
    write?: (sequence: string) => void;
  } = {}
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
  if (!remote) {
    if (platform === "win32" && (await pipeTo("clip.exe", [], text))) {
      return true;
    }
    if (platform === "darwin" && (await pipeTo("pbcopy", [], text))) {
      return true;
    }
    if (platform === "linux") {
      if (env.WAYLAND_DISPLAY && (await pipeTo("wl-copy", [], text))) {
        return true;
      }
      if (env.DISPLAY && (await pipeTo("xclip", ["-selection", "clipboard"], text))) {
        return true;
      }
      if (env.WSL_DISTRO_NAME && (await pipeTo("clip.exe", [], text))) {
        return true;
      }
    }
  }
  if (options.write) {
    options.write(osc52(text));
    return true;
  }
  return false;
}
