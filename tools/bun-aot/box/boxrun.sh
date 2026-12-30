#!/bin/bash
set -euo pipefail
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
. "$here/env.sh"
. "$here/boat.sh"
id=${1:?usage: boxrun.sh BOX_ID CMD [ARGS...]}
shift
if [ "$#" -eq 0 ]; then
    echo 'usage: boxrun.sh BOX_ID CMD [ARGS...]' >&2
    exit 2
fi
box_id "$id"
box_connect "$id"

# rsync parses its own SSH argument string. Escape paths with its single-quote syntax.
transport=ssh
for arg in "${BOX_SSH[@]:1}"; do
    transport+=" '${arg//\'/\'\'}'"
done
rsync_src=(rsync -ac --delete --exclude=.DS_Store -e "$transport")
"${rsync_src[@]}" "$AOT_W/" "${BOX_REMOTE}:aot/repo/tools/bun-aot/"
changed=$("${rsync_src[@]}" -i "$AOT_ROOT/engine/claude_host/" "${BOX_REMOTE}:aot/repo/engine/claude_host/")

status=0
if [ -n "$changed" ]; then
    # Use the matching build script from this worktree when the host changes.
    rsync -ac -e "$transport" "$AOT_ROOT/tools/baremetal/claude/build-linux.sh" \
        "${BOX_REMOTE}:aot/repo/tools/baremetal/claude/"
    "${BOX_SSH[@]}" "$BOX_SSH_REMOTE" 'cd ~/aot/repo && sh tools/baremetal/claude/build-linux.sh' || status=$?
fi
if [ "$status" = 0 ]; then
    remote_command=(env)
    for name in RAISE_RTLIB RAISE_MAX_PASSES BUDGET TMO AOT_KG_MAX AOT_PROGRAM AOT_PROCFS; do
        if [[ ${!name+x} ]]; then
            remote_command+=("$name=${!name}")
        fi
    done
    printf -v command ' %q' "${remote_command[@]}" "$@"
    "${BOX_SSH[@]}" "$BOX_SSH_REMOTE" \
        "cd ~/aot/repo && sh tools/bun-aot/box/env.sh$command" || status=$?
fi

umask 077
dest=$AOT_PRIVATE/fan/$id
mkdir -p "$dest"
pull_status=0
rsync -az --partial -e "$transport" "${BOX_REMOTE}:aot/out/" "$dest/" || pull_status=$?
if [ "$status" != 0 ]; then
    exit "$status"
fi
exit "$pull_status"
