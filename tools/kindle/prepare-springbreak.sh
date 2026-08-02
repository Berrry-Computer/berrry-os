#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
ZIP="$ARTIFACT_DIR/springbreak.zip"
RUNNER="$ARTIFACT_DIR/run-springbreak-macos.sh"

mkdir -p "$ARTIFACT_DIR"

curl -L \
  https://github.com/KindleModding/SpringBreak/releases/latest/download/springbreak.zip \
  -o "$ZIP"

unzip -o "$ZIP" -d "$ARTIFACT_DIR"
chmod +x "$ARTIFACT_DIR/springbreak/springbreak-darwin"
chmod +x "$ARTIFACT_DIR/springbreak/springbreak-linux"

cp "$ROOT/tools/kindle/berrry-hello.sh" "$ARTIFACT_DIR/berrry-hello.sh"
chmod +x "$ARTIFACT_DIR/berrry-hello.sh"

"$ROOT/tools/kindle/build-berrry-native-hello.sh"
"$ROOT/tools/kindle/build-berrry-fb-hello.sh"
"$ROOT/tools/kindle/build-berrry-input-hello.sh"
"$ROOT/tools/kindle/build-berrry-js-runner.sh"

printf '%s\n' \
  '#!/bin/sh' \
  'set -eu' \
  '' \
  'cd "$(dirname "$0")/springbreak"' \
  'exec ./springbreak-darwin' \
  > "$RUNNER"
chmod +x "$RUNNER"

"$ROOT/tools/kindle/build-springbreak-wrapper.sh"
"$ROOT/tools/kindle/build-berrry-kindle-helper.sh"

echo "Prepared SpringBreak artifacts under $ARTIFACT_DIR"
