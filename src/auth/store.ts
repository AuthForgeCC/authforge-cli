import { execFile } from "node:child_process";
import { chmod, readFile, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { ensureDir, writeFileAtomic, type StorageKind } from "../core/config.js";
import { CliError } from "../core/errors.js";

/** One place a key can be kept. `account` is the API host. */
export interface SecretBackend {
  readonly kind: StorageKind;
  /** How to name it to the user: "Windows Credential Manager", "a file (…)". */
  readonly label: string;
  get(account: string): Promise<string | null>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
}

const SERVICE = "authforge";

export function keychainLabel(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "Windows Credential Manager";
  }
  if (platform === "darwin") {
    return "macOS Keychain";
  }
  return "the system keyring (Secret Service)";
}

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}

interface KeyringModule {
  Entry: new (service: string, account: string, options?: { linux?: { store?: string } }) => KeyringEntry;
}

/**
 * The OS credential store, through the optional native binding. Resolves null
 * when the binding is not installed or has no build for this platform; the
 * caller then falls back to the file.
 */
export async function loadKeychain(platform: NodeJS.Platform = process.platform): Promise<SecretBackend | null> {
  let keyring: KeyringModule;
  try {
    const loaded = (await import("@napi-rs/keyring")) as unknown as KeyringModule & { default?: KeyringModule };
    keyring = typeof loaded.Entry === "function" ? loaded : (loaded.default as KeyringModule);
    if (typeof keyring?.Entry !== "function") {
      return null;
    }
  } catch {
    return null;
  }
  // On Linux only the Secret Service counts. The library would otherwise fall
  // back to the kernel keyring, which forgets everything at reboot; the file is
  // the better fallback there.
  const entry = (account: string): KeyringEntry =>
    new keyring.Entry(SERVICE, account, platform === "linux" ? { linux: { store: "secret-service" } } : undefined);
  return {
    kind: "keychain",
    label: keychainLabel(platform),
    async get(account) {
      return entry(account).getPassword() ?? null;
    },
    async set(account, secret) {
      entry(account).setPassword(secret);
    },
    async delete(account) {
      entry(account).deletePassword();
    }
  };
}

function run(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, timeout: 5_000 }, (error) => resolve(error === null));
  });
}

/**
 * The fallback: a JSON file only the current user can read. POSIX: mode 0600
 * in a 0700 directory. Windows has no modes, so the file's inherited access is
 * replaced by a single entry for the current user.
 */
export function fileBackend(dir: string, platform: NodeJS.Platform = process.platform): SecretBackend {
  const path = join(dir, "credentials.json");

  async function readAll(): Promise<Record<string, string>> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        return Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string"
          )
        );
      }
      return {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {};
      }
      if (error instanceof SyntaxError) {
        return {};
      }
      throw new CliError({
        code: "credentials_unreadable",
        message: `Could not read ${path}: ${(error as Error).message}`,
        cause: error
      });
    }
  }

  async function writeAll(all: Record<string, string>): Promise<void> {
    if (Object.keys(all).length === 0) {
      await rm(path, { force: true });
      return;
    }
    await ensureDir(dir);
    await writeFileAtomic(path, `${JSON.stringify(all, null, 2)}\n`, 0o600);
    if (platform === "win32") {
      let user: string;
      try {
        user = userInfo().username;
      } catch {
        return;
      }
      const domain = process.env.USERDOMAIN;
      await run("icacls", [path, "/inheritance:r", "/grant:r", `${domain ? `${domain}\\` : ""}${user}:F`]);
    } else {
      // The rename keeps the temp file's mode, but an older file may have been
      // created with something looser.
      await chmod(path, 0o600).catch(() => undefined);
    }
  }

  return {
    kind: "file",
    label: `a file only your user account can read (${path})`,
    async get(account) {
      return (await readAll())[account] ?? null;
    },
    async set(account, secret) {
      const all = await readAll();
      all[account] = secret;
      await writeAll(all);
    },
    async delete(account) {
      const all = await readAll();
      if (account in all) {
        delete all[account];
        await writeAll(all);
      }
    }
  };
}

export interface StoreChoice {
  backend: SecretBackend;
  /** Set when the keychain was wanted but could not be used: why, in a few words. */
  fallbackReason: string | null;
}

