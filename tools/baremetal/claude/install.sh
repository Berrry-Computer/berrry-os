#!/bin/sh
# Put Claude Code on the bare-metal image's data partition (FAT32 partition 2
# of build/baremetal/disk.img), where the kernel's `claude` command loads it:
#   ::/claude/host/**     the JS runtime (stage-host.sh: js/ shims, bun/,
#                         vendor/, qjs/ prelude, just-bash/ when built)
#   ::/claude/host/just-bash/jb.cjs.qbc  just-bash precompiled (claude-qjs
#                         --compile-module; the host checks it matches jb.cjs)
#   ::/claude/cli.qbc     Claude Code's bundle as QuickJS bytecode
#                         (claude-qjs --compile; not redistributable, never
#                         committed, never in the boot image)
#
#   tools/baremetal/claude/install.sh --qbc CLI.qbc | --host-only [--no-just-bash]
#       [--mock URL | --fake-key] [--autorun 'claude ...'] [--clean-test]
#       [--entropy-seed] [--arch x86|x86_64|aarch64]
#
# --arch: which image (build/baremetal/, build/baremetal-x86_64/ or
#   build/baremetal-aarch64-virt/disk.img; the aarch64 one is a virtio-blk
#   disk with the same data partition).
#
# --host-only: replace ::/claude/host (the JS layer, bin/ commands) and keep
#   the installed ::/claude/cli.qbc.
# --mock URL: test setup only. Writes ::/data/claude.env with
#   ANTHROPIC_BASE_URL=URL and the fake key sk-ant-bench-not-a-real-key,
#   COM1 mirroring and timing reports, plus a seeded
#   ::/data/claude-home/.claude.json (onboarding done, the home dir trusted,
#   the fake key approved). Never real credentials.
# --fake-key: the same, against the real api.anthropic.com (HTTPS): the
#   expected answer is a 401 invalid x-api-key.
# --autorun LINE: the terminal runs LINE when it opens (::/data/claude.autorun).
# --entropy-seed: write 32 bytes of this host's /dev/urandom to
#   ::/data/entropy.seed. The kernel credits it at boot and replaces it
#   (hosts/baremetal/src/entropy.zig). Needed under DOSBox-X, whose
#   cycle-derived TSC gives the boot jitter estimate ~11 of the 128 bits
#   that crypto.randomUUID and TLS wait for. Rerun it for each copy of an
#   image that will boot separately (run-dosbox.sh boots a fresh copy).
# --clean-test: remove claude.env, claude.autorun and the seeded home, so the
#   next launch is a first run (theme picker, /login).
#
# Run mk-image.sh first (it keeps the data partition across rebuilds).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)"
OUT="$ROOT/build/baremetal"
QBC=""
HOST_ONLY=0
JB=1
MOCK=""
AUTORUN=""
CLEAN=0
SEED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --qbc) QBC="$2"; shift ;;
    --no-just-bash) JB=0 ;;
    --host-only) HOST_ONLY=1 ;;
    --mock) MOCK="$2"; shift ;;
    --fake-key) MOCK=api ;;
    --autorun) AUTORUN="$2"; shift ;;
    --clean-test) CLEAN=1 ;;
    --entropy-seed) SEED=1 ;;
    --arch) case "$2" in x86) ;; x86_64) OUT="$ROOT/build/baremetal-x86_64" ;; aarch64) OUT="$ROOT/build/baremetal-aarch64-virt" ;; *) echo "--arch: x86, x86_64 or aarch64" >&2; exit 2 ;; esac; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
IMG="$OUT/disk.img"
[ -f "$IMG" ] || { echo "no $IMG: run tools/baremetal/mk-image.sh first" >&2; exit 1; }
export MTOOLS_SKIP_CHECK=1
D="$IMG@@$((131072 * 512))"
mdir -i "$D" ::/ >/dev/null || { echo "data partition not FAT32" >&2; exit 1; }

