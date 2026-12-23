// Every command, described once. This table drives parsing, `--help`, shell
// completion and the scope checks; the code that runs a command is loaded only
// when that command is used.

import { Registry, type FlagDef, type GroupDef } from "../core/args.js";
import { APP_FLAG, type Command, type Handler } from "../core/command.js";

const account = (name: keyof typeof import("./account.js")) => async (): Promise<Handler> =>
  (await import("./account.js"))[name] as Handler;
const apps = (name: keyof typeof import("./apps.js")) => async (): Promise<Handler> =>
  (await import("./apps.js"))[name] as Handler;
const licenses = (name: keyof typeof import("./licenses.js")) => async (): Promise<Handler> =>
  (await import("./licenses.js"))[name] as Handler;
const offline = (name: keyof typeof import("./offline.js")) => async (): Promise<Handler> =>
  (await import("./offline.js"))[name] as Handler;
const lemon = (name: "importLemon") => async (): Promise<Handler> => (await import("./lemon.js"))[name];
const logs = (name: keyof typeof import("./logs.js")) => async (): Promise<Handler> =>
  (await import("./logs.js"))[name] as Handler;
const webhooks = (name: keyof typeof import("./webhooks.js")) => async (): Promise<Handler> =>
  (await import("./webhooks.js"))[name] as Handler;
const security = (name: keyof typeof import("./security.js")) => async (): Promise<Handler> =>
  (await import("./security.js"))[name] as Handler;
const misc = (name: keyof typeof import("./misc.js")) => async (): Promise<Handler> =>
  (await import("./misc.js"))[name] as Handler;
const mcp = (name: keyof typeof import("./mcp.js")) => async (): Promise<Handler> =>
  (await import("./mcp.js"))[name] as Handler;
const exporting = (name: "exportAccount") => async (): Promise<Handler> => (await import("./export.js"))[name];

const APP_ARG = { name: "app", summary: "App ID, name, or the start of either", optional: true } as const;
const KEY_ARG = { name: "license-key", summary: "The license key" } as const;
const KEYS_ARG = { name: "license-key", summary: "One or more license keys", variadic: true } as const;
const WEBHOOK_ARG = { name: "webhook", summary: "Webhook ID, or the start of it" } as const;

const STRING_FLAG: Readonly<Record<string, FlagDef>> = {
  string: { type: "boolean", summary: "Store every value as text, even if it looks like a number or true/false" }
};

/** The events the API accepts, in its order (developer-api/routes/webhooks.ts in the platform). */
export const WEBHOOK_EVENTS = [
  "license.validated",
  "license.revoked",
  "license.activated",
  "license.expired",
  "license.hwid_bound",
  "license.hwid_reset",
  "license.created",
  "license.deleted",
  "license.offline_file_minted",
  "license.updates_ended",
  "app.kill_switch_on",
  "app.kill_switch_off"
] as const;

const SECURITY_ARGS = [
  { name: "type", summary: "What the value is: hwid or ip" },
  { name: "value", summary: "The device ID or IP address" }
] as const;

export const GROUPS: readonly GroupDef[] = [
  { path: ["apps"], summary: "Create, inspect, pause and delete apps", aliases: ["app"] },
  { path: ["apps", "vars"], summary: "Read and change an app's variables" },
  { path: ["licenses"], summary: "Create, find and change licenses", aliases: ["license"] },
  { path: ["licenses", "vars"], summary: "Read and change one license's variables" },
  {
    path: ["licenses", "offline"],
    summary: "Offline license files and the machines that hold one",
    description:
      "An offline file lets a machine without internet access validate a license. Minting one costs 1 credit. A file keeps working until its own expiry, even if the license is revoked later."
  },
  { path: ["logs"], summary: "Follow and search the authentication log", aliases: ["log"] },
  { path: ["webhooks"], summary: "Manage webhooks and their deliveries", aliases: ["webhook"] },
  {
    path: ["security"],
    summary: "Block or allow device IDs and IP addresses for an app",
    description:
      "Each app has a block list and an allow list for device IDs (HWIDs) and for IP addresses. A blocked device or address is refused. When an allow list has entries, only those are let through."
  }
];

