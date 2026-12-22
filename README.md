# authforge

The command line for [AuthForge](https://authforge.cc): manage apps, licenses, webhooks and the authentication log from a terminal, a script or CI.

![The interactive mode: browsing apps, filtering licenses, issuing three new ones and watching the live log](media/demo.gif)

Run `authforge` with no arguments for the interactive mode above. Run it with a command for one result and an exit code: every command takes flags, and `--json` for scripts.

## Install

```sh
npm install -g authforge
```

Needs Node.js 22.12 or later. Works in PowerShell and Windows Terminal, and in any terminal on macOS and Linux. To try it without installing: `npx authforge`.

## Sign in

```sh
authforge login
```

This shows a short code and opens the pairing page in your browser. There you see what the key will be allowed to do, choose how long it lives (7, 30 or 90 days) and approve. No password is typed in the terminal.

The key is stored in the operating system's credential store: Windows Credential Manager, the macOS Keychain, or the Secret Service (GNOME Keyring, KWallet) on Linux. Where there is none, it goes into a file only your user account can read. `authforge login` and `authforge whoami` both say which one is in use. The whole key is never printed, only its first characters.

By default the key may read and write apps and licenses, read logs and read the account. Ask for something else with `--scopes`:

```sh
authforge login --scopes all                          # also pausing and deleting apps, and webhooks
authforge login --scopes read                         # a key that can only look
authforge login --scopes +admin:apps,+write:webhooks  # what you have now, plus two
authforge login --scopes +export:account              # also the scope `authforge export` needs
```

`export:account` is asked for only when you name it: `all` does not include it, and the pairing page shows it unticked. See [Export](#export).

`authforge logout` revokes the key and removes it from the machine.

## A first session

```sh
authforge use "My Game"                  # the app the next commands work on
authforge licenses create --days 30      # issue a 30-day license
authforge licenses list --status active
authforge licenses show A3K9-BFWX-7NP2-QHDT
authforge licenses revoke A3K9-BFWX-7NP2-QHDT
authforge logs tail --failures           # watch failed authentications live
```

`authforge <command> --help` describes every flag, the scope the command needs, and gives examples.

## Interactive mode

`authforge` on its own opens a full-screen view: your apps, each app's licenses, a live log, webhooks with their deliveries, and your account. It leaves the terminal as it found it.

| An app's licenses | The live log |
| --- | --- |
| ![The licenses of one app: key, status, expiry, devices, label and email](media/licenses.png) | ![Authentications arriving live, the refused ones in red](media/live-log.png) |

| Key | Does |
| --- | --- |
| `↑` `↓` or `j` `k` | Move. `g` and `G` jump to the ends, `PgUp` and `PgDn` move a page |
| `Enter` | Open what is selected |
| `Esc` | Back |
| `/` | Filter the list |
| `?` | Every key on this screen |
| `a` | Account, key and sign-in |
| `q` or `Ctrl+C` | Quit |

Each screen lists its own keys in the bottom line. Anything destructive asks first, and deleting an app asks for its name. An action your key has no scope for is dimmed, and pressing it says which scope is missing.

## Commands

![Three commands and their output: status, licenses create and logs search](media/commands.png)

| Command | What it does |
| --- | --- |
| `login`, `logout`, `whoami` | Pair this device, sign out, show the key in use |
| `status` | Credit balance and every app's last 24 hours |
| `use <app>` | Set the app that commands work on when `--app` is not given |
| `export` | Download everything the account holds as one JSON file, or one app's licenses as CSV. See [Export](#export) |
| `apps list`, `show`, `create`, `delete` | Manage apps |
| `apps pause`, `unpause`, `set` | Stop an app's validations; change its credit caps |
| `apps kill-switch` | Switch an app off for its users, with a message for them, and back on |
| `apps stats`, `problems` | Usage, and recent failures grouped by license and reason |
| `apps vars get`, `set`, `unset` | App variables |
| `licenses list`, `show`, `create`, `delete` | Manage licenses |
| `licenses revoke`, `activate`, `extend` | Change whether and until when a license validates |
| `licenses reset-hwid`, `set-devices`, `set-email` | Devices and the customer email |
| `licenses sign-out` | End every session of a license; the license stays active |
| `licenses vars get`, `set`, `unset` | License variables |
| `licenses import`, `import-undo` | Bring existing keys in from a CSV file |
| `licenses import-lemon` | Beta. Read a Lemon Squeezy store's license keys and activations through its API and import them, after a preview you confirm |
| `licenses offline mint`, `list`, `machines`, `release` | Offline license files |
| `logs tail`, `logs search` | Follow the authentication log live; search the last 90 days |
| `webhooks list`, `create`, `update`, `delete` | Manage webhooks |
| `webhooks test`, `rotate-secret`, `deliveries`, `replay` | Check and repair deliveries |
| `security list`, `block`, `unblock`, `allow`, `unallow` | Device and IP lists for an app |
| `api <method> <path>` | An authenticated request to any Developer API route |
| `mcp` | Run the MCP server, for an AI assistant to work with your apps and licenses. See [MCP server](#mcp-server) |
| `completion <shell>` | Shell completion for bash, zsh, fish and PowerShell |

An app can be given by ID, by name, or by the start of either. `licenses revoke`, `activate`, `reset-hwid` and `delete` take several keys at once.

## Export

```sh
authforge export                          # the whole account, as authforge-account-export-<date>.json
authforge export --csv --app "My Game"    # one app's licenses, as a CSV that `licenses import` reads back
```

The JSON file is the one that "Download my data" in the dashboard saves: the account, its apps, every license with its buyer email and device IDs, the machines activated offline, webhooks, customer portal and store settings, the list of API keys, the affiliate record, credit transactions and the audit log. The file itself lists what an export leaves out, such as request logs. Secrets are never in it: no app secret, signing key, webhook secret, store key or API key.

The CSV is of one app, because an import is into one app; its default name is `authforge-licenses-<app-id>-<date>.csv`. After writing it, the command names what a line could not carry: a device ID that contains `;` or `|` or a space at an edge, and a key the import would refuse.

`--out <path>` chooses the file and `--out -` prints the export to stdout, with nothing else there; it is for a pipe or a redirect, and is refused when stdout is a terminal. `--section licenses,apps` writes only those sections of the JSON file. With `--json` the command prints one object that describes the result: the file, and the rows of each section or the CSV's rows and warnings.

The command needs the `export:account` scope, which comes with nothing else: not with `authforge login`, not with `--scopes all`, not with a key that may do everything else. There are two ways to get it:

- `authforge login --scopes +export:account`, then tick "Export all account data" on the pairing page, where it is shown unticked.
- Create a key with "Export all account data" ticked on the dashboard's [API Keys page](https://app.authforge.cc/api-keys) and set `AUTHFORGE_API_KEY` to it.

The file holds your buyers' emails and device IDs. It is created so that only your user can read it, it never replaces an existing file unless `--force` (or `--yes`) is given, and it appears under its name only when the export is complete. A large account takes many requests: when the API's rate limit is reached the command waits and goes on. Each export is recorded in your account's audit log. An AI agent should run this command only when you ask for an export: it is the whole account's buyer data.

## Scripts and CI

Set `AUTHFORGE_API_KEY` to a key from the [dashboard](https://app.authforge.cc/api-keys); nothing is stored and no sign-in is needed.

```sh
export AUTHFORGE_API_KEY=af_live_...
export AUTHFORGE_APP="My Game"

# 50 keys, one per line, into a file
authforge licenses create -n 50 --days 365 --label reseller-7 > keys.txt

# Revoke every license of one customer
authforge licenses list --all --json \
  | jq -r '.licenses[] | select(.email == "sam@example.com") | .licenseKey' \
  | xargs authforge licenses revoke --yes
```

What scripts can rely on:

- **stdout carries the result and nothing else.** Progress, hints and errors go to stderr.
- **`--json`** prints one JSON document (`logs tail --json` prints one object per line). An error is then JSON on stderr: `{"error":{"code","message","hint","status"}}`.
- **Piped output is plain.** Tables become tab-separated lines with no header and no colour.
- **Nothing waits for an answer in a pipeline.** Without a terminal, a command that needs a confirmation fails and says to pass `--yes`. `--no-input` does the same on a terminal.
- **Creating licenses is safe to retry**: the request carries an idempotency key.
- **`--wait`** waits out a rate limit instead of failing.

| Exit code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Failed |
| 2 | Wrong usage: an unknown command or flag, a bad value |
| 3 | Not signed in, key expired or revoked, or a scope is missing |
| 4 | Not found |
| 5 | Rate limited, or a limit of the account was reached |
| 6 | Out of credits |
| 7 | AuthForge could not be reached, or is in maintenance |
| 130 | Interrupted with Ctrl+C |

## MCP server

[![AuthForge MCP server on Glama](https://glama.ai/mcp/servers/AuthForgeCC/authforge-cli/badges/score.svg)](https://glama.ai/mcp/servers/AuthForgeCC/authforge-cli)

`authforge mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server. With it an AI assistant that speaks MCP (Claude Code, Claude Desktop, an editor) can look at your apps, licenses, authentication log and credit balance, and change them if you allow it. It runs on your machine, started by the assistant, and talks to the same Developer API as every other command. This is the server that manages your account; the documentation search server at docs.authforge.cc is a different one.

Give it a key first. Either sign in once, best with a key that can only look:

```sh
npx -y authforge@latest login --scopes read
```

or create a key in the [dashboard](https://app.authforge.cc/api-keys) and pass it as `AUTHFORGE_API_KEY` in the configuration below.

**Claude Code:**

```sh
claude mcp add --transport stdio authforge -- npx -y authforge@latest mcp
```

With a key from the dashboard instead of a sign-in, put `--env` first: `claude mcp add --env AUTHFORGE_API_KEY=af_live_... --transport stdio authforge -- npx -y authforge@latest mcp`. (`--env` takes several values, so the server's name must not come straight after it.)

**Claude Desktop** and other clients that take a JSON configuration (in Claude Desktop: Settings, Developer, Edit Config; leave `env` out to use the sign-in):

```json
{
  "mcpServers": {
    "authforge": {
      "command": "npx",
      "args": ["-y", "authforge@latest", "mcp"],
      "env": { "AUTHFORGE_API_KEY": "af_live_..." }
    }
  }
}
```

Nothing needs to be installed first: `npx` fetches the package. The server needs Node.js 22.12 or later. Keep `@latest`: without it, `npx` runs an `authforge` that is installed globally, and one older than 2.2.0 has no `mcp` command.

Setup in more detail, every tool, and troubleshooting: [docs.authforge.cc/mcp-server](https://docs.authforge.cc/mcp-server).

For MCP directories: the server's entry in the [MCP Registry](https://registry.modelcontextprotocol.io) is `server.json`, under the name `cc.authforge/mcp`; `claude-plugin/` is a Claude Code plugin that starts it read-only, pinned to this release; and `llms-install.md` is the setup written for an assistant that installs it.

### What it can do

Read tools, always there (each only when the key has its scope):

| Tool | Returns | Scope |
| --- | --- | --- |
| `get_account` | The key's first characters, scopes and expiry; credit balance, today's use, 7-day average and runway; which write tools are on | any; `read:account` for the balance |
| `list_apps`, `get_app` | Apps; one app's settings, whether its software must send the app secret, and its public key | `read:apps` |
| `get_app_stats`, `get_app_variables` | Authentications over 24 hours or 7 days; an app's variables | `read:apps` |
| `list_licenses`, `get_license` | A page of licenses; one license with its devices and variables | `read:licenses` |
| `search_logs`, `list_app_problems` | The authentication log, newest first; failures grouped by license and reason | `read:logs` |
| `list_webhooks` | Webhooks with the host they send to and how deliveries are doing | `read:webhooks` |

Write tools, only when the server is started with `--allow-writes` (add it after `mcp` in the configuration) **and** the key has the scope:

| Tool | Changes | Undo | Scope |
| --- | --- | --- | --- |
| `create_app` | Adds an app, and creates one file on your machine with its app ID and public key, and its app secret only if the app requires it | Delete the app in the dashboard or with `authforge apps delete`; delete the file by hand | `write:apps` |
| `create_license` | Adds one license | `revoke_license`; delete it in the dashboard or the CLI | `write:licenses` |
| `revoke_license` | The license stops validating | `activate_license` | `write:licenses` |
| `activate_license` | A revoked license validates again | `revoke_license` | `write:licenses` |
| `extend_license` | The license's expiry date | Call it again with the old date, which the result gives | `read:licenses`, `write:licenses` |
| `reset_license_hwid` | Forgets the devices bound to the license | None | `write:licenses` |
| `set_app_variables` | Variables of one app | Set back the old values, which the result gives | `read:apps`, `write:apps` |
| `set_license_variables` | Variables of one license | Set back the old values, which the result gives | `read:licenses`, `write:licenses` |

### What it will not do

- **No secrets.** No tool returns an app secret, or a webhook's signing secret or address. The assistant never sees them. (`get_app` does return an app's public key: that one is meant to be built into your app and is not a secret.)
- **A new app's credentials go to a file, not to the assistant.** `create_app` writes the app ID and the public key to a new file on your machine, as `AUTHFORGE_APP_ID` and `AUTHFORGE_PUBLIC_KEY` lines, and tells the assistant only where the file is. A new app does not require its app secret (its software validates with an SDK 3.1.0 or later and no secret), so the file holds none, and the result tells the assistant to put none into the app; the secret of such an app is for a server of your own, and you get one by rotating it in the dashboard. For an app that does require its secret, the file also holds an `AUTHFORGE_APP_SECRET` line. The assistant can name the place (say, `.env.authforge` in your project); otherwise the file goes to `app-credentials` in the CLI's own folder. An existing file is never overwritten. Keep the file out of version control. If it cannot be written, the result says so; for an app that requires its secret, it says how to get one in the dashboard instead: rotate it under the app's settings, Danger zone.
- **One thing a call.** Every write tool changes one app or one license. There is no bulk tool, and nothing is deleted.
- **No export.** No tool hands over the whole account. `authforge export` is a command for you to run, and a key that has the `export:account` scope gives the server no tool for it.
- **No writes unless you say so.** Without `--allow-writes` no tool changes anything, whatever the key may do. With it, a key without a write scope still gets no write tool.
- **Only what it names.** Each tool returns a fixed list of fields, not what the API answered.

Two things to know before you turn it on. What the tools return goes to the assistant and to whoever runs its model: customer emails, IP addresses and device IDs among it. And labels, variables and log fields are text that other people wrote (a device ID in the log is whatever a customer's machine sent), so an assistant can be misled by it; a read-only key, or no `--allow-writes`, limits what a misled assistant can do.

## Environment

| Variable | |
| --- | --- |
| `AUTHFORGE_API_KEY` | Use this key instead of a stored sign-in |
| `AUTHFORGE_APP` | The app to work on when `--app` is not given |
| `AUTHFORGE_KEY_STORAGE` | Where `login` keeps the key: `keychain` or `file` |
| `AUTHFORGE_CONFIG_DIR` | Where settings are kept. Default: `%APPDATA%\authforge` on Windows, `$XDG_CONFIG_HOME/authforge` or `~/.config/authforge` elsewhere |
| `AUTHFORGE_ASCII` | Set to `1` to draw with plain ASCII characters |
| `NO_COLOR` | Turn colour off (`--no-color` does the same) |

## Shell completion

```sh
authforge completion powershell >> $PROFILE
authforge completion bash > ~/.local/share/bash-completion/completions/authforge
authforge completion zsh > ~/.zfunc/_authforge
authforge completion fish > ~/.config/fish/completions/authforge.fish
```

## When something goes wrong

Errors say what happened and what to do next. The common ones:

- **"This key lacks write:licenses"**: the key was paired without that scope. `authforge login --scopes +write:licenses` pairs a new one that has it.
- **"This key lacks the export:account scope"**: no sign-in has it unless it was asked for by name. `authforge login --scopes +export:account`, and tick "Export all account data" on the pairing page.
- **"Your key expired"**: keys paired by `login` live 7, 30 or 90 days. Run `authforge login` again.
- **Rate limited**: wait the time the message names, or pass `--wait`.
- **Out of credits**: buy more at [app.authforge.cc/buy-credits](https://app.authforge.cc/buy-credits).

`--debug` prints each API request to stderr, without the key.

## Documentation

- This CLI: [docs.authforge.cc/cli](https://docs.authforge.cc/cli)
- Its MCP server: [docs.authforge.cc/mcp-server](https://docs.authforge.cc/mcp-server)
- The API it talks to: [docs.authforge.cc](https://docs.authforge.cc)
- For AI coding agents that run this CLI or work on its code: [`AGENTS.md`](AGENTS.md)
- Protecting your own software with AuthForge is the job of the SDKs, for example [`@authforgecc/sdk`](https://www.npmjs.com/package/@authforgecc/sdk) for Node.js. This package is the management tool, not an SDK.

## Development

```sh
npm ci
npm run check    # type-check, tests, build, and a smoke run of the built binary
npm run dev      # build and open the interactive mode
```

The tests run every command and the interactive mode against a local fake of the API; nothing talks to the real service.

`npm run fake-api` runs that fake API as a program, with a made-up account in it, to try the CLI or the MCP server by hand without touching the real service. It prints its address and two keys that work only against it (one that may only look, one that may change things); give them to the CLI or to an MCP client's configuration as `AUTHFORGE_API_URL` and `AUTHFORGE_API_KEY`.

The pictures in `media/` are made by `npm run media`: it records the real interactive mode and commands against that same fake API with made-up data (`test/media-demo.ts`), draws the frames as a terminal window and photographs them. It needs Edge, Chrome or Chromium and `ffmpeg`; run it again after changing how a screen looks.

### Releasing

A tag publishes. Raise the version, push the commit and its tag, and `.github/workflows/release.yml` checks the tag against `package.json`, runs `npm run check` and publishes to npm with provenance:

```sh
npm version patch    # or minor, major: edits package.json and the lockfile, commits, tags vX.Y.Z
git push origin main --follow-tags
```

No npm token is stored: the package on npmjs.com names this repository and `release.yml` as its trusted publisher.

`npm version` also runs `scripts/sync-version.mjs`, which writes the new version into `server.json` and into the pinned version of `claude-plugin/`, and stages them, so they are part of the version commit; a test fails when they differ from `package.json`. After the npm job, a second job in `release.yml` publishes `server.json` to the MCP Registry once npm serves the new version with its `mcpName`. It signs in with the repository secret `MCP_PRIVATE_KEY`, the Ed25519 private key in hex whose public half is the `v=MCPv1` TXT record on `authforge.cc`; without that secret the job skips the registry and says so.

## Thanks

The `authforge` name on npm belonged to Hosung ([devho](https://www.npmjs.com/~devho), [devho.net](https://devho.net)), who generously handed it over so the CLI could have it. Thank you, Hosung. Versions 1.x of this package are his earlier, unrelated project; the CLI begins at 2.0.0.

## Licence

MIT
