import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Ports `fetch` refuses to connect to: the "bad ports" of the Fetch standard
 * (https://fetch.spec.whatwg.org/#port-blocking), as Node 24's fetch has them.
 * A request to one fails at once with "bad port", whatever is listening.
 */
export const PORTS_FETCH_REFUSES: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080
]);

/**
 * Starts a test server on a free port of 127.0.0.1 that `fetch` will connect
 * to, and returns its address.
 *
 * The system chooses the port. Where its range for that starts low (1024 on
 * some Windows machines), it now and then chooses one of the ports above, and
 * every request of that test then fails with a network error. Such a port is
 * given back and another one asked for.
 */
export async function listenForFetch(server: Server): Promise<string> {
  for (;;) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    if (!PORTS_FETCH_REFUSES.has(port)) {
      return `http://127.0.0.1:${port}`;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
