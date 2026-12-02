#!/bin/sh
# Zig ar wrapper for Rust/cc-rs cross builds.

set -eu

exec zig ar --format=gnu "$@"
