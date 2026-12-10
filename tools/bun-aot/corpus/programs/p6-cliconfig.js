// CLI: parse argv flags, read a JSON config file, render lines through a {name} template
const { readFileSync } = require("fs");
function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) opts[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) opts[a.slice(2)] = argv[++i];
      else opts[a.slice(2)] = true;
    } else if (a.startsWith("-")) {
      for (const c of a.slice(1)) opts[c] = true;
    } else opts._.push(a);
  }
  return opts;
}
const render = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : "?"));
const opts = parseArgs(process.argv.slice(2));
const cfg = JSON.parse(readFileSync(opts.config, "utf8"));
console.log(render(cfg.title, { name: cfg.name, n: cfg.items.length }));
for (const it of cfg.items) console.log(render(opts.format || "- {id}: {label}", it));
if (opts.v) console.log("verbose: " + opts._.join(","));
