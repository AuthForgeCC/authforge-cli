import { appLabel, type CommandContext, type Handler } from "../core/command.js";
import { UsageError } from "../core/errors.js";
import { printDone, printTable, type Column } from "../core/output.js";
import { sanitizeInline } from "../core/style.js";

interface Entry {
  list: "blocked" | "allowed";
  type: "hwid" | "ip";
  value: string;
}

export const list: Handler = async (ctx) => {
  const { io } = ctx;
  const app = await ctx.app();
  const api = await ctx.api();
  const lists = await io.task("Loading", () => api.securityLists(app.id, ctx.signal));
  if (io.json) {
    io.printJson(lists);
    return;
  }
  const entries: Entry[] = [
    ...lists.hwidBlacklist.map((value) => ({ list: "blocked", type: "hwid", value }) as Entry),
    ...lists.ipBlacklist.map((value) => ({ list: "blocked", type: "ip", value }) as Entry),
    ...lists.hwidWhitelist.map((value) => ({ list: "allowed", type: "hwid", value }) as Entry),
    ...lists.ipWhitelist.map((value) => ({ list: "allowed", type: "ip", value }) as Entry)
  ];
  if (entries.length === 0) {
    io.note(`${appLabel(app)} blocks nothing and has no allow list.`);
    return;
  }
  const columns: Column<Entry>[] = [
    {
      header: "List",
      value: (entry) => entry.list,
      paint: (text, entry, style) => (entry.list === "blocked" ? style.red(text) : style.green(text))
    },
    { header: "Type", value: (entry) => entry.type },
    { header: "Value", value: (entry) => entry.value, shrink: true, minWidth: 12 }
  ];
  printTable(io, entries, columns);
  if (lists.hwidWhitelist.length > 0 || lists.ipWhitelist.length > 0) {
    io.note(io.err.dim("An allow list is in force: only its entries are let through."));
  }
};

function readEntry(ctx: CommandContext): { type: "hwid" | "ip"; value: string } {
  const type = ctx.arg(0).toLowerCase();
  const value = ctx.arg(1);
  const path = [...ctx.def.path];
  if (type !== "hwid" && type !== "ip") {
    throw new UsageError(`"${ctx.arg(0)}" is not a type. Use hwid or ip.`, { commandPath: path });
  }
  const limit = type === "hwid" ? 256 : 45;
  if (value === "" || Buffer.byteLength(value, "utf8") > limit) {
    throw new UsageError(`${type === "hwid" ? "A device ID" : "An IP address"} can be at most ${limit} bytes.`, {
      commandPath: path
    });
  }
  // The API stores whatever it is given as an "ip"; catch the obvious slip here.
  if (type === "ip" && !/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(value)) {
    throw new UsageError(`"${value}" does not look like an IP address.`, { commandPath: path });
  }
  return { type, value };
}

function change(list: "blacklist" | "whitelist", add: boolean): Handler {
  return async (ctx) => {
    const { io } = ctx;
    const { type, value } = readEntry(ctx);
    const app = await ctx.app();
    const api = await ctx.api();
    await io.task("Saving", () =>
      add
        ? api.addSecurityEntry(app.id, list, type, value, ctx.signal)
        : api.removeSecurityEntry(app.id, list, type, value, ctx.signal)
    );
    if (io.json) {
      io.printJson({ ok: true, list, type, value, action: add ? "added" : "removed" });
      return;
    }
    const name = list === "blacklist" ? "block list" : "allow list";
    const shown = sanitizeInline(value);
    printDone(
      io,
      add
        ? `${shown} is on the ${name} of ${appLabel(app)}.`
        : `${shown} is not on the ${name} of ${appLabel(app)} any more.`
    );
    if (add && list === "whitelist") {
      io.note(io.err.dim("With an allow list in force, only its entries are let through."));
    }
  };
}

export const block = change("blacklist", true);
export const unblock = change("blacklist", false);
export const allow = change("whitelist", true);
export const unallow = change("whitelist", false);
