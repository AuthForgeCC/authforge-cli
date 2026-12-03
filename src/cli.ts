// The entry point: nothing heavy is imported here, so `authforge --version`
// and a scripted command start as fast as Node itself allows.
import module from "node:module";

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  process.stderr.write(
    `authforge needs Node.js 22.12 or later; this is ${process.versions.node}.\nInstall a current Node.js from https://nodejs.org and try again.\n`
  );
  process.exit(1);
}

// Caches compiled code between runs, which roughly halves startup time.
try {
  module.enableCompileCache?.();
} catch {
  // A read-only home directory is no reason to fail.
}

const { run } = await import("./core/run.js");
const { openInBrowser } = await import("./core/browser.js");

const controller = new AbortController();
let interrupts = 0;
process.on("SIGINT", () => {
  interrupts += 1;
  if (interrupts > 1) {
    // A second Ctrl+C does not wait for anything.
    if (process.stderr.isTTY) {
      process.stderr.write("\u001b[?25h\n");
    }
    process.exit(130);
  }
  controller.abort(Object.assign(new Error("Interrupted"), { name: "AbortError" }));
});

const code = await run({
  argv: process.argv.slice(2),
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
  stdin: process.stdin,
  signal: controller.signal,
  openBrowser: (url) => openInBrowser(url)
});

// Exit only once stdout has taken everything: a pipe may still be draining.
process.exitCode = code;
process.stdout.write("", () => process.exit(code));
