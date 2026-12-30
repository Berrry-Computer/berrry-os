#!/bin/sh
# Source from a script in this directory, or execute with CMD [ARGS...].
AOT_W=${AOT_W:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}
AOT_ROOT=$(CDPATH='' cd -- "$AOT_W/../.." && pwd)
if [ "$AOT_ROOT" = "$HOME/aot/repo" ]; then
    AOT_PRIVATE=${AOT_PRIVATE:-$HOME/aot/private}
    AOT_BIN=${AOT_BIN:-$AOT_PRIVATE/claude-linux-arm64}
    AOT_OUT=${AOT_OUT:-$HOME/aot/out}
    CLAUDE_QJS=${CLAUDE_QJS:-$AOT_ROOT/build/claude-qjs/claude-qjs}
else
    aot_common=$(git -C "$AOT_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || aot_common=
    aot_main=$AOT_ROOT
    if [ -n "$aot_common" ]; then
        aot_main=$(CDPATH='' cd -- "$aot_common/.." && pwd)
    fi
    AOT_PRIVATE=${AOT_PRIVATE:-$aot_main/build/claude-aot-private}
    AOT_BIN=${AOT_BIN:-$aot_main/build/claude-ios/2.1.339/claude-linux-arm64}
    AOT_OUT=${AOT_OUT:-$AOT_PRIVATE/fan/local}
    CLAUDE_QJS=${CLAUDE_QJS:-$aot_main/build/claude-qjs/claude-qjs}
fi
AOT_HOST=${AOT_HOST:-$AOT_PRIVATE/r28/host}
AOT_SUMM_CACHE=${AOT_SUMM_CACHE:-$AOT_PRIVATE/r26/summ.json}
AOT_TIMEOUT=${AOT_TIMEOUT:-timeout}
AOT_TIME_FLAG=-v
if [ "$(uname -s)" = Darwin ]; then
    AOT_TIME_FLAG=-p
fi
export AOT_ROOT AOT_PRIVATE AOT_BIN AOT_W AOT_OUT AOT_HOST AOT_SUMM_CACHE AOT_TIMEOUT AOT_TIME_FLAG CLAUDE_QJS

aot_name() {
    case "$1" in
        ''|.|..|*[!A-Za-z0-9_.-]*) echo "Invalid output name: $1" >&2; exit 2 ;;
    esac
}

if [ "${0##*/}" = env.sh ] && [ "$#" -gt 0 ]; then
    cd "$AOT_ROOT" || exit
    exec "$@"
fi
