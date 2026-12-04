// Makes the pictures in media/: stills of the interactive mode and of a few
// commands (PNG), and a short demo (GIF).
//
// What is drawn is the CLI's own output. test/media-demo.ts runs the real
// interactive mode and the real commands against the fake API with made-up
// data and records every frame, colour codes included; this script lays those
// frames out as a terminal window in HTML, photographs the page with a
// Chromium browser, and has ffmpeg join the demo's frames.
//
//   npm run media
//
// Needs Edge, Chrome or Chromium (set MEDIA_BROWSER to its path if it is not
// found) and ffmpeg on the PATH. Not part of `npm run check`.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
// Inside node_modules, so the recorder's bundle finds React and Ink.
const work = path.join(root, "node_modules", ".cache", "authforge-media");
const out = path.join(root, "media");
const keep = process.argv.includes("--keep");

// ---- the look ------------------------------------------------------------------

const FONT_SIZE = 14;
const LINE = 20;
const PAD_X = 18;
const PAD_Y = 12;
const BAR = 34;
/** Device pixels per CSS pixel: stills are sharp on a high-density screen, the demo stays small. */
const STILL_SCALE = 2;
const DEMO_SCALE = 1.5;
const THEME = {
  background: "#0f1218",
  foreground: "#d5dae2",
  bar: "#181c24",
  barLine: "#232833",
  title: "#7f8794",
  // black, red, green, yellow, blue, magenta, cyan, white, then the bright eight
  colours: [
    "#1b1f27", "#f2726a", "#5cb88a", "#e2b25a", "#6eb1f7", "#c39bef", "#5ac8d4", "#d5dae2",
    "#6a7381", "#ff8f87", "#7fd3a6", "#f0c97a", "#93c7ff", "#d6b8ff", "#84dde6", "#f3f5f8"
  ]
};

// ---- colour codes to cells --------------------------------------------------------

const TOKEN = /\u001b\[([0-9;?]*)([ -/]*[@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\r\n|\r|\n|[^\u001b\r\n]/gu;

function colour256(n) {
  if (n < 16) return THEME.colours[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return rgb(v, v, v);
  }
  const c = n - 16;
  const level = (i) => (i === 0 ? 0 : 55 + i * 40);
  return rgb(level(Math.floor(c / 36)), level(Math.floor(c / 6) % 6), level(c % 6));
}
const rgb = (r, g, b) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const parts = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const blend = (a, b, amount) => {
  const [x, y] = [parts(a), parts(b)];
  return rgb(...x.map((v, i) => v * amount + y[i] * (1 - amount)));
};

function applySgr(style, params) {
  const codes = params === "" ? [0] : params.split(";").map(Number);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) Object.assign(style, { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false });
    else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 22) style.bold = style.dim = false;
    else if (code === 3) style.italic = true;
    else if (code === 23) style.italic = false;
    else if (code === 4) style.underline = true;
    else if (code === 24) style.underline = false;
    else if (code === 7) style.inverse = true;
    else if (code === 27) style.inverse = false;
    else if (code >= 30 && code <= 37) style.fg = THEME.colours[code - 30];
    else if (code >= 90 && code <= 97) style.fg = THEME.colours[code - 90 + 8];
    else if (code === 39) style.fg = null;
    else if (code >= 40 && code <= 47) style.bg = THEME.colours[code - 40];
    else if (code >= 100 && code <= 107) style.bg = THEME.colours[code - 100 + 8];
    else if (code === 49) style.bg = null;
    else if (code === 38 || code === 48) {
      const key = code === 38 ? "fg" : "bg";
      if (codes[i + 1] === 2) {
        style[key] = rgb(codes[i + 2], codes[i + 3], codes[i + 4]);
        i += 4;
      } else if (codes[i + 1] === 5) {
        style[key] = colour256(codes[i + 2]);
        i += 2;
      }
    }
  }
}

/** What a terminal would show after `ansi` is written to it: rows of cells. */
function cells(ansi) {
  const rows = [[]];
  let row = 0;
  let column = 0;
  const style = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false };
  for (const match of ansi.matchAll(TOKEN)) {
    const [text, params, final] = match;
    if (final !== undefined) {
      const n = Number(params) || 1;
      if (final === "m") applySgr(style, params);
      else if (final === "K") rows[row].length = params === "2" ? 0 : Math.min(rows[row].length, column);
      else if (final === "G") column = n - 1;
      else if (final === "A") row = Math.max(0, row - n);
      continue;
    }
    if (text.startsWith("\u001b")) continue;
    if (text === "\r") {
      column = 0;
    } else if (text === "\n" || text === "\r\n") {
      row++;
      column = 0;
      rows[row] ??= [];
    } else {
      while (rows[row].length < column) rows[row].push({ char: " ", style: {} });
      rows[row][column++] = { char: text, style: { ...style } };
    }
  }
  return rows;
}

