import type { Server } from "node:http";
import { describe, expect, it } from "vitest";
import { listenForFetch, PORTS_FETCH_REFUSES } from "./listen.js";

describe("a test server's port", () => {
  it("is given back when fetch would refuse it, and another one asked for", async () => {
    const offered = [2049, 6000, 51234];
    let closed = 0;
    const server = {
      listen: (_port: number, _host: string, done: () => void) => done(),
      address: () => ({ port: offered[0] }),
      close: (done: () => void) => {
        closed += 1;
        offered.shift();
        done();
      }
    } as unknown as Server;
    expect(await listenForFetch(server)).toBe("http://127.0.0.1:51234");
    expect(closed).toBe(2);
  });

  it("is refused by this Node's fetch when it is on the list, before anything is sent", async () => {
    for (const port of [1719, 2049, 6000, 6697, 10080]) {
      expect(PORTS_FETCH_REFUSES.has(port)).toBe(true);
      const error = await fetch(`http://127.0.0.1:${port}/`).then(
        () => null,
        (reason: { cause?: { message?: string } }) => reason
      );
      expect(error?.cause?.message, String(port)).toBe("bad port");
    }
  });
});
