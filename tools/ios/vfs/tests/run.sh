#!/bin/sh
# Host tests for the iOS virtual path layer (tools/ios/vfs): the mapping core,
# then the libc shim doing real file calls through virtual paths.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="${TMPDIR:-/tmp}/berrry-vfs-test"
cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -g \
  "$here/vfs_test.c" "$here/../berrry_vfs.c" -o "$out"
"$out"
# No ASan here: its interceptors would sit between the shim and libSystem.
cc -std=c11 -Wall -Wextra -Werror -fsanitize=undefined -g \
  "$here/libc_test.c" "$here/../berrry_vfs_libc.c" -o "$out-libc"
"$out-libc"
# The same calls through the prefixed stand-ins, as the app's Claude host uses
# them (berrry_vfs_redirect.h), with the core built on its own.
cc -std=c11 -Wall -Wextra -Werror -fsanitize=undefined -g -DBERRRY_VFS_PREFIX -DBERRRY_VFS_TEST_REDIRECT \
  "$here/libc_test.c" "$here/../berrry_vfs.c" "$here/../berrry_vfs_libc.c" -o "$out-prefixed"
"$out-prefixed"