// ---- cells to HTML ------------------------------------------------------------------

const escapeHtml = (text) => text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]);
const BOX = { "─": "h", "│": "v", "╭": "tl", "╮": "tr", "╰": "bl", "╯": "br" };

function css(style) {
  let fg = style.fg ?? THEME.foreground;
  let bg = style.bg ?? null;
  if (style.inverse) [fg, bg] = [bg ?? THEME.background, fg];
  if (style.dim) fg = blend(fg, bg ?? THEME.background, 0.55);
  return [
    fg !== THEME.foreground ? `color:${fg}` : "",
    bg ? `background:${bg}` : "",
    style.bold ? "font-weight:700" : "",
    style.italic ? "font-style:italic" : "",
    style.underline ? "text-decoration:underline" : ""
  ]
    .filter(Boolean)
    .join(";");
}

function rowHtml(row) {
  let html = "";
  let index = 0;
  while (index < row.length) {
    const look = css(row[index].style);
    let end = index;
    while (end < row.length && css(row[end].style) === look) end++;
    let inner = "";
    for (let i = index; i < end; i++) {
      const char = row[i].char;
      if (char === "─") {
        // One element for a whole run, so a rule has no seams.
        let run = 1;
        while (i + run < end && row[i + run].char === "─") run++;
        inner += `<b class="h" style="width:${run}ch"></b>`;
        i += run - 1;
      } else if (BOX[char]) {
        inner += `<b class="${BOX[char]}"></b>`;
      } else if (char.codePointAt(0) > 0x7e) {
        // A symbol the font may not have: its own cell, whatever glyph steps in.
        inner += `<b class="c">${escapeHtml(char)}</b>`;
      } else {
        inner += escapeHtml(char);
      }
    }
    html += look ? `<span style="${look}">${inner}</span>` : inner;
    index = end;
  }
  return `<div class="r">${html}</div>`;
}

function windowHtml(rows, lineCount) {
  const lines = Array.from({ length: lineCount }, (_unused, i) => rowHtml(rows[i] ?? [])).join("");
  return `<div class="win"><div class="bar"><i></i><i></i><i></i><span>authforge</span></div><div class="scr">${lines}</div></div>`;
}

function page(windows, { width, height, perRow }) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:${THEME.background};overflow:hidden}
body{font:${FONT_SIZE}px/${LINE}px "Cascadia Mono","Cascadia Code","SF Mono",Menlo,Consolas,"DejaVu Sans Mono",monospace;color:${THEME.foreground};font-variant-ligatures:none}
.sheet{display:grid;grid-template-columns:repeat(${perRow},${width}px)}
.win{width:${width}px;height:${height}px;overflow:hidden;background:${THEME.background}}
.bar{height:${BAR}px;background:${THEME.bar};border-bottom:1px solid ${THEME.barLine};position:relative}
.bar i{position:absolute;top:11px;width:12px;height:12px;border-radius:50%}
.bar i:nth-child(1){left:14px;background:#ff5f57}.bar i:nth-child(2){left:34px;background:#febc2e}.bar i:nth-child(3){left:54px;background:#28c840}
.bar span{position:absolute;left:0;right:0;top:0;line-height:${BAR}px;text-align:center;color:${THEME.title};font:500 12.5px/${BAR}px "Segoe UI",system-ui,-apple-system,sans-serif}
.scr{padding:${PAD_Y}px ${PAD_X}px}
.r{height:${LINE}px;white-space:pre;overflow:hidden}
.r b{font-weight:inherit;display:inline-block;width:1ch;height:${LINE}px;vertical-align:top;position:relative}
.c{text-align:center}
/* Lines and corners are all borders, so the browser snaps them to the pixel grid alike and they meet. */
.h::before,.tl::before,.tr::before,.bl::before,.br::before,.v::before{content:"";position:absolute;border:0 solid currentColor}
.h::before{left:0;right:0;top:${LINE / 2 - 1}px;border-top-width:1px}
.v::before{top:0;bottom:0;right:0;width:calc(50% + .5px);border-left-width:1px}
.tl::before,.tr::before,.bl::before,.br::before{width:calc(50% + .5px)}
.tl::before{right:0;top:${LINE / 2 - 1}px;bottom:0;border-width:1px 0 0 1px;border-top-left-radius:5px}
.tr::before{left:0;top:${LINE / 2 - 1}px;bottom:0;border-width:1px 1px 0 0;border-top-right-radius:5px}
.bl::before{right:0;top:0;height:${LINE / 2}px;border-width:0 0 1px 1px;border-bottom-left-radius:5px}
.br::before{left:0;top:0;height:${LINE / 2}px;border-width:0 1px 1px 0;border-bottom-right-radius:5px}
</style></head><body><div class="sheet">${windows.join("")}</div></body></html>`;
}

// ---- tools -------------------------------------------------------------------------

function findBrowser() {
  const candidates = [
    process.env.MEDIA_BROWSER,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ].filter(Boolean);
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
    if (spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0) return name;
  }
  throw new Error("No Edge, Chrome or Chromium found. Set MEDIA_BROWSER to the browser's path.");
}

function must(label, command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed: ${result.error?.message ?? (result.stderr || result.stdout || "").trim().split("\n").slice(-6).join("\n")}`);
  }
  return result;
}

