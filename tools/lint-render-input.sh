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

python3 - $dirs <<'EOF'
import os, re, sys
# A drawButton return value is a render-time env.input.hit read in disguise.
READ = re.compile(r"env\.input\.(hit|key|text|swipe|drag|touch)\b|handleBack\(env\)|(?:if\s*\(|=|&&|\|\||!)\s*drawButton\(")
ON_INPUT = re.compile(r"\bonInput\s*[:(]|\bonInput\s*=")
STRING = re.compile(r"\"(?:[^\"\\\n]|\\.)*\"|'(?:[^'\\\n]|\\.)*'")
RENDER = re.compile(r"\n([ \t]*)render\s*(?::\s*function)?\s*\(\s*ctx")
offenders = []
for top in sys.argv[1:]:
    for dp, _, fs in os.walk(top):
        for f in fs:
            if not f.endswith(".js") or f == "icon.js":
                continue
            p = os.path.join(dp, f)
            s = open(p, encoding="utf-8", errors="replace").read()
            # Drop string literals (a dev tool printing "env.input.text" is not
            # a read) and lines carrying an explicit allow marker.
            s = STRING.sub('""', s)
            s = "\n".join(l for l in s.split("\n") if "lint-render-input: allow" not in l)
            if not READ.search(s):
                continue
            if not ON_INPUT.search(s):
                n = len(READ.findall(s))
                offenders.append((p, n, "no onInput; render-time input"))
                continue
            m = RENDER.search(s)
            if not m:
                continue
            indent = m.group(1)
            body = s[m.end():]
            # render() ends at the next method at the same indent
            end = re.search(r"\n" + re.escape(indent) + r"(?:[A-Za-z_$][\w$]*\s*(?::\s*function)?\s*\(|\})", body)
            body = body[:end.start()] if end else body
            n = len(READ.findall(body))
            if n:
                offenders.append((p, n, "has onInput but render() still reads input"))
offenders.sort(key=lambda t: -t[1])
for p, n, why in offenders:
    print("%3d  %-70s %s" % (n, p, why))
print("%d offender(s)" % len(offenders))
sys.exit(1 if offenders else 0)
EOF