export const COMMANDS: readonly Command[] = [
  // --- account ---------------------------------------------------------------
  {
    path: ["login"],
    summary: "Sign in by pairing this device with your AuthForge account",
    description:
      "Shows a short code and opens the pairing page in your browser. There you see what the key will be allowed to do, can untick anything, choose how long the key lives (7, 30 or 90 days) and approve. The key is then stored in the operating system's credential store, or in a private file where there is none.\n\nSigning in again replaces the stored key and revokes the old one.",
    flags: {
      scopes: {
        type: "string",
        value: "list",
        summary:
          "What to ask for: a comma-separated list, `all`, `read`, or changes to what you have now such as +admin:apps. export:account is asked for only by name"
      },
      name: { type: "string", value: "name", summary: "How this device is named on the pairing page (default: the hostname)" },
      browser: { type: "boolean", negated: true, summary: "Do not open the browser; just print the link" }
    },
    examples: [
      ["authforge login"],
      ["authforge login --scopes all", "Everything the CLI can do, including pausing and deleting apps and webhooks"],
      ["authforge login --scopes read", "A key that can only look"],
      ["authforge login --scopes +admin:apps,+write:webhooks", "What you have now, plus two scopes"],
      ["authforge login --scopes +export:account", "Also ask for the scope `authforge export` needs; tick it on the pairing page"]
    ],
    load: account("login")
  },
  {
    path: ["logout"],
    summary: "Revoke the stored key and remove it from this machine",
    load: account("logout")
  },
  {
    path: ["whoami"],
    summary: "Show the key in use: scopes, expiry, where it is stored, and the account",
    description: "The whole key is never shown, only its first characters.",
    load: account("whoami")
  },
  {
    path: ["status"],
    summary: "Credit balance and every app's last 24 hours at a glance",
    description: "Shows what the key may see: the balance needs read:account, the apps need read:apps, the problem counts need read:logs.",
    load: account("status")
  },
  {
    path: ["use"],
    summary: "Set the app that commands work on when --app is not given",
    args: [APP_ARG],
    flags: { clear: { type: "boolean", summary: "Forget the default app" } },
    scopes: ["read:apps"],
    examples: [['authforge use "My Game"'], ["authforge use", "Show the current default"], ["authforge use --clear"]],
    load: account("use")
  },
  {
    path: ["export"],
    summary: "Download everything the account holds as one JSON file, or one app's licenses as CSV",
    description:
      'Writes authforge-account-export-<date>.json to the current folder: the same file as "Download my data" in the dashboard. It holds the account, its apps, every license with its buyer email and device IDs, the machines activated offline, webhooks, customer portal and store settings, the list of API keys, the affiliate record, credit transactions and the audit log. The file itself says what an export leaves out (request logs, for one). Secrets are never in it: no app secret, signing key, webhook secret, store key or API key.\n\nWith --csv it writes one app\'s licenses as authforge-licenses-<app-id>-<date>.csv, in the format `authforge licenses import` reads back. An import is into one app, so a CSV is of one app. Afterwards it names what a line could not carry: a device ID that contains ; or | or a space at an edge, and a key the import would refuse.\n\nThe file is created so that only your user can read it, it never replaces an existing file unless --force is given, and it appears under its name only when the export is complete. A large account takes many requests: when the API\'s rate limit is reached the command waits and goes on. Each export is recorded in your account\'s audit log.\n\nThe export:account scope comes with nothing else: `authforge login` does not ask for it, `--scopes all` does not either, and a key that may do everything else does not have it. Pair a key that has it with `authforge login --scopes +export:account` and tick "Export all account data" on the pairing page, where it is shown unticked; or create a key with "Export all account data" ticked on the dashboard\'s API Keys page and set AUTHFORGE_API_KEY.',
    flags: {
      csv: { type: "boolean", summary: "One app's licenses as a CSV file that `licenses import` reads back" },
      app: {
        ...APP_FLAG.app,
        summary: "With --csv: the app, by ID, name, or the start of either (default: set with `authforge use`)"
      },
      section: {
        type: "string",
        value: "name",
        multiple: true,
        summary: "Only this section of the JSON export, for example licenses; several with commas"
      },
      out: { type: "string", short: "o", value: "path", summary: "Where to write the file; `-` prints it to stdout, for a pipe or a redirect" },
      force: { type: "boolean", summary: "Replace the file if it already exists (--yes does the same)" }
    },
    scopes: ["export:account"],
    examples: [
      ["authforge export", "The whole account, as authforge-account-export-<date>.json"],
      ['authforge export --csv --app "My Game"', "One app's licenses, as a CSV that can be imported again"],
      ["authforge export --section licenses --out licenses.json", "Only the licenses, of every app"],
      ["authforge export --out - | jq '.licenses | length'", "To stdout, for another program"]
    ],
    load: exporting("exportAccount")
  },

  // --- apps ------------------------------------------------------------------
  {
    path: ["apps", "list"],
    aliases: ["ls"],
    summary: "List your apps",
    scopes: ["read:apps"],
    load: apps("list")
  },
  {
    path: ["apps", "show"],
    aliases: ["get"],
    summary: "Show one app's settings",
    args: [APP_ARG],
    flags: APP_FLAG,
    scopes: ["read:apps"],
    load: apps("show")
  },
  {
    path: ["apps", "create"],
    aliases: ["new"],
    summary: "Create an app",
    description:
      "Prints the app's ID, its public signing key and its secret. The secret is shown this once and cannot be read again; rotating it is done in the dashboard. At most 20 apps an hour can be created through the API.",
    args: [{ name: "name", summary: "The app's name, up to 256 bytes" }],
    flags: { use: { type: "boolean", summary: "Make the new app the default for later commands" } },
    scopes: ["write:apps"],
    examples: [['authforge apps create "My Game" --use']],
    load: apps("create")
  },
  {
    path: ["apps", "delete"],
    aliases: ["rm"],
    summary: "Delete an app",
    description:
      "Validations for the app fail at once and it disappears from every list, for every customer. Asks you to type the app's name unless --yes is given.",
    args: [APP_ARG],
    flags: APP_FLAG,
    scopes: ["write:apps", "admin:apps"],
    load: apps("remove")
  },
  {
    path: ["apps", "pause"],
    summary: "Pause an app: every validation is refused until it is resumed",
    args: [APP_ARG],
    flags: { ...APP_FLAG, reason: { type: "string", value: "text", summary: "Why, up to 500 characters (kept with the app)" } },
    scopes: ["admin:apps"],
    load: apps("pause")
  },
  {
    path: ["apps", "unpause"],
    aliases: ["resume"],
    summary: "Resume a paused app",
    args: [APP_ARG],
    flags: APP_FLAG,
    scopes: ["admin:apps"],
    load: apps("unpause")
  },
  {
    path: ["apps", "kill-switch"],
    summary: "Switch an app off for its users, with a message for them, or back on",
    description:
      "With --on, every login, session renewal and check-in of the app is refused until --off, and nothing is charged for them. The app can show its users the message. A running copy notices at its next check-in, or at its next launch or session renewal without check-ins. Unlike a pause, the answer is signed and tells the app that you switched it off. Without --on or --off, shows the switch.",
    args: [APP_ARG],
    flags: {
      ...APP_FLAG,
      on: { type: "boolean", summary: "Turn the kill switch on: the app stops for its users" },
      off: { type: "boolean", summary: "Turn the kill switch off: the app works again" },
      message: { type: "string", value: "text", summary: "With --on: one line for your users, up to 200 characters" }
    },
    scopes: ["read:apps", "admin:apps"],
    examples: [
      ["authforge apps kill-switch Launcher"],
      ["authforge apps kill-switch Launcher --on --message \"Update to 2.0.1 from example.com/download\""],
      ["authforge apps kill-switch Launcher --off"]
    ],
    load: apps("killSwitch")
  },
  {
    path: ["apps", "set"],
    summary: "Change an app's credit caps and self-serve offline activation",
    args: [APP_ARG],
    flags: {
      ...APP_FLAG,
      "max-credits-hour": { type: "string", value: "n|none", summary: "Most credits the app may spend in an hour; `none` removes the cap" },
      "max-credits-day": { type: "string", value: "n|none", summary: "Most credits the app may spend in a day; `none` removes the cap" },
      "offline-self-serve": { type: "string", value: "on|off", choices: ["on", "off"], summary: "Let customers activate offline by themselves" }
    },
    scopes: ["write:apps"],
    examples: [["authforge apps set --max-credits-day 10000"], ["authforge apps set --max-credits-hour none"]],
    load: apps("set")
  },
  {
    path: ["apps", "stats"],
    summary: "Authentications, failures and devices over the last 24 hours or 7 days",
    args: [APP_ARG],
    flags: { ...APP_FLAG, period: { type: "string", value: "period", choices: ["24h", "7d"], default: "24h", summary: "The window to total." } },
    scopes: ["read:apps"],
    load: apps("stats")
  },
  {
    path: ["apps", "problems"],
    summary: "Recent failed authentications, grouped by license and reason",
    args: [APP_ARG],
    flags: { ...APP_FLAG, since: { type: "string", value: "when", default: "24h", summary: "How far back: a duration (1h, 7d) or a date" } },
    scopes: ["read:logs"],
    load: apps("problems")
  },
  {
    path: ["apps", "vars", "get"],
    aliases: ["list", "ls"],
    summary: "Show an app's variables",
    flags: APP_FLAG,
    scopes: ["read:apps"],
    load: apps("varsGet")
  },
  {
    path: ["apps", "vars", "set"],
    summary: "Set app variables, keeping the others",
    description:
      "Values that read as a number or as true/false are stored as such; everything else is text. An app can hold 50 variables, 4,096 bytes together.",
    args: [{ name: "name=value", summary: "One or more assignments", variadic: true }],
    flags: { ...APP_FLAG, ...STRING_FLAG, replace: { type: "boolean", summary: "Replace the whole set instead of adding to it" } },
    scopes: ["read:apps", "write:apps"],
    examples: [["authforge apps vars set min_version=2.4 maintenance=false"]],
    load: apps("varsSet")
  },
  {
    path: ["apps", "vars", "unset"],
    aliases: ["rm"],
    summary: "Remove app variables",
    args: [{ name: "name", summary: "One or more variable names", variadic: true }],
    flags: APP_FLAG,
    scopes: ["read:apps", "write:apps"],
    load: apps("varsUnset")
  },

  // --- licenses ----------------------------------------------------------------
  {
    path: ["licenses", "list"],
    aliases: ["ls"],
    summary: "List an app's licenses",
    description:
      "Prints one page. The order is the API's own and is not by date. When there are more, the last line says how to get the next page; --all fetches every page.",
    flags: {
      ...APP_FLAG,
      status: { type: "string", value: "status", choices: ["active", "revoked", "expired"], summary: "Only licenses in this state." },
      limit: { type: "string", value: "n", default: "50", summary: "Licenses per page, 1 to 200" },
      all: { type: "boolean", summary: "Fetch every page" },
      cursor: { type: "string", value: "cursor", summary: "Continue from the cursor a previous page printed" }
    },
    scopes: ["read:licenses"],
    examples: [["authforge licenses list --status active"], ["authforge licenses list --all --json"]],
    load: licenses("list")
  },
  {
    path: ["licenses", "show"],
    aliases: ["get"],
    summary: "Show one license: status, expiry, devices, variables",
    args: [KEY_ARG],
    scopes: ["read:licenses"],
    load: licenses("show")
  },
  {
    path: ["licenses", "create"],
    aliases: ["new"],
    summary: "Create licenses for an app",
    description:
      "Without --days or --expires the license never expires. A bare date means 00:00 UTC at the start of that day. When the output is piped, the keys are printed one per line and nothing else.\n\nThe request carries an idempotency key, so a retry after a dropped connection never issues twice.",
    flags: {
      ...APP_FLAG,
      quantity: { type: "string", short: "n", value: "n", default: "1", summary: "How many, 1 to 100" },
      days: { type: "string", value: "n", summary: "Expire this many days from now" },
      expires: { type: "string", value: "date", summary: "Expire on a date (2027-01-31) or date-time (2027-01-31T23:59:59Z)" },
      devices: { type: "string", value: "n", default: "1", summary: "Devices that may use one license, 1 to 16" },
      "unlimited-devices": { type: "boolean", summary: "Any number of devices: the license is not tied to hardware" },
      label: { type: "string", value: "text", summary: "A note for yourself, up to 128 characters" },
      email: { type: "string", value: "address", summary: "The customer's email (lets them use the customer portal)" }
    },
    scopes: ["write:licenses"],
    examples: [
      ["authforge licenses create --days 30"],
      ["authforge licenses create -n 50 --expires 2027-12-31 --label reseller-batch-7 --json"],
      ["authforge licenses create --devices 3 --email sam@example.com"]
    ],
    load: licenses("create")
  },
  {
    path: ["licenses", "revoke"],
    summary: "Revoke licenses: they stop validating until activated again",
    args: [KEYS_ARG],
    scopes: ["write:licenses"],
    load: licenses("revoke")
  },
  {
    path: ["licenses", "activate"],
    summary: "Reactivate revoked licenses",
    description: "Does not change the expiry: an expired license stays expired until it is extended.",
    args: [KEYS_ARG],
    scopes: ["write:licenses"],
    load: licenses("activate")
  },
  {
    path: ["licenses", "extend"],
    summary: "Move a license's expiry",
    description:
      "--days adds to the current expiry, or to now if the license has already expired. --until sets the date outright, and may also move it earlier.\n\nA license that never expires cannot be extended, and a dated license cannot be made permanent: the API has no way to remove an expiry.",
    args: [KEY_ARG],
    flags: {
      days: { type: "string", value: "n", summary: "Add this many days" },
      until: { type: "string", value: "date", summary: "Set the expiry to a date (2027-01-31) or date-time" }
    },
    scopes: ["read:licenses", "write:licenses"],
    examples: [["authforge licenses extend A3K9-BFWX-7NP2-QHDT --days 30"], ["authforge licenses extend A3K9-BFWX-7NP2-QHDT --until 2027-06-30"]],
    load: licenses("extend")
  },
  {
    path: ["licenses", "reset-hwid"],
    aliases: ["reset"],
    summary: "Forget the devices bound to licenses, so they can be used on new ones",
    args: [KEYS_ARG],
    scopes: ["write:licenses"],
    load: licenses("resetHwid")
  },
  {
    path: ["licenses", "sign-out"],
    summary: "Sign licenses out everywhere: every running copy has to log in again",
    description:
      "Ends every current session of the license. Each running copy is refused at its next check-in or session renewal and has to log in with the key again. The license stays active and keeps its devices.",
    args: [KEYS_ARG],
    scopes: ["write:licenses"],
    load: licenses("signOut")
  },
  {
    path: ["licenses", "set-devices"],
    summary: "Change how many devices may use a license",
    description: "Lowering the number does not unbind anything: the most recently bound devices keep working.",
    args: [KEY_ARG, { name: "count", summary: "Devices allowed, 1 to 16" }],
    scopes: ["write:licenses"],
    load: licenses("setDevices")
  },
  {
    path: ["licenses", "set-email"],
    summary: "Set or clear the customer email on a license",
    args: [KEY_ARG, { name: "email", summary: "The customer's email address", optional: true }],
    flags: { clear: { type: "boolean", summary: "Remove the email" } },
    scopes: ["write:licenses"],
    examples: [["authforge licenses set-email A3K9-BFWX-7NP2-QHDT sam@example.com"], ["authforge licenses set-email A3K9-BFWX-7NP2-QHDT --clear"]],
    load: licenses("setEmail")
  },
  {
    path: ["licenses", "delete"],
    aliases: ["rm"],
    summary: "Delete licenses for good",
    description: "A deleted license cannot be brought back. To stop one from working and keep its record, revoke it instead.",
    args: [KEYS_ARG],
    scopes: ["write:licenses"],
    load: licenses("remove")
  },
  {
    path: ["licenses", "vars", "get"],
    aliases: ["list", "ls"],
    summary: "Show a license's variables",
    args: [KEY_ARG],
    scopes: ["read:licenses"],
    load: licenses("varsGet")
  },
  {
    path: ["licenses", "vars", "set"],
    summary: "Set variables on a license, keeping the others",
    args: [KEY_ARG, { name: "name=value", summary: "One or more assignments", variadic: true }],
    flags: { ...STRING_FLAG, replace: { type: "boolean", summary: "Replace the whole set instead of adding to it" } },
    scopes: ["read:licenses", "write:licenses"],
    examples: [["authforge licenses vars set A3K9-BFWX-7NP2-QHDT tier=pro seats=5"]],
    load: licenses("varsSet")
  },
  {
    path: ["licenses", "vars", "unset"],
    aliases: ["rm"],
    summary: "Remove variables from a license",
    args: [KEY_ARG, { name: "name", summary: "One or more variable names", variadic: true }],
    scopes: ["read:licenses", "write:licenses"],
    load: licenses("varsUnset")
  },
  {
    path: ["licenses", "import"],
    summary: "Import existing license keys from a CSV file",
    description:
      "The file needs a header line with a `key` column; email, label, expires, seats, hwids, status, variables, var.<name> and the lemon_ columns of a Lemon Squeezy key are read when present. Run with --dry-run first: it checks every line, writes nothing, and says what would be stored (with --json, every license as it would be stored). A real import prints an import ID, which `licenses import-undo` takes to remove what it created.",
    args: [{ name: "file", summary: "Path to the CSV file (up to 2 MB, 5,000 rows)" }],
    flags: { ...APP_FLAG, "dry-run": { type: "boolean", summary: "Check the file and report what would happen; write nothing" } },
    scopes: ["write:licenses"],
    examples: [["authforge licenses import keys.csv --dry-run"], ["authforge licenses import keys.csv"]],
    load: offline("importFile")
  },
  {
    path: ["licenses", "import-lemon"],
    summary: "Beta: import a Lemon Squeezy store's license keys and activations",
    description:
      "Beta. Reads your license keys, their activations and their order items from Lemon Squeezy's API, and imports them into an app with the key, email, expiry, activation limit, status, Lemon Squeezy IDs and activations they have there. It is built from Lemon Squeezy's documentation: an answer that does not have the documented shape stops the command before anything is written, and names the field.\n\nNothing is written before you have seen the preview: Lemon Squeezy's own counts beside what AuthForge would store, every key that is left out with the reason, and every key that is stored differently. The import runs only after you confirm that preview. --dry-run stops after the preview and writes it to a file, with every license as it would be stored. A store larger than one import (5,000 keys, 2 MB) goes in as several imports; each prints an import ID that `licenses import-undo` takes.\n\nThe Lemon Squeezy API key is read from the LEMON_API_KEY environment variable, or asked for at a prompt that does not show it. It is sent to api.lemonsqueezy.com and nowhere else: it is not stored, not logged and not sent to AuthForge, and there is no flag for it because flags end up in shell history.\n\nWhat the import decides: an activation limit above 16 is stored as 16; a key without a limit gets unlimited seats, which cannot be changed later; a key with more activations than seats keeps the newest; of more than 100 activations the 100 newest are imported.\n\nAn imported activation holds one of its key's seats. That is what an app needs that keeps calling activate and validate as it did at Lemon Squeezy. A device that an AuthForge SDK binds needs a free seat too, so for an app that moves to an SDK pass --no-activations.",
    flags: {
      ...APP_FLAG,
      "product-id": { type: "string", value: "id", summary: "Only the keys of this Lemon Squeezy product (one AuthForge app per product)" },
      "store-id": { type: "string", value: "id", summary: "Only the keys of this Lemon Squeezy store" },
      activations: {
        type: "boolean",
        negated: true,
        summary: "Leave the activations out, for an app that moves to an AuthForge SDK: there they would only hold seats"
      },
      "dry-run": { type: "boolean", summary: "Stop after the preview and write it to a file; import nothing" },
      out: { type: "string", short: "o", value: "path", summary: "Where to write the preview (default with --dry-run: lemon-squeezy-preview-<time>.json)" }
    },
    scopes: ["write:licenses"],
    examples: [
      ["authforge licenses import-lemon --product-id 12345 --dry-run", "Read the store, show the preview, write it to a file"],
      ["authforge licenses import-lemon --product-id 12345", "The same preview, then a question, then the import"],
      ["authforge licenses import-lemon --product-id 12345 --no-activations", "The keys without their activations"]
    ],
    load: lemon("importLemon")
  },
  {
    path: ["licenses", "import-undo"],
    summary: "Delete every license one import created",
    args: [{ name: "import-id", summary: "The ID a real import printed" }],
    flags: APP_FLAG,
    scopes: ["write:licenses"],
    load: offline("importUndo")
  },
  {
    path: ["licenses", "offline", "mint"],
    summary: "Create an offline license file (costs 1 credit)",
    description:
      "Writes <license-key>.authforge to the current folder, or to --out. Give the device IDs the file is for with --hwid, or pass --any-machine for a file that works anywhere. --expires takes a date-time with an offset or `never`; `never` needs a license that does not expire itself.",
    args: [KEY_ARG],
    flags: {
      hwid: { type: "string", value: "id", multiple: true, summary: "A device ID the file is bound to (up to 16)." },
      "any-machine": { type: "boolean", summary: "A file bound to no device" },
      expires: { type: "string", value: "when", summary: "When the file stops working: a date-time such as 2027-01-31T23:59:59Z, or `never`" },
      days: { type: "string", value: "n", summary: "The file stops working this many days from now" },
      out: { type: "string", short: "o", value: "path", summary: "Where to write the file; `-` prints it to stdout" }
    },
    scopes: ["write:licenses"],
    examples: [["authforge licenses offline mint A3K9-BFWX-7NP2-QHDT --hwid hw-9c2f --days 365"]],
    load: offline("mint")
  },
  {
    path: ["licenses", "offline", "list"],
    aliases: ["ls"],
    summary: "Offline files minted for a license (never the files themselves)",
    args: [KEY_ARG],
    scopes: ["read:licenses"],
    load: offline("files")
  },
  {
    path: ["licenses", "offline", "machines"],
    summary: "Machines that activated a license offline by themselves",
    args: [KEY_ARG],
    scopes: ["read:licenses"],
    load: offline("machines")
  },
  {
    path: ["licenses", "offline", "release"],
    summary: "Free the seat one self-activated machine holds",
    description: "The released machine's file keeps working until it expires; the seat becomes free for another machine.",
    args: [KEY_ARG, { name: "machine", summary: "The machine's ID from `licenses offline machines`, or the start of it" }],
    scopes: ["read:licenses", "write:licenses"],
    load: offline("release")
  },

  // --- logs ------------------------------------------------------------------
  {
    path: ["logs", "tail"],
    summary: "Follow an app's authentication log live",
    description:
      "Prints the newest rows and then each new one as it arrives, until Ctrl+C. Rows appear about two seconds after the event. The filters are applied here, to what is fetched. With --json every row is one JSON object per line.",
    flags: {
      ...APP_FLAG,
      since: { type: "string", value: "when", summary: "Start from here instead of the newest rows: a duration (10m, 2h) or a date-time" },
      limit: { type: "string", value: "n", default: "20", summary: "Rows to start with, 1 to 500" },
      result: { type: "string", value: "result", multiple: true, summary: "Only rows with this result (success, invalid_key, hwid_mismatch, expired, revoked, ...)." },
      failures: { type: "boolean", summary: "Only rows that are not a success" },
      license: { type: "string", value: "key", summary: "Only rows for this license key" },
      hwid: { type: "string", value: "id", summary: "Only rows from this device ID" },
      ip: { type: "string", value: "address", summary: "Only rows from this IP address" },
      interval: { type: "string", value: "seconds", default: "3", summary: "Seconds between checks, 2 to 60" },
      follow: { type: "boolean", negated: true, summary: "Print what there is and exit" }
    },
    scopes: ["read:logs"],
    examples: [
      ["authforge logs tail"],
      ["authforge logs tail --failures --since 1h"],
      ["authforge logs tail --no-follow --limit 200 --json | jq -r .licenseKey"]
    ],
    load: logs("tail")
  },
  {
    path: ["logs", "search"],
    summary: "Search the last 90 days of an app's authentication log",
    description: "Newest first. Without --from, the last 24 hours. The filters are applied by the API.",
    flags: {
      ...APP_FLAG,
      from: { type: "string", value: "when", default: "24h", summary: "Start of the window: a duration back from now, or a date-time" },
      to: { type: "string", value: "when", summary: "End of the window (default: now)" },
      result: { type: "string", value: "result", summary: "Only rows with this result" },
      license: { type: "string", value: "key", summary: "Only rows for this license key" },
      hwid: { type: "string", value: "id", summary: "Only rows from this device ID" },
      ip: { type: "string", value: "address", summary: "Only rows from this IP address" },
      limit: { type: "string", value: "n", default: "100", summary: "Rows per page, 1 to 500" },
      all: { type: "boolean", summary: "Fetch every page" },
      cursor: { type: "string", value: "cursor", summary: "Continue from the cursor a previous page printed" }
    },
    scopes: ["read:logs"],
    examples: [["authforge logs search --from 7d --result hwid_mismatch"], ["authforge logs search --license A3K9-BFWX-7NP2-QHDT --from 30d"]],
    load: logs("search")
  },

  // --- webhooks ----------------------------------------------------------------
  {
    path: ["webhooks", "list"],
    aliases: ["ls"],
    summary: "List an app's webhooks",
    flags: APP_FLAG,
    scopes: ["read:webhooks"],
    load: webhooks("list")
  },
  {
    path: ["webhooks", "create"],
    aliases: ["new"],
    summary: "Create a webhook",
    description: `Prints the signing secret, which is shown this once. An app can have 5 webhooks. A Discord webhook URL is sent Discord's message format automatically.\n\nEvents: ${WEBHOOK_EVENTS.join(", ")}.`,
    args: [{ name: "url", summary: "Where events are sent: an https URL with a public hostname" }],
    flags: {
      ...APP_FLAG,
      event: { type: "string", value: "event", multiple: true, summary: "An event to send." },
      "all-events": { type: "boolean", summary: "Send every event" },
      format: { type: "string", value: "format", choices: ["raw", "discord"], summary: "Payload format (default: by URL)." },
      disabled: { type: "boolean", summary: "Create it switched off" }
    },
    scopes: ["write:webhooks"],
    examples: [["authforge webhooks create https://example.com/hooks/authforge --event license.created --event license.revoked"]],
    load: webhooks("create")
  },
  {
    path: ["webhooks", "update"],
    summary: "Change a webhook's URL, events or format, or switch it on or off",
    args: [WEBHOOK_ARG],
    flags: {
      ...APP_FLAG,
      url: { type: "string", value: "url", summary: "New URL" },
      event: { type: "string", value: "event", multiple: true, summary: "The events to send from now on (replaces the list)." },
      "all-events": { type: "boolean", summary: "Send every event" },
      format: { type: "string", value: "format", choices: ["raw", "discord"], summary: "Payload format." },
      enable: { type: "boolean", summary: "Switch it on (held deliveries go out)" },
      disable: { type: "boolean", summary: "Switch it off" }
    },
    scopes: ["read:webhooks", "write:webhooks"],
    load: webhooks("update")
  },
  {
    path: ["webhooks", "delete"],
    aliases: ["rm"],
    summary: "Delete a webhook",
    args: [WEBHOOK_ARG],
    flags: APP_FLAG,
    scopes: ["read:webhooks", "write:webhooks"],
    load: webhooks("remove")
  },
  {
    path: ["webhooks", "test"],
    summary: "Send a test event and report what the endpoint answered",
    description: "Exits with a failure when the endpoint did not answer 2xx. At most 10 tests in 10 minutes per account.",
    args: [WEBHOOK_ARG],
    flags: APP_FLAG,
    scopes: ["read:webhooks", "write:webhooks"],
    load: webhooks("test")
  },
  {
    path: ["webhooks", "rotate-secret"],
    summary: "Replace a webhook's signing secret",
    description: "Prints the new secret once. The old one keeps being accepted for 24 hours, so the endpoint can be updated without losing events.",
    args: [WEBHOOK_ARG],
    flags: APP_FLAG,
    scopes: ["read:webhooks", "write:webhooks"],
    load: webhooks("rotateSecret")
  },
  {
    path: ["webhooks", "deliveries"],
    summary: "Recent deliveries of a webhook, newest first",
    description: "Deliveries are kept for 14 days.",
    args: [WEBHOOK_ARG],
    flags: {
      ...APP_FLAG,
      status: { type: "string", value: "status", choices: ["delivered", "retrying", "waiting", "failed"], summary: "Only deliveries in this state." },
      limit: { type: "string", value: "n", default: "50", summary: "Deliveries per page, 1 to 100" },
      cursor: { type: "string", value: "cursor", summary: "Continue from the cursor a previous page printed" }
    },
    scopes: ["read:webhooks"],
    load: webhooks("deliveries")
  },
  {
    path: ["webhooks", "replay"],
    summary: "Send deliveries again: one by ID, or every failed one in a time range",
    args: [WEBHOOK_ARG, { name: "delivery", summary: "A delivery ID from `webhooks deliveries`", optional: true }],
    flags: {
      ...APP_FLAG,
      from: { type: "string", value: "when", summary: "Start of the range: a duration back from now, or a date-time" },
      to: { type: "string", value: "when", summary: "End of the range (default: now)" },
      status: { type: "string", value: "status", summary: "With a range: failed, waiting, or both separated by a comma (default: both)" }
    },
    scopes: ["read:webhooks", "write:webhooks"],
    examples: [["authforge webhooks replay 3f2a --from 6h", "Everything that failed or is waiting in the last 6 hours"]],
    load: webhooks("replay")
  },

  // --- security ----------------------------------------------------------------
  {
    path: ["security", "list"],
    aliases: ["ls"],
    summary: "Show an app's block and allow lists",
    flags: APP_FLAG,
    scopes: ["read:apps"],
    load: security("list")
  },
  {
    path: ["security", "block"],
    summary: "Block a device ID or an IP address",
    args: SECURITY_ARGS,
    flags: APP_FLAG,
    scopes: ["write:apps"],
    examples: [["authforge security block ip 203.0.113.9"], ["authforge security block hwid hw-9c2f"]],
    load: security("block")
  },
  {
    path: ["security", "unblock"],
    summary: "Take a device ID or an IP address off the block list",
    args: SECURITY_ARGS,
    flags: APP_FLAG,
    scopes: ["write:apps"],
    load: security("unblock")
  },
  {
    path: ["security", "allow"],
    summary: "Put a device ID or an IP address on the allow list",
    description: "As soon as an allow list has an entry, only its entries are let through.",
    args: SECURITY_ARGS,
    flags: APP_FLAG,
    scopes: ["write:apps"],
    load: security("allow")
  },
  {
    path: ["security", "unallow"],
    summary: "Take a device ID or an IP address off the allow list",
    args: SECURITY_ARGS,
    flags: APP_FLAG,
    scopes: ["write:apps"],
    load: security("unallow")
  },

  // --- more --------------------------------------------------------------------
  {
    path: ["api"],
    summary: "Send an authenticated request to any Developer API route",
    description:
      "For routes the CLI has no command for, and for scripts. The path starts with /v1. The answer is printed as JSON; a failed request prints the API's error and exits non-zero.",
    args: [
      { name: "method", summary: "GET, POST, PUT or DELETE" },
      { name: "path", summary: "For example /v1/apps" }
    ],
    flags: {
      data: { type: "string", short: "d", value: "json", summary: "JSON body; @file reads it from a file, @- from stdin" },
      query: { type: "string", value: "name=value", multiple: true, summary: "A query parameter" },
      "idempotency-key": { type: "string", value: "key", summary: "Sent as the Idempotency-Key header" }
    },
    examples: [["authforge api GET /v1/apps"], ["authforge api GET /v1/licenses --query appId=7c1d0a52-... --query limit=5"]],
    load: misc("api")
  },
  {
    path: ["mcp"],
    summary: "Run the MCP server, so an AI assistant can work with your apps and licenses",
    description:
      "Starts a Model Context Protocol server on standard input and output, for an MCP client (Claude Code, Claude Desktop, an editor) to start. It gives the client tools for this account: apps, licenses, the authentication log, webhooks and the credit balance. It uses the key from `authforge login`, or AUTHFORGE_API_KEY.\n\nRead tools only, unless --allow-writes is given. That adds the tools that change something (create an app, create a license, revoke, reactivate and extend a license, reset its devices, change variables), and of those only the ones the key's scopes cover. Each changes one app or one license; there is no bulk tool, and nothing is deleted. No tool returns an app secret or a webhook secret: a new app's secret is written to a file on this machine, and the client is told only where the file is.\n\nThe client's configuration is the command `npx` with the arguments `-y authforge@latest mcp`; nothing needs to be installed first. Without `@latest`, npx runs an `authforge` installed globally, and one older than 2.2.0 has no mcp command. Standard output carries protocol messages and nothing else; notices go to standard error.\n\nSetup for Claude Code, Claude Desktop and other clients, and every tool: https://docs.authforge.cc/mcp-server",
    flags: {
      "allow-writes": {
        type: "boolean",
        summary: "Also offer the tools that change something, where the key has the scope"
      }
    },
    examples: [
      ["claude mcp add --transport stdio authforge -- npx -y authforge@latest mcp", "Add it to Claude Code, read-only"],
      ["claude mcp add --transport stdio authforge -- npx -y authforge@latest mcp --allow-writes", "With the write tools"],
      ["authforge login --scopes read", "A key that can only look, for the server to use"]
    ],
    load: mcp("serveMcp")
  },
  {
    path: ["completion"],
    summary: "Print a shell completion script",
    args: [{ name: "shell", summary: "bash, zsh, fish or powershell" }],
    examples: [
      ["authforge completion powershell >> $PROFILE"],
      ["authforge completion bash > ~/.local/share/bash-completion/completions/authforge"],
      ["authforge completion zsh > ~/.zfunc/_authforge"],
      ["authforge completion fish > ~/.config/fish/completions/authforge.fish"]
    ],
    load: misc("completion")
  },
  {
    path: ["help"],
    summary: "Show help for a command",
    args: [{ name: "command", summary: "The command", optional: true, variadic: true }],
    load: async () => async () => undefined
  }
];

let cached: Registry<Handler> | null = null;

export function registry(): Registry<Handler> {
  cached ??= new Registry<Handler>(GROUPS, COMMANDS);
  return cached;
}
