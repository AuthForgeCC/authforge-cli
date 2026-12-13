import type { Handler } from "../core/command.js";
import { ToolHost } from "../mcp/host.js";
import { serve } from "../mcp/server.js";

/**
 * `authforge mcp`: the management MCP server, over standard input and output.
 *
 * Standard output belongs to the protocol. Everything else this command has to
 * say (the notice below, a wait for a rate limit, `--debug` request lines)
 * goes to standard error, where a client keeps it in its log.
 */
export const serveMcp: Handler = async (ctx) => {
  const { io, services, flags } = ctx;
  const allowWrites = flags.bool("allow-writes");

  if (io.stdin.isTTY === true) {
    io.error(
      "authforge mcp is a server for an MCP client (Claude Code, Claude Desktop, an editor) to start: it reads and writes JSON-RPC, not text for people.\n" +
        "`authforge mcp --help` shows the configuration to give the client. Ctrl+C stops it."
    );
  }
  io.error(
    `authforge mcp ${services.version}: ${
      allowWrites ? "write tools on (--allow-writes), for the scopes the key holds" : "read tools only (start with --allow-writes for write tools)"
    }`
  );

  await serve({
    input: io.stdin,
    write: (line) => {
      io.stdout.write(`${line}\n`);
    },
    log: (text) => io.error(text),
    version: services.version,
    host: new ToolHost(services, { allowWrites, log: (text) => io.error(text) }),
    signal: ctx.signal
  });
};
