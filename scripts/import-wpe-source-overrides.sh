#!/bin/sh
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OVERRIDE_ROOT="$ROOT_DIR/app/jni/wpe-source-overrides"
CHECKOUT_ROOT="$ROOT_DIR/app/jni/wpe-ref/wpe-source"
MANIFEST="$OVERRIDE_ROOT/MANIFEST.txt"

if [ ! -d "$CHECKOUT_ROOT" ]; then
    echo "missing checkout: $CHECKOUT_ROOT" >&2
    exit 1
fi

while IFS= read -r relative_path; do
    [ -n "$relative_path" ] || continue

    src="$CHECKOUT_ROOT/$relative_path"
    dest="$OVERRIDE_ROOT/$relative_path"
    dest_dir=$(dirname "$dest")

    if [ ! -f "$src" ]; then
        echo "missing checkout file: $src" >&2
        exit 1
    fi

    mkdir -p "$dest_dir"
    cp "$src" "$dest"
    echo "imported $relative_path"
done < "$MANIFEST"
