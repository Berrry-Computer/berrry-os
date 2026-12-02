#!/bin/sh
# Zig ranlib wrapper for Rust/cc-rs cross builds.

set -eu

exec zig ranlib "$@"
