// Builds dist/ui.html from src/ui.html: inlines src/watch.js at `/* @include watch.js */`, and
// sets `const DEV`. The release build (default) removes everything between
// `<!-- DEV:start` and `<!-- DEV:end -->` (the fixture loader's markup), and between
// `/* DEV:start` and `/* DEV:end */` (its script); `--dev` keeps both.
//
//   node scripts/build-ui.mjs [--dev] [--out <file>]   (default dist/ui.html)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const dev = process.argv.includes("--dev");
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
let html = src("ui.html");
const include = "/* @include watch.js */";
if (!html.includes(include)) throw new Error("src/ui.html has no watch.js include");
html = html.replace(include, () => src("watch.js"));
if (!/const DEV = false;/.test(html)) throw new Error("src/ui.html has no `const DEV = false;`");
html = html.replace("const DEV = false;", `const DEV = ${dev};`);
if (!dev) {
  html = html.replace(/[ \t]*<!-- DEV:start[\s\S]*?<!-- DEV:end -->\n?/g, "");
  html = html.replace(/[ \t]*\/\* DEV:start[\s\S]*?\/\* DEV:end \*\/\n?/g, "");
}
const at = process.argv.indexOf("--out");
const out = at > 0 ? process.argv[at + 1] : new URL("../dist/ui.html", import.meta.url);
if (at < 0) mkdirSync(new URL("../dist/", import.meta.url), { recursive: true });
writeFileSync(out, html);
console.log(`wrote ${at > 0 ? out : "dist/ui.html"} (${dev ? "dev" : "release"})`);
