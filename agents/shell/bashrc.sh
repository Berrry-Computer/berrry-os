# Berrry OS Terminal shell setup (Android), sourced from ~/.bashrc.
#
# Terminal (hosts/android/jni/pty_android.c) writes a ~/.bashrc of a few lines
# that sources this file, and appends one marked source line (`# berrry-rc`)
# to an older ~/.bashrc that does not have it yet. The shell policy lives here
# so a git pull updates it with no native build; anything above the source
# line in a user's ~/.bashrc runs first, and these definitions (claude() in
# particular) win over older copies of them.
#
# Lives next to the agent wrappers because native already resolves that
# directory (<home>/agents) and exports it as BERRRY_AGENTS; in Normal mode
# it is the app-private copy, so nothing here is read from /sdcard.

PREFIX=/data/data/com.vibe.os/files/usr
_berrry_agents="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)"

export PREFIX
export PATH=$PREFIX/bin:$PREFIX/sbin:/system/bin:$PATH
export TERM=xterm-256color
export LANG=en_US.UTF-8
export TMPDIR=$PREFIX/tmp
export CLAUDE_CODE_TMPDIR=$PREFIX/tmp
export LD_LIBRARY_PATH=$PREFIX/lib
export OPENSSL_CONF=$PREFIX/etc/tls/openssl.cnf

if [[ $- == *i* ]]; then
  [ -t 0 ] && stty sane echo 2>/dev/null
  _vibe_prompt() {
    local d="${PWD/#$HOME/~}"
    printf '\033[0;32m%s\033[0m \033[0;97m%s\033[0m ' "$d" "$"
  }
  PROMPT_COMMAND=_vibe_prompt
  PS1=
fi

alias ll='ls -la'
alias cls='clear'

if [ -f $PREFIX/home/.ssh/id_ed25519 ]; then
  export GIT_SSH_COMMAND="ssh -i $PREFIX/home/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=$PREFIX/home/.ssh/known_hosts"
fi

# $PREFIX/bin/claude runs agents/claude-node/claude (musl or node, messaging
# socket). The function only restores the tty a TUI may leave raw.
CLAUDE_NODE_DIR=$_berrry_agents/claude-node
claude() {
  $PREFIX/bin/claude "$@"
  local status=$?
  [ -t 0 ] && stty sane echo 2>/dev/null
  return "$status"
}

# agy keeps its update lock under $HOME/.gemini; flock is ENOSYS on /sdcard
# FUSE, so `agy update` there always says "update already in progress".
# Run update against the ext4 home (agy replaces $PREFIX/bin/agy itself, so
# this has to be a function, not a wrapper file). Other commands keep $HOME.
agy() {
  if [ "$1" = update ]; then
    HOME=/data/data/com.vibe.os/files/home command agy "$@"
  else
    command agy "$@"
  fi
}

# Warm the codex loopback CONNECT proxy (docs/codex-on-device.md). Probe in a
# subshell: an `exec 9<>/dev/tcp` in this interactive shell breaks readline.
CODEX_PROXY_PORT=${CODEX_PROXY_PORT:-8891}
if [ -f "$_berrry_agents/codex/codex-proxy.js" ] && \
   ! ( exec 3<>/dev/tcp/127.0.0.1/$CODEX_PROXY_PORT ) 2>/dev/null; then
  mkdir -p /data/data/com.vibe.os/files/home/.codex
  CODEX_PROXY_PORT=$CODEX_PROXY_PORT setsid "$PREFIX/bin/node" \
    "$_berrry_agents/codex/codex-proxy.js" \
    >/data/data/com.vibe.os/files/home/.codex/proxy.log 2>&1 </dev/null &
  disown 2>/dev/null || true
fi

# Browser openers ($BROWSER: Claude Code, codex, gh, git web--browse ...) go
# through agents/shell/open-url, which asks the terminal to offer the URL
# (Open / Dismiss banner) by writing to the tty, not to the stdout the opener
# captures. Without BROWSER Claude Code opens nothing on Android at all (no
# DISPLAY), and the native xdg-open of an older APK writes to stdout. The
# script is copied to $PREFIX/bin because /sdcard is mounted noexec.
# BERRRY_TTY: the pty, for an opener started detached (no /dev/tty); newer
# APKs set it natively.
if [ -t 0 ] && [ -z "$BERRRY_TTY" ]; then
  BERRRY_TTY=$(tty 2>/dev/null) && export BERRRY_TTY || unset BERRRY_TTY
fi
if [ -f "$_berrry_agents/shell/open-url" ]; then
  if [ "$(cat "$_berrry_agents/shell/open-url")" != "$(cat "$PREFIX/bin/berrry-open-url" 2>/dev/null)" ]; then
    cat "$_berrry_agents/shell/open-url" > "$PREFIX/bin/berrry-open-url" 2>/dev/null &&
      chmod 755 "$PREFIX/bin/berrry-open-url" 2>/dev/null
  fi
  [ -x "$PREFIX/bin/berrry-open-url" ] && export BROWSER="$PREFIX/bin/berrry-open-url"
fi

mkdir -p $PREFIX/tmp
unset _berrry_agents
