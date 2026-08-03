#!/usr/bin/env bash
# Zig cc wrapper for Rust/cc-rs ARMv7 musl hard-float cross builds.

set -euo pipefail

args=()
saw_target=0
pending_target_value=0

translate_target() {
  case "$1" in
    armv7-unknown-linux-musleabihf|armv7-unknown-linux-musleabi)
      printf '%s\n' arm-linux-musleabihf
      ;;
    armv7-unknown-linux-gnueabihf|armv7-unknown-linux-gnueabi)
      printf '%s\n' arm-linux-gnueabihf
      ;;
    *)
      printf '%s\n' "$1"
      ;;
  esac
}

for arg in "$@"; do
  if [ "$pending_target_value" -eq 1 ]; then
    args+=("$(translate_target "$arg")")
    pending_target_value=0
    continue
  fi

  case "$arg" in
    */lib/rustlib/*/lib/self-contained/crt*.o|*/lib/rustlib/*/lib/self-contained/Scrt1.o|*/lib/rustlib/*/lib/self-contained/rcrt1.o)
      ;;
    --target=armv7-unknown-linux-musleabihf|--target=armv7-unknown-linux-musleabi)
      args+=(--target=arm-linux-musleabihf)
      saw_target=1
      ;;
    --target=armv7-unknown-linux-gnueabihf|--target=armv7-unknown-linux-gnueabi)
      args+=(--target=arm-linux-gnueabihf)
      saw_target=1
      ;;
    -target)
      args+=("$arg")
      saw_target=1
      pending_target_value=1
      ;;
    *)
      args+=("$arg")
      ;;
  esac
done

if [ "$saw_target" -eq 0 ]; then
  args=(--target=arm-linux-musleabihf "${args[@]}")
fi

exec zig cc "${args[@]}"