if [ -n "$QBC" ] || [ "$HOST_ONLY" = 1 ]; then
  [ -z "$QBC" ] || [ -f "$QBC" ] || { echo "no $QBC" >&2; exit 1; }
  HOST="$(sh "$ROOT/tools/baremetal/claude/stage-host.sh" "$OUT/claude-host")"
  [ "$JB" = 1 ] || rm -rf "$HOST/just-bash"
  # just-bash as bytecode (jb.cjs.qbc, next to jb.cjs): the host's compile()
  # takes it instead of parsing 6.7 MB of JS, which froze the kernel for
  # 17 s (guest) when Claude Code first spawned a shell after its TUI came up.
  if [ -f "$HOST/just-bash/jb.cjs" ]; then
    QJS_BIN="$ROOT/build/claude-qjs/claude-qjs"
    [ -x "$QJS_BIN" ] || sh "$ROOT/tools/baremetal/claude/build-mac.sh" >/dev/null
    "$QJS_BIN" --compile-module "$HOST/just-bash/jb.cjs" /claude/host/just-bash/jb.cjs \
      "$HOST/just-bash/jb.cjs.qbc" --strip 1
  fi
  if [ -n "$QBC" ]; then
    mdeltree -i "$D" ::/claude >/dev/null 2>&1 || true
    mmd -i "$D" ::/claude
  else
    mdeltree -i "$D" ::/claude/host >/dev/null 2>&1 || true
    mmd -i "$D" ::/claude >/dev/null 2>&1 || true
  fi
  mcopy -i "$D" -s "$HOST" ::/claude/host
  if [ -n "$QBC" ]; then mcopy -i "$D" "$QBC" ::/claude/cli.qbc; fi
  echo "installed: host $(du -sh "$HOST" | cut -f1)${QBC:+, cli.qbc $(du -h "$QBC" | cut -f1)}"
fi

if [ "$CLEAN" = 1 ]; then
  mdel -i "$D" ::/data/claude.env ::/data/claude.autorun >/dev/null 2>&1 || true
  mdeltree -i "$D" ::/data/claude-home >/dev/null 2>&1 || true
  echo "test setup removed"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
if [ -n "$MOCK" ]; then
  BASE=""
  [ "$MOCK" = api ] || BASE="ANTHROPIC_BASE_URL=$MOCK"
  cat > "$TMP/claude.env" <<EOF
$BASE
ANTHROPIC_API_KEY=sk-ant-bench-not-a-real-key
BM_CLAUDE_SERIAL=1
BM_CLAUDE_TIMING=1
EOF
  printf '%s' '{"hasCompletedOnboarding": true, "theme": "dark", "numStartups": 5, "projects": {"/vibe/data/claude-home": {"hasTrustDialogAccepted": true, "hasCompletedProjectOnboarding": true}}, "customApiKeyResponses": {"approved": ["bench-not-a-real-key"], "rejected": []}}' > "$TMP/.claude.json"
  mcopy -i "$D" -o "$TMP/claude.env" ::/data/claude.env
  mmd -i "$D" ::/data/claude-home >/dev/null 2>&1 || true
  mcopy -i "$D" -o "$TMP/.claude.json" ::/data/claude-home/.claude.json
  echo "test setup: mock $MOCK, fake key"
fi
if [ "$SEED" = 1 ]; then
  head -c 32 /dev/urandom > "$TMP/entropy.seed"
  mcopy -i "$D" -o "$TMP/entropy.seed" ::/data/entropy.seed
  echo "entropy seed: 32 bytes"
fi
if [ -n "$AUTORUN" ]; then
  printf '%s\n' "$AUTORUN" > "$TMP/claude.autorun"
  mcopy -i "$D" -o "$TMP/claude.autorun" ::/data/claude.autorun
  echo "autorun: $AUTORUN"
fi
mdir -i "$D" -/ ::/claude 2>/dev/null | tail -3 || true
