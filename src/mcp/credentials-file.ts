// A new app's credentials, saved to a file on this machine.
//
// `POST /v1/apps` answers with the app secret once, and it cannot be read
// again. No tool returns it. So that nobody has to go to the dashboard to
// rotate a secret that was never seen, `create_app` writes it here, to a file,
// and returns the file's path. This is the one place in the MCP server that
// reads a secret out of an API answer, and the only place it goes is the file.
//
// The file is only ever created: an existing file is never overwritten and
// never appended to, and its content is these fixed lines, so the path a model
// gives cannot be used to damage a file or to write anything but this.
//
// An app that does not require its secret (`clientAuth: "key"`) gets a file
// without it: its software needs only the app ID and the public key, and a
// file meant for the software is the place a secret would leak from. Its
// secret is for a server of the seller's own, and the seller rotates it in the
// dashboard if they ever need one.

import { lstat, mkdir, open, stat } from "node:fs/promises";
import path from "node:path";
import { appSecretRequired, SDK_WITHOUT_SECRET_VERSION } from "../api/types.js";
import { clean } from "./fields.js";

/** The names the SDKs' documentation uses for these values. */
export const CREDENTIAL_NAMES = ["AUTHFORGE_APP_ID", "AUTHFORGE_APP_SECRET", "AUTHFORGE_PUBLIC_KEY"] as const;

// What may stand after `NAME=` on a line of the file: nothing that could end
// the line or start another.
const APP_ID = /^[A-Za-z0-9._-]{1,64}$/;
const APP_SECRET = /^[A-Za-z0-9_-]{16,256}$/;
const PUBLIC_KEY = /^[A-Za-z0-9+/=_-]{16,4096}$/;

export interface Credentials {
  appId: string;
  /** Null for an app that does not require its secret: the file then holds none. */
  appSecret: string | null;
  /** Null when the answer held none in a form that fits on a line. */
  publicKey: string | null;
}

/** Why a file could not be used, in a sentence for the tool's result. */
export class CredentialsFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialsFileError";
  }
}

/** An app's public key as the API sends it, when it is one that fits on a line; otherwise null. */
export function publicKeyIn(answer: unknown): string | null {
  const key = answer !== null && typeof answer === "object" ? (answer as Record<string, unknown>).signingPublicKey : undefined;
  return typeof key === "string" && PUBLIC_KEY.test(key) ? key : null;
}

/**
 * The credentials in the answer to `POST /v1/apps`, or null when it holds no
 * usable app ID, or no usable secret for an app that requires one. For an app
 * that does not require its secret, the secret is left out, whatever the answer holds.
 */
export function credentialsIn(answer: unknown): Credentials | null {
  if (answer === null || typeof answer !== "object") {
    return null;
  }
  const { appId, appSecret } = answer as Record<string, unknown>;
  if (typeof appId !== "string" || !APP_ID.test(appId)) {
    return null;
  }
  if (!appSecretRequired(answer)) {
    return { appId, appSecret: null, publicKey: publicKeyIn(answer) };
  }
  if (typeof appSecret !== "string" || !APP_SECRET.test(appSecret)) {
    return null;
  }
  return {
    appId,
    appSecret,
    publicKey: publicKeyIn(answer)
  };
}

/** The `NAME=` lines the file holds for these credentials, in the order it holds them. */
export function credentialNamesIn(credentials: Credentials): string[] {
  return CREDENTIAL_NAMES.filter(
    (name) =>
      (name !== "AUTHFORGE_APP_SECRET" || credentials.appSecret !== null) &&
      (name !== "AUTHFORGE_PUBLIC_KEY" || credentials.publicKey !== null)
  );
}

/** Where the file goes when the caller named no place: a folder of the CLI's own, private to the user. */
export function defaultCredentialsPath(dir: string, appId: string): string {
  return path.join(dir, `${APP_ID.test(appId) ? appId : "app"}.env`);
}

/** The absolute path a caller's `credentialsFile` means. */
export function resolveCredentialsPath(given: string, cwd: string): string {
  return path.resolve(cwd, given);
}

function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case "EEXIST":
      return "a file with that name already exists";
    case "ENOENT":
    case "ENOTDIR":
      return "its folder does not exist";
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return "this user may not write there";
    case "ENOSPC":
      return "the disk is full";
    default:
      return typeof code === "string" ? `the system answered ${code}` : "the system refused";
  }
}

/**
 * Checks, before anything is created, that a file can be made at `file`: its
 * folder exists and nothing is there yet. Throws CredentialsFileError otherwise.
 */
export async function checkCredentialsPath(file: string): Promise<void> {
  const shown = clean(file, 400);
  let folder;
  try {
    folder = await stat(path.dirname(file));
  } catch {
    throw new CredentialsFileError(`${shown} cannot be written: its folder does not exist.`);
  }
  if (!folder.isDirectory()) {
    throw new CredentialsFileError(`${shown} cannot be written: its folder does not exist.`);
  }
  try {
    // lstat: a link counts as something that is there, wherever it points.
    await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw new CredentialsFileError(`${shown} cannot be written: ${reason(error)}.`);
  }
  throw new CredentialsFileError(`${shown} already exists, and this tool never overwrites a file.`);
}

/** The file's whole content. */
export function credentialsText(credentials: Credentials, appName: string, now: Date): string {
  const about =
    credentials.appSecret === null
      ? [
          "# This app does not require its app secret, so this file holds none: the app's software needs",
          `# only the app ID and the public key (an AuthForge SDK ${SDK_WITHOUT_SECRET_VERSION} or later). Neither is a secret.`
        ]
      : [
          "# This file holds the app secret. Keep it out of version control and do not share it.",
          "# The secret cannot be read again from AuthForge, only rotated in the dashboard."
        ];
  return [
    `# AuthForge app "${clean(appName, 128)}" (${credentials.appId}), created ${now.toISOString()} by authforge mcp.`,
    ...about,
    `AUTHFORGE_APP_ID=${credentials.appId}`,
    ...(credentials.appSecret === null ? [] : [`AUTHFORGE_APP_SECRET=${credentials.appSecret}`]),
    ...(credentials.publicKey === null ? [] : [`AUTHFORGE_PUBLIC_KEY=${credentials.publicKey}`]),
    ""
  ].join("\n");
}

/**
 * Creates `file` with the credentials, readable by this user only where the
 * system has such a thing. Fails if anything is already there. Throws
 * CredentialsFileError with a sentence that holds no part of the secret.
 */
export async function writeCredentialsFile(file: string, text: string, options: { makeFolder?: boolean } = {}): Promise<void> {
  try {
    if (options.makeFolder === true) {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    }
    // "wx": create, and fail if the name is taken (a link included).
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new CredentialsFileError(`${clean(file, 400)} could not be written: ${reason(error)}.`);
  }
}
