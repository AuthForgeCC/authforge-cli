// A small MCP client for the tests: it runs `authforge mcp` in-process, exactly
// as the binary calls it, writes JSON-RPC lines to its standard input and
// reads what it writes to standard output.

import { PassThrough } from "node:stream";
import type { InputStream } from "../src/core/io.js";
import { run } from "../src/core/run.js";
import { Capture, type Sandbox } from "./helpers.js";

export interface McpClientOptions {
  /** Sent as AUTHFORGE_API_KEY. Without it the server uses the sandbox's stored sign-in, if any. */
  key?: string;
  /** Arguments after `mcp`. */
  args?: string[];
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Standard input is a terminal: a person started the server by hand. */
  tty?: boolean;
}

export interface ToolResult {
  isError: boolean;
  /** The text of the result: JSON for a success, a sentence for an error. */
  text: string;
  /** The result parsed as JSON. Throws when it is an error. */
  json<T = any>(): T;
  /** The whole JSON-RPC response. */
  response: any;
}

export class McpClient {
  /** Every line the server wrote to standard output, in order. */
  readonly lines: string[] = [];
  readonly stderr = new Capture();
  /** Resolves with the exit code when the server stops. */
  readonly done: Promise<number>;

  private readonly stdin = new PassThrough() as PassThrough & InputStream;
  private readonly waiting = new Map<string | number, (response: any) => void>();
  private buffer = "";
  private nextId = 1;

  constructor(box: Sandbox, options: McpClientOptions = {}) {
    this.stdin.isTTY = options.tty === true;
    const stdout = {
      write: (chunk: string | Uint8Array): boolean => {
        this.buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        for (let at = this.buffer.indexOf("\n"); at !== -1; at = this.buffer.indexOf("\n")) {
          this.onLine(this.buffer.slice(0, at));
          this.buffer = this.buffer.slice(at + 1);
        }
        return true;
      }
    };
    this.done = run({
      argv: ["mcp", ...(options.args ?? [])],
      env: box.env({ ...(options.key ? { AUTHFORGE_API_KEY: options.key } : {}), ...options.env }),
      stdout,
      stderr: this.stderr,
      stdin: this.stdin,
      platform: "linux",
      sleep: async () => undefined,
      hostname: () => "test-box",
      openBrowser: async () => false,
      loadKeychain: async () => null,
      ...(options.fetch ? { fetch: options.fetch } : {})
    });
  }

  private onLine(line: string): void {
    this.lines.push(line);
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    for (const one of Array.isArray(message) ? message : [message]) {
      const resolve = this.waiting.get(one?.id);
      if (resolve) {
        this.waiting.delete(one.id);
        resolve(one);
      }
    }
  }

  /** Text that standard output holds after its last line break: there should be none. */
  get unfinished(): string {
    return this.buffer;
  }

  /** Writes raw text to the server's standard input. */
  send(raw: string): void {
    this.stdin.write(raw);
  }

  /** The response with this id, when it arrives. */
  expect(id: string | number): Promise<any> {
    return new Promise((resolve) => this.waiting.set(id, resolve));
  }

  /** Sends a request and resolves with its whole response (`result` or `error`). */
  request(method: string, params?: unknown, id: string | number = this.nextId++): Promise<any> {
    const response = this.expect(id);
    this.send(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  notify(method: string, params?: unknown): void {
    this.send(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) })}\n`);
  }

  /** The handshake of a client up to revision 2025-11-25. */
  async initialize(protocolVersion = "2025-11-25"): Promise<any> {
    const response = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    });
    this.notify("notifications/initialized");
    return response;
  }

  /** The names of the tools the server offers. */
  async toolNames(): Promise<string[]> {
    return (await this.tools()).map((tool) => tool.name);
  }

  async tools(): Promise<any[]> {
    return (await this.request("tools/list")).result.tools;
  }

  async call(name: string, args?: Record<string, unknown>): Promise<ToolResult> {
    const response = await this.request("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) });
    if (response.error) {
      throw new Error(`tools/call ${name}: protocol error ${response.error.code} ${response.error.message}`);
    }
    const text: string = response.result.content[0].text;
    return {
      isError: response.result.isError === true,
      text,
      json: () => {
        if (response.result.isError) {
          throw new Error(`${name} failed: ${text}`);
        }
        return JSON.parse(text);
      },
      response
    };
  }

  /** Closes the server's input, as a client does to stop it, and returns the exit code. */
  async close(): Promise<number> {
    this.stdin.end();
    const code = await this.done;
    this.stdin.destroy();
    return code;
  }
}
