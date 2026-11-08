#!/bin/sh
# lint-render-input.sh -- flag widgets that consume input inside render().
#
# The widget contract is: input is consumed in onInput(events, env); render()
# is draw-only and may read env.input.pressed for press feedback, nothing else.
# A render-time read of env.input.hit/key/text/swipe/drag (or a handleBack(env)
# call in render) works by accident on Android and used to fire twice per tap
# on the Kindle runner. It also can never claim a Back, so a widget closing its
# own sub-view from render() pops the whole screen with it.
#
#   tools/lint-render-input.sh            # report, exit 1 if any offender
#   tools/lint-render-input.sh --all      # include dev/ (excluded by default)
#
# A deliberate render-time read (rare: a draw gate on env.input.touch.active)
# is silenced with a trailing "// lint-render-input: allow" comment.
#
# Heuristic: a file either has no onInput export and reads env.input anywhere,
# or has onInput and still reads env.input inside the render() method body.
# Using drawButton's return value (if (drawButton(...))) counts as a read too.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
JS="$ROOT/vibe/android/eink/minimal_phone"
INCLUDE_DEV=0
[ "${1:-}" = "--all" ] && INCLUDE_DEV=1

cd "$JS"
dirs="apps widgets controls services"
[ "$INCLUDE_DEV" = 1 ] && dirs="$dirs dev"

node - $dirs <<'EOF'
const fs = require("fs"), path = require("path");
// A drawButton return value is a render-time env.input.hit read in disguise.
const READ = /env\.input\.(hit|key|text|swipe|drag|touch)\b|handleBack\(env\)|(?:if\s*\(|=|&&|\|\||!)\s*drawButton\(/g;
const ON_INPUT = /\bonInput\s*[:(]|\bonInput\s*=/;
const STRING = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
const RENDER = /\n([ \t]*)render\s*(?::\s*function)?\s*\(\s*ctx/;
const count = (re, s) => (s.match(re) || []).length;
// Top-down walk in raw readdir order (opendir does not sort), files of a
// directory before its subdirectories, symlinked directories not followed.
function walk(top, visit) {
  let dir;
  try { dir = fs.opendirSync(top); } catch { return; }
  const dirs = [], files = [];
  for (let e; (e = dir.readSync()); ) {
    const p = path.join(top, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fs.statSync(p).isDirectory(); } catch {} if (isDir) continue; }
    (isDir ? dirs : files).push(e.name);
  }
  dir.closeSync();
  visit(top, files);
  for (const d of dirs) walk(path.join(top, d), visit);
}
const offenders = [];
for (const top of process.argv.slice(2)) {
  walk(top, (dp, fsNames) => {
    for (const f of fsNames) {
      if (!f.endsWith(".js") || f === "icon.js") continue;
      const p = path.join(dp, f);
      let s = fs.readFileSync(p, "utf8");
      // Drop string literals (a dev tool printing "env.input.text" is not
      // a read) and lines carrying an explicit allow marker.
      s = s.replace(STRING, '""');
      s = s.split("\n").filter((l) => !l.includes("lint-render-input: allow")).join("\n");
      if (!count(READ, s)) continue;
      if (!ON_INPUT.test(s)) {
        offenders.push([p, count(READ, s), "no onInput; render-time input"]);
        continue;
      }
      const m = RENDER.exec(s);
      if (!m) continue;
      const indent = m[1];
      let body = s.slice(m.index + m[0].length);
      // render() ends at the next method at the same indent
      const end = new RegExp("\\n" + indent + "(?:[A-Za-z_$][\\w$]*\\s*(?::\\s*function)?\\s*\\(|\\})").exec(body);
      if (end) body = body.slice(0, end.index);
      const n = count(READ, body);
      if (n) offenders.push([p, n, "has onInput but render() still reads input"]);
    }
  });
}
offenders.sort((a, b) => b[1] - a[1]);  // stable: ties keep walk order
for (const [p, n, why] of offenders)
  console.log(String(n).padStart(3) + "  " + p.padEnd(70) + " " + why);
console.log(offenders.length + " offender(s)");
process.exit(offenders.length ? 1 : 0);
EOF