const browser = findBrowser();
const browserArgs = [
  "--headless=new",
  `--user-data-dir=${path.join(work, "browser")}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-gpu",
  "--hide-scrollbars",
  // Grey anti-aliasing: sub-pixel colour fringes do not survive a GIF palette or a scaled image.
  "--disable-lcd-text"
];

function photograph(name, html, width, height, scale) {
  const file = path.join(work, `${name}.html`);
  const png = path.join(work, `${name}.png`);
  writeFileSync(file, html);
  rmSync(png, { force: true });
  must(`photographing ${name}`, browser, [
    ...browserArgs,
    `--force-device-scale-factor=${scale}`,
    `--window-size=${width},${height}`,
    `--screenshot=${png}`,
    pathToFileURL(file).href
  ]);
  if (!existsSync(png)) throw new Error(`The browser wrote no screenshot for ${name}.`);
  return png;
}

/** The width of one character cell in CSS pixels, in the font the browser actually picked. */
function measureCell() {
  const file = path.join(work, "measure.html");
  writeFileSync(
    file,
    `${page(['<span id="m" style="position:absolute;white-space:pre">' + "0".repeat(100) + "</span>"], { width: 10, height: 10, perRow: 1 })}
<script>document.body.setAttribute("data-cell", String(document.getElementById("m").getBoundingClientRect().width / 100));
document.body.setAttribute("data-font", [..."Cascadia Mono|Cascadia Code|SF Mono|Menlo|Consolas|DejaVu Sans Mono".split("|")].find((f) => document.fonts.check('14px "' + f + '"')) || "monospace");</script>`
  );
  const dom = must("measuring the font", browser, [...browserArgs, "--dump-dom", pathToFileURL(file).href]).stdout;
  const cell = Number(/data-cell="([\d.]+)"/.exec(dom)?.[1]);
  if (!(cell > 4 && cell < 14)) throw new Error("Could not measure the font's cell width.");
  return { cell, font: /data-font="([^"]+)"/.exec(dom)?.[1] ?? "monospace" };
}

// ---- record ------------------------------------------------------------------------

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
mkdirSync(out, { recursive: true });
must("ffmpeg (is it installed and on the PATH?)", "ffmpeg", ["-version"]);

await build({
  entryPoints: [path.join(root, "test", "media-demo.ts")],
  outfile: path.join(work, "record.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  logLevel: "warning",
  define: { __VERSION__: JSON.stringify(pkg.version), "process.env.NODE_ENV": '"production"' }
});
const recording = path.join(work, "recording.json");
must("recording the demo", process.execPath, [path.join(work, "record.mjs"), recording], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
const { columns, rows, shots, demo, commands } = JSON.parse(readFileSync(recording, "utf8"));

// ---- draw --------------------------------------------------------------------------

const { cell, font } = measureCell();
// Even, so a frame scales to whole pixels at 1.5.
const width = 2 * Math.ceil((columns * cell + 2 * PAD_X) / 2);
const heightFor = (lines) => BAR + 2 * PAD_Y + lines * LINE;
const made = [];
const finish = (name, from) => {
  const to = path.join(out, name);
  rmSync(to, { force: true });
  // A palette is enough for a terminal and makes the PNG a fraction of the size.
  must(`writing ${name}`, "ffmpeg", [
    "-y", "-loglevel", "error", "-i", from,
    "-vf", "split[a][b];[a]palettegen=max_colors=255:reserve_transparent=0:stats_mode=single[p];[b][p]paletteuse=dither=none",
    "-frames:v", "1", "-update", "1", to
  ]);
  made.push(`${name}  ${(statSync(to).size / 1024).toFixed(0)} KB`);
};

// Stills of the interactive mode.
for (const [name, ansi] of Object.entries(shots)) {
  const height = heightFor(rows);
  finish(`${name}.png`, photograph(`still-${name}`, page([windowHtml(cells(ansi), rows)], { width, height, perRow: 1 }), width, height, STILL_SCALE));
}

// A few commands, one after the other, in one window.
{
  const prompt = (command) => `\u001b[38;2;92;184;138m$\u001b[39m \u001b[1m${command}\u001b[22m`;
  const lines = [];
  for (const { command, ansi } of commands) {
    if (lines.length) lines.push([]);
    lines.push(...cells(prompt(command)));
    const output = cells(ansi);
    while (output.length && output.at(-1).length === 0) output.pop();
    lines.push(...output);
  }
  const height = heightFor(lines.length);
  finish("commands.png", photograph("still-commands", page([windowHtml(lines, lines.length)], { width, height, perRow: 1 }), width, height, STILL_SCALE));
}

// The demo: its frames on sheets, cut apart and joined by ffmpeg.
{
  const height = heightFor(rows);
  const PER_ROW = 4;
  const PER_SHEET = 16;
  const tile = { w: Math.round(width * DEMO_SCALE), h: Math.round(height * DEMO_SCALE) };
  if (tile.w !== width * DEMO_SCALE || tile.h !== height * DEMO_SCALE) {
    throw new Error(`A frame of ${width}x${height} does not scale to whole pixels at ${DEMO_SCALE}.`);
  }
  const frameDir = path.join(work, "frames");
  mkdirSync(frameDir);
  // The same picture twice in a row is one frame shown for longer.
  const frames = [];
  for (const frame of demo) {
    if (frames.length && frames.at(-1).ansi === frame.ansi) frames.at(-1).ms += frame.ms;
    else frames.push({ ...frame });
  }
  for (let start = 0, sheet = 0; start < frames.length; start += PER_SHEET, sheet++) {
    const group = frames.slice(start, start + PER_SHEET).map((frame) => windowHtml(cells(frame.ansi), rows));
    while (group.length < PER_SHEET) group.push(group.at(-1));
    const sheetRows = PER_SHEET / PER_ROW;
    const png = photograph(`sheet-${sheet}`, page(group, { width, height, perRow: PER_ROW }), width * PER_ROW, height * sheetRows, DEMO_SCALE);
    must("cutting a sheet", "ffmpeg", [
      "-y", "-loglevel", "error", "-i", png,
      "-vf", `untile=${PER_ROW}x${sheetRows}`,
      "-fps_mode", "passthrough", "-start_number", String(start),
      path.join(frameDir, "f%04d.png")
    ]);
  }
  const list = frames.map((frame, i) => `file 'f${String(i).padStart(4, "0")}.png'\nduration ${(frame.ms / 1000).toFixed(2)}`);
  // The concat reader ignores the last duration unless the file is named once more.
  list.push(`file 'f${String(frames.length - 1).padStart(4, "0")}.png'`);
  writeFileSync(path.join(frameDir, "list.txt"), `${list.join("\n")}\n`);
  const gif = path.join(out, "demo.gif");
  rmSync(gif, { force: true });
  must("joining the demo", "ffmpeg", [
    "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.txt",
    "-vf", "fps=10,split[a][b];[a]palettegen=max_colors=128:reserve_transparent=0:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
    "-loop", "0", gif
  ], { cwd: frameDir });
  const seconds = frames.reduce((sum, frame) => sum + frame.ms, 0) / 1000;
  made.push(`demo.gif  ${(statSync(gif).size / 1024).toFixed(0)} KB, ${frames.length} frames, ${seconds.toFixed(1)} s, ${tile.w}x${tile.h}`);
}

if (!keep) rmSync(work, { recursive: true, force: true });
console.log(`media: ${columns}x${rows} cells of ${cell.toFixed(2)}x${LINE} px in ${font}\n  ${made.join("\n  ")}`);
