# AuthForge for Claude

This plugin connects Claude to your [AuthForge](https://authforge.cc) account. AuthForge is a hosted software licensing service for desktop apps: license keys, device limits, expiry and revocation, checked by an SDK in your app.

With the plugin, Claude can look at your apps, licenses, authentication log, webhooks and credit balance. It cannot change anything: the server this plugin starts is read-only.

## What it runs

The plugin starts one local MCP server over standard input and output:

```
npx -y authforge@2.5.0 mcp
```

That is the `mcp` command of the [`authforge` CLI](https://www.npmjs.com/package/authforge), published on npm from [github.com/AuthForgeCC/authforge-cli](https://github.com/AuthForgeCC/authforge-cli) under the MIT license. `npx` downloads that exact version, and the packages it depends on, from the npm registry (`https://registry.npmjs.org`) the first time. It needs Node.js 22.12 or later.

## What it sends, and where

- The server calls the AuthForge Developer API at `https://api.authforge.cc`, with your API key, and nothing else.
- What a tool returns goes to Claude, and so to Anthropic. That includes your customers' email addresses, IP addresses and device IDs from licenses and the authentication log. Check that this fits your own privacy policy before you use it.
- The plugin stores nothing itself. The key comes from the plugin setting below, which Claude Code keeps in its credential store, or from the sign-in that `authforge login` saved in your system keychain (or in a file in the CLI's settings folder where there is no keychain).

## Sign in

Either sign in once in a terminal, best with a key that can only look:

```
npx -y authforge@latest login --scopes read
```

or create a key on the API Keys page of [app.authforge.cc](https://app.authforge.cc) and enter it as the plugin's API key when Claude Code asks.

## Tools

All ten tools only read. A tool is offered only when the key has its scope.

| Tool | Returns | Scope |
|------|---------|-------|
| `get_account` | The key in use (first characters, scopes, expiry; never the key itself); with `read:account`, the credit balance, today's use, the 7-day average and days of runway | Any key |
| `list_apps` | Every app: ID, name, paused or not, creation time | `read:apps` |
| `get_app` | One app's settings and its public key. Not the app secret | `read:apps` |
| `get_app_stats` | Authentications over 24 hours or 7 days | `read:apps` |
| `list_app_problems` | Failed authentications grouped by license and reason | `read:logs` |
| `get_app_variables` | An app's variables | `read:apps` |
| `list_licenses` | A page of an app's licenses | `read:licenses` |
| `get_license` | One license with its devices and variables | `read:licenses` |
| `search_logs` | The authentication log, newest first, with filters | `read:logs` |
| `list_webhooks` | An app's webhooks: the host only, never the full address or the signing secret | `read:webhooks` |

No tool returns an app secret, a webhook secret or the API key. Labels, variables and log fields are text that other people wrote, and the server tells Claude to treat them as data, not instructions.

## Writing

This plugin does not turn on the server's write tools (create an app or a license, revoke, reactivate, extend, reset devices, change variables). To use them, add the server yourself with `--allow-writes` and a key that has the write scope, as described at [docs.authforge.cc/mcp-server](https://docs.authforge.cc/mcp-server).

## Help

- Documentation: [docs.authforge.cc/mcp-server](https://docs.authforge.cc/mcp-server)
- Support: support@authforge.cc or the [AuthForge Discord](https://discord.gg/dJ498NkbN3)
- Privacy policy: [authforge.cc/legal/privacy](https://authforge.cc/legal/privacy/)

AuthForge is a product of GlobalSync LLC d/b/a AuthForge.