export interface CredentialStoreOptions {
  dir: string;
  account: string;
  platform?: NodeJS.Platform;
  /** `AUTHFORGE_KEY_STORAGE`: `keychain` or `file` to force one. */
  preference?: string | undefined;
  /** Injected in tests so they never touch the real credential store. */
  loadKeychain?: (platform: NodeJS.Platform) => Promise<SecretBackend | null>;
}

/** Saves, reads and removes the API key, choosing where it lives. */
export class CredentialStore {
  private readonly options: CredentialStoreOptions;
  private readonly platform: NodeJS.Platform;
  private keychain: Promise<SecretBackend | null> | null = null;

  constructor(options: CredentialStoreOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
  }

  private file(): SecretBackend {
    return fileBackend(this.options.dir, this.platform);
  }

  private loadKeychainOnce(): Promise<SecretBackend | null> {
    this.keychain ??= (this.options.loadKeychain ?? loadKeychain)(this.platform);
    return this.keychain;
  }

  /** The backend for a session that says where its key is. */
  async backendFor(kind: StorageKind): Promise<SecretBackend | null> {
    return kind === "file" ? this.file() : this.loadKeychainOnce();
  }

  async read(kind: StorageKind): Promise<string | null> {
    const backend = await this.backendFor(kind);
    if (!backend) {
      return null;
    }
    try {
      return await backend.get(this.options.account);
    } catch (error) {
      if (error instanceof CliError) {
        throw error;
      }
      throw new CliError({
        code: "keychain_unavailable",
        message: `Could not read the key from ${backend.label}: ${(error as Error).message}`,
        hint: "Unlock the credential store and try again, or run `authforge login` to sign in afresh.",
        cause: error
      });
    }
  }

  /**
   * Stores the key in the OS credential store when there is one, otherwise in
   * the file. The keychain write is read back before it is trusted: a store
   * that accepts a secret and cannot return it would lose the only copy.
   */
  async save(secret: string): Promise<StoreChoice> {
    const preference = this.options.preference?.toLowerCase();
    if (preference !== undefined && preference !== "" && preference !== "keychain" && preference !== "file") {
      throw new CliError({
        code: "bad_key_storage",
        message: `AUTHFORGE_KEY_STORAGE must be "keychain" or "file", not "${this.options.preference}".`
      });
    }
    let fallbackReason: string | null = null;
    if (preference !== "file") {
      const keychain = await this.loadKeychainOnce();
      if (keychain) {
        try {
          await keychain.set(this.options.account, secret);
          if ((await keychain.get(this.options.account)) === secret) {
            // A key left in the file by an earlier fallback would be a second copy.
            await this.file().delete(this.options.account).catch(() => undefined);
            return { backend: keychain, fallbackReason: null };
          }
          fallbackReason = `${keychain.label} did not return the key it was given`;
        } catch (error) {
          fallbackReason = `${keychain.label} is not available (${firstLine((error as Error).message)})`;
        }
      } else {
        fallbackReason = `no OS credential store could be loaded on this ${this.platform} system`;
      }
      if (preference === "keychain") {
        throw new CliError({
          code: "keychain_unavailable",
          message: `AUTHFORGE_KEY_STORAGE=keychain, but ${fallbackReason}.`,
          hint: "Unset AUTHFORGE_KEY_STORAGE to let the key fall back to a private file."
        });
      }
    }
    const file = this.file();
    await file.set(this.options.account, secret);
    return { backend: file, fallbackReason };
  }

  /** Removes the key from wherever it may be. */
  async remove(): Promise<void> {
    await this.file().delete(this.options.account);
    const keychain = await this.loadKeychainOnce();
    if (keychain) {
      await keychain.delete(this.options.account).catch(() => undefined);
    }
  }
}

function firstLine(text: string): string {
  return (text.split("\n")[0] ?? "").trim().slice(0, 120);
}

/** `af_live_3f9a…`: a key as it may be shown. The whole key is never printed. */
export function maskKey(key: string): string {
  const match = /^(af_[a-z]+_)(.{0,4})/.exec(key);
  if (match) {
    return `${match[1]}${match[2]}…`;
  }
  return `${key.slice(0, 4)}…`;
}
