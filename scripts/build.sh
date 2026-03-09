#!/bin/bash
set -e
cd "$(dirname "$0")/.."
make ndk && make apk
