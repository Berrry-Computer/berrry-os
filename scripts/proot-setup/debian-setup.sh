#!/bin/bash
# Run this INSIDE debian: bash /sdcard/berry-os/debian-setup.sh
set -e
export DEBIAN_FRONTEND=noninteractive
echo "=== apt update ==="
apt-get update
echo "=== install nodejs npm curl ==="
apt-get install -y nodejs npm curl ca-certificates
echo "=== node version ==="
node --version
npm --version
echo "=== install claude-code ==="
npm install -g @anthropic-ai/claude-code
echo "=== claude version ==="
claude --version || true
echo "DONE"
