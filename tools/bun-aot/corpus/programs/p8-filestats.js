// CLI: scan a directory (argv), report per-file stats through a class hierarchy, async reads,
// tty detection, write a JSON summary to a temp file and read it back
const fs = require("fs");
const path = require("path");
const os = require("os");

class Report {
  constructor(name, text) { this.name = name; this.text = text; }
  get lines() { return this.text.split("\n").filter((l) => l.length > 0).length; }
  get words() { return this.text.split(/\s+/).filter(Boolean).length; }
  get kind() { return "file"; }
  row() { return `${this.kind.padEnd(5)} ${this.name.padEnd(10)} ${String(this.lines).padStart(3)} ${String(this.words).padStart(4)}`; }
}
class JsonReport extends Report {
  get kind() { return "json"; }
  get keys() { return Object.keys(JSON.parse(this.text)).sort().join(","); }
}
class MarkdownReport extends Report {
  get kind() { return "md"; }
  get headings() { return this.text.split("\n").filter((l) => l.startsWith("#")).length; }
}
const pick = (name, text) => name.endsWith(".json") ? new JsonReport(name, text) : name.endsWith(".md") ? new MarkdownReport(name, text) : new Report(name, text);

function parseArgs(argv) {
  const o = { dirs: [], sort: "name", json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--sort") o.sort = argv[++i];
    else if (argv[i] === "--json") o.json = true;
    else o.dirs.push(argv[i]);
  }
  return o;
}

async function scan(dir) {
  const names = fs.readdirSync(dir).sort();
  const out = [];
  for (const n of names) {
    const full = path.join(dir, n);
    if (!fs.statSync(full).isFile()) continue;
    const text = await fs.promises.readFile(full, "utf8");
    out.push(pick(n, text));
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log("stdout: " + (process.stdout.isTTY ? "tty" : "pipe"));
  let all = [];
  for (const d of opts.dirs) all = all.concat(await scan(d));
  if (opts.sort === "words") all.sort((a, b) => b.words - a.words || (a.name < b.name ? -1 : 1));
  for (const r of all) console.log(r.row());
  for (const r of all) {
    if (r instanceof JsonReport) console.log(`  ${r.name} keys=${r.keys}`);
    if (r instanceof MarkdownReport) console.log(`  ${r.name} headings=${r.headings}`);
  }
  const total = all.reduce((acc, r) => ({ lines: acc.lines + r.lines, words: acc.words + r.words }), { lines: 0, words: 0 });
  console.log(`total ${all.length} files, ${total.lines} lines, ${total.words} words`);
  if (opts.json) {
    const tmp = path.join(os.tmpdir(), "p8-summary-" + process.pid + ".json");
    fs.writeFileSync(tmp, JSON.stringify({ files: all.map((r) => r.name), ...total }));
    const back = JSON.parse(fs.readFileSync(tmp, "utf8"));
    fs.unlinkSync(tmp);
    console.log("summary " + back.files.length + " " + back.words + " " + fs.existsSync(tmp));
  }
}
main().catch((e) => { console.log("error: " + e.message); process.exitCode = 1; });
