#!/data/data/com.vibe.os/files/usr/bin/bash
# On-device Claude Code launch benchmark: node re-host vs native musl.
# Runs on the phone (Terminal, or `node scripts/vibe-data --dev mp01 run --timeout 600 -- bash tools/android/bench-claude.sh`).
#
#   bash tools/android/bench-claude.sh [RUNS] [KINDS]
#     RUNS  default 3;  KINDS default "version tui prompt"
#   VARIANTS="name=command;name=command" overrides the default set below.
#
# version  wall time of `<cmd> --version`
# tui      time until the first TUI frame shows TUI_MARK in a tmux pane (80x30)
# prompt   wall time of `<cmd> -p "$PROMPT"` (a real model turn: needs auth)
# Peak RSS: GNU time's %M (ru_maxrss) for version/prompt when the `time`
# package is installed, else the largest VmHWM seen polling /proc/<pid>/status
# every 20 ms; for tui always polling (the wrappers exec, so the pid is the
# claude/node process itself).
# Prints one line per run and a median line per variant+kind.
set -u
PREFIX=/data/data/com.vibe.os/files/usr
RUNS="${1:-3}"
KINDS="${2:-version tui prompt}"
PROMPT="${PROMPT:-Reply with exactly: hi}"
TUI_MARK="${TUI_MARK:-for shortcuts|Try \"|Welcome|trust this folder|Choose the text style}"
AGENTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../agents" && pwd)"
NODE_DIR="${CLAUDE_NODE_DIR:-$AGENTS/claude-node}"
OPT="$PREFIX/opt/claude-musl"
musl() { echo "env CLAUDE_MUSL_VERSION=$1 $PREFIX/bin/bash $AGENTS/claude-musl/claude"; }
DEFAULT="rehost=$PREFIX/bin/node -r $NODE_DIR/bun-shim.js $NODE_DIR/launch.cjs"
for v in $(ls "$OPT/versions" 2>/dev/null); do DEFAULT="$DEFAULT;musl-$v=$(musl "$v")"; done
VARIANTS="${VARIANTS:-$DEFAULT}"
cd "${BENCH_CWD:-$HOME}"

now() { echo "${EPOCHREALTIME/./}"; }   # microseconds
hwm() { awk '/^VmHWM/ {print $2}' "/proc/$1/status" 2>/dev/null; }

# watch PID: echo max VmHWM (kB) until the process is gone
watch_rss() {
  local pid=$1 max=0 v
  while [ -d "/proc/$pid" ]; do
    v=$(hwm "$pid"); [ -n "$v" ] && [ "$v" -gt "$max" ] && max=$v
    sleep 0.02
  done
  echo "$max"
}

GNU_TIME="$(command -v time 2>/dev/null || true)"   # the `time` package, not the bash keyword
[ -n "$GNU_TIME" ] && ! "$GNU_TIME" -f %M true >/dev/null 2>&1 && GNU_TIME=""
run_plain() {   # cmd... -> "wall_ms rss_kb rc"
  local t0 pid rss rc
  t0=$(now)
  if [ -n "$GNU_TIME" ]; then   # exact ru_maxrss of the child
    "$GNU_TIME" -f %M -o "$TMPDIR/bench-claude.rss" "$@" </dev/null >/dev/null 2>"$TMPDIR/bench-claude.err"; rc=$?
    rss=$(tail -1 "$TMPDIR/bench-claude.rss")
  else                          # polling misses short-lived peaks
    "$@" </dev/null >/dev/null 2>"$TMPDIR/bench-claude.err" & pid=$!
    rss=$(watch_rss "$pid"); wait "$pid"; rc=$?
  fi
  echo "$(( ($(now) - t0) / 1000 )) $rss $rc"
}

run_tui() {     # cmd... -> "ms_to_first_frame rss_kb 0"
  local s=bench$$ t0 pid hit=-1 rss=0 v
  tmux kill-session -t "$s" 2>/dev/null
  t0=$(now)
  tmux new-session -d -s "$s" -x 80 -y 30 "exec $*"
  pid=$(tmux display -p -t "$s" '#{pane_pid}')
  for _ in $(seq 1 3000); do
    v=$(hwm "$pid"); [ -n "$v" ] && [ "$v" -gt "$rss" ] && rss=$v
    if tmux capture-pane -p -t "$s" 2>/dev/null | grep -Eq "$TUI_MARK"; then hit=$(( ($(now) - t0) / 1000 )); break; fi
    sleep 0.02
  done
  sleep 1; v=$(hwm "$pid"); [ -n "$v" ] && [ "$v" -gt "$rss" ] && rss=$v
  tmux kill-session -t "$s" 2>/dev/null
  echo "$hit $rss 0"
}

median() { sort -n | awk '{a[NR]=$1} END {print (NR%2 ? a[(NR+1)/2] : (a[NR/2]+a[NR/2+1])/2)}'; }

IFS=';' read -ra VS <<<"$VARIANTS"
for kv in "${VS[@]}"; do
  name="${kv%%=*}"; cmd="${kv#*=}"
  read -ra C <<<"$cmd"
  "${C[@]}" --version >/dev/null 2>&1   # warm-up (page cache, bundle rooting)
  for kind in $KINDS; do
    walls=() rsss=() rcs=""
    for i in $(seq 1 "$RUNS"); do
      case $kind in
        version) r=$(run_plain "${C[@]}" --version) ;;
        prompt)  r=$(run_plain "${C[@]}" -p "$PROMPT") ;;
        tui)     r=$(run_tui "$cmd") ;;
      esac
      read -r w m rc <<<"$r"
      echo "run $name $kind #$i wall_ms=$w rss_kb=$m rc=$rc"
      walls+=("$w"); rsss+=("$m"); rcs="$rcs$rc "
    done
    echo "MEDIAN $name $kind wall_ms=$(printf '%s\n' "${walls[@]}" | median) rss_kb=$(printf '%s\n' "${rsss[@]}" | median) rcs=[$rcs]"
  done
done
echo "SIZE rehost bundle: $(du -sk "$NODE_DIR/bundle" 2>/dev/null | cut -f1) kB; node: $(du -skL "$PREFIX/bin/node" | cut -f1) kB"
for v in $(ls "$OPT/versions" 2>/dev/null); do echo "SIZE musl-$v: $(du -sk "$OPT/versions/$v" | cut -f1) kB + loader $(du -sk "$OPT/bin/claude" | cut -f1) kB"; done
