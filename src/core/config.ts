import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliError } from "./errors.js";

export const DEFAULT_API_URL = "https://api.authforge.cc";
export const DASHBOARD_URL = "https://app.authforge.cc";
export const DOCS_URL = "https://docs.authforge.cc";
export const STATUS_URL = "https://authforge.cc/status/";

type Env = Record<string, string | undefined>;

/** Where the key is kept. */
export type StorageKind = "keychain" | "file";

/** What is remembered about the signed-in key. Never the key itself. */
export interface SessionMeta {
  storage: StorageKind;
  /** `af_live_3f9a`: enough to recognise the key on the API Keys page. */
  prefix: string | null;
  scopes: string[];
  expiresAt: string | null;
  savedAt: string;
}

export interface DefaultApp {
  id: string;
  name: string;
}

interface HostConfig {
  session?: SessionMeta;
  defaultApp?: DefaultApp;
}

interface ConfigFile {
  version: 1;
  hosts: Record<string, HostConfig>;
}

export function configDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  const override = env.AUTHFORGE_CONFIG_DIR;
  if (override !== undefined && override !== "") {
    return override;
  }
  if (platform === "win32") {
    const appData = env.APPDATA;
    return join(appData && appData !== "" ? appData : join(homedir(), "AppData", "Roaming"), "authforge");
  }
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg && xdg !== "" ? xdg : join(homedir(), ".config"), "authforge");
}

/**
 * The API address. Anything but https is refused unless it is this machine:
 * the key travels in a header, and must not cross a network in clear text.
 */
export function resolveApiUrl(env: Env): string {
  const raw = env.AUTHFORGE_API_URL;
  if (raw === undefined || raw === "") {
    return DEFAULT_API_URL;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError({
      code: "bad_api_url",
      message: `AUTHFORGE_API_URL is not a URL: ${raw}`,
      hint: `Unset it to use ${DEFAULT_API_URL}.`
    });
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new CliError({
      code: "bad_api_url",
      message: "AUTHFORGE_API_URL must use https.",
      hint: "Plain http is only accepted for localhost, so a key is never sent unencrypted."
    });
  }
  return url.origin;
}

/** The name sessions and keychain entries are filed under: the API's host. */
export function hostKey(apiUrl: string): string {
  return new URL(apiUrl).host;
}

async function writeFileAtomic(path: string, data: string, mode: number): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, data, { mode });
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Non-secret settings: which app is the default, and what the stored key may do. */
export class ConfigStore {
  readonly dir: string;
  readonly path: string;
  private readonly host: string;
  private cache: ConfigFile | null = null;

  constructor(dir: string, apiUrl: string) {
    this.dir = dir;
    this.path = join(dir, "config.json");
    this.host = hostKey(apiUrl);
  }

  private async load(): Promise<ConfigFile> {
    if (this.cache) {
      return this.cache;
    }
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache = { version: 1, hosts: {} };
        return this.cache;
      }
      throw new CliError({
        code: "config_unreadable",
        message: `Could not read ${this.path}: ${(error as Error).message}`,
        cause: error
      });
    }
    try {
      const parsed = JSON.parse(text) as Partial<ConfigFile>;
      this.cache = {
        version: 1,
        hosts: parsed.hosts !== null && typeof parsed.hosts === "object" ? parsed.hosts : {}
      };
    } catch {
      throw new CliError({
        code: "config_corrupt",
        message: `${this.path} is not valid JSON.`,
        hint: "Delete the file and run `authforge login` again."
      });
    }
    return this.cache;
  }

  private async update(change: (host: HostConfig) => void): Promise<void> {
    const file = await this.load();
    const host = file.hosts[this.host] ?? {};
    change(host);
    file.hosts[this.host] = host;
    await ensureDir(this.dir);
    await writeFileAtomic(this.path, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  }

  async session(): Promise<SessionMeta | null> {
    const session = (await this.load()).hosts[this.host]?.session;
    if (!session || (session.storage !== "keychain" && session.storage !== "file")) {
      return null;
    }
    return {
      storage: session.storage,
      prefix: typeof session.prefix === "string" ? session.prefix : null,
      scopes: Array.isArray(session.scopes) ? session.scopes.filter((s) => typeof s === "string") : [],
      expiresAt: typeof session.expiresAt === "string" ? session.expiresAt : null,
      savedAt: typeof session.savedAt === "string" ? session.savedAt : ""
    };
  }

  async setSession(session: SessionMeta | null): Promise<void> {
    await this.update((host) => {
      if (session === null) {
        delete host.session;
      } else {
        host.session = session;
      }
    });
  }

  async defaultApp(): Promise<DefaultApp | null> {
    const app = (await this.load()).hosts[this.host]?.defaultApp;
    return app && typeof app.id === "string" && app.id !== ""
      ? { id: app.id, name: typeof app.name === "string" ? app.name : app.id }
      : null;
  }

  async setDefaultApp(app: DefaultApp | null): Promise<void> {
    await this.update((host) => {
      if (app === null) {
        delete host.defaultApp;
      } else {
        host.defaultApp = app;
      }
    });
  }
}

export { writeFileAtomic };
