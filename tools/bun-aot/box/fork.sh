#!/bin/bash
set -euo pipefail
. "$(dirname -- "$0")/boat.sh"
name=${1:?usage: fork.sh NAME}
case "$name" in
    *[!A-Za-z0-9_-]*) echo "Invalid box name: $name" >&2; exit 2 ;;
    bun-aot-*) ;;
    *) name=bun-aot-$name ;;
esac

body=$(node -p 'JSON.stringify({name: process.argv[1], from: "bun-aot-base", ttlSeconds: 14400, noEnv: true})' "$name")
reply=$(box_api "$BOAT_API/sandboxes" -H "Idempotency-Key: $(uuidgen)" \
    -H 'Content-Type: application/json' --data "$body")
id=$(node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).sandbox.id' <<< "$reply")
box_id "$id"
echo "Waiting for SSH on $id" >&2
key_added=0
for (( attempt = 0; attempt < 90; attempt++ )); do
    if box_connect "$id" 2>/dev/null; then
        if [ "$key_added" = 0 ] && box_install_key "$id" 2>/dev/null; then
            key_added=1
        fi
        if [ "$key_added" = 1 ] && "${BOX_SSH[@]}" "$BOX_SSH_REMOTE" true </dev/null 2>/dev/null; then
            echo "$id"
            exit 0
        fi
    fi
    sleep 2
done
echo "SSH did not become ready on $id. Use delete.sh $id to remove it." >&2
exit 1
