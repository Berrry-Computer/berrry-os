#!/bin/bash
# The static pass of scripts/release-ios-testflight.sh, for any built .app
# (iOS or Mac): per Mach-O in the bundle, the undefined symbols App Review's
# scanner tends to flag (nm -u), then private-framework and absolute system
# paths named in the binaries (strings). docs/standalone-apps.md, "Store
# readiness".
#
#   tools/ios/static-scan.sh <App.app> [title]      report on stdout
set -euo pipefail
app="${1:?usage: $0 <App.app> [title]}"
app="${app%/}"
[[ -d $app ]] || { echo "static-scan: no $app" >&2; exit 2; }
echo "# ${2:-$(basename "$app")}: nm -u, symbols review may flag"
# exec/fork family and process control: not allowed for third-party apps;
# dlopen: fine for bundled code, flagged when it loads a non-bundled path;
# the rest are private or sandbox-escaping entry points.
pat='^_(fork|vfork|forkpty|execv|execve|execvp|execl|execle|execlp|posix_spawn|posix_spawnp|system|popen|ptrace|task_for_pid|dlopen|dlsym|syscall|csops|sandbox_init|sandbox_check|_NSGetExecutablePath)$'
machos() {
  find "$app" -type f \( -perm -u+x -o -name '*.dylib' \) | sort | while read -r f; do
    file "$f" | grep -q 'Mach-O' && echo "$f"
  done
}
machos | while read -r f; do
  hits=$(nm -u "$f" 2>/dev/null | sed 's/^ *//' | grep -E "$pat" | sort -u | tr '\n' ' ' || true)
  echo "${f#$app/}: ${hits:-none}"
done
echo
echo "# private frameworks / absolute system paths named in the binaries"
machos | while read -r f; do
  strings -a "$f" | grep -E '/System/Library/PrivateFrameworks/|^/usr/lib/[a-z]+\.dylib|/bin/sh$' | sort -u | sed "s|^|${f#$app/}: |" | head -20 || true
done
