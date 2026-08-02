#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
COMMUNITY_DIR="$ARTIFACT_DIR/community-tools"
DOWNLOAD_DIR="$COMMUNITY_DIR/downloads"
EXTRACT_DIR="$COMMUNITY_DIR/extracted"
KINDLE_ROOT="$COMMUNITY_DIR/kindle-root"
MANIFEST="$COMMUNITY_DIR/community-tools-manifest.txt"

PEKI_ZIP="$DOWNLOAD_DIR/PEKI.zip"
MRPI_TAR="$DOWNLOAD_DIR/kual-mrinstaller-khf.tar.xz"
KTERM_ZIP="$DOWNLOAD_DIR/kterm-kindle-2.6-armhf.zip"
USBNET_BIN="$DOWNLOAD_DIR/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin"

PEKI_URL="https://github.com/KindleTweaks/PEKI/releases/download/v1.0/PEKI.zip"
MRPI_URL="https://fw.notmarek.com/khf/kual-mrinstaller-khf.tar.xz"
MRPI_FALLBACK_URL="https://web.archive.org/web/20250728004201/https://fw.notmarek.com/khf/kual-mrinstaller-khf.tar.xz"
KTERM_URL="https://github.com/bfabiszewski/kterm/releases/download/v2.6/kterm-kindle-2.6-armhf.zip"
USBNET_URL="https://github.com/notmarek/kindle-usbnetlite/releases/download/1.0.M/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin"

mkdir -p "$DOWNLOAD_DIR" "$EXTRACT_DIR/peki" "$EXTRACT_DIR/mrpi" "$EXTRACT_DIR/kterm"
mkdir -p "$KINDLE_ROOT/documents" "$KINDLE_ROOT/extensions" "$KINDLE_ROOT/mrpackages"

download() {
  url="$1"
  dst="$2"
  curl -fL "$url" -o "$dst"
}

download_with_fallback() {
  url="$1"
  fallback_url="$2"
  dst="$3"
  if ! curl -fL "$url" -o "$dst"; then
    echo "Primary download failed, trying fallback: $fallback_url"
    curl -fL "$fallback_url" -o "$dst"
  fi
}

copy_dir() {
  src="$1"
  dst="$2"
  mkdir -p "$dst"
  if command -v ditto >/dev/null 2>&1; then
    ditto "$src" "$dst"
  else
    cp -R "$src/." "$dst/"
  fi
}

download "$PEKI_URL" "$PEKI_ZIP"
download_with_fallback "$MRPI_URL" "$MRPI_FALLBACK_URL" "$MRPI_TAR"
download "$KTERM_URL" "$KTERM_ZIP"
download "$USBNET_URL" "$USBNET_BIN"

actual_peki_sha="$(shasum -a 256 "$PEKI_ZIP" | awk '{print $1}')"
expected_peki_sha="f653045909ed230496c3d8176c9901d3a6a1f693c52b488569be6a60e0852499"
if [ "$actual_peki_sha" != "$expected_peki_sha" ]; then
  echo "PEKI checksum mismatch: $actual_peki_sha"
  exit 1
fi

unzip -oq "$PEKI_ZIP" -d "$EXTRACT_DIR/peki"
tar -xJf "$MRPI_TAR" -C "$EXTRACT_DIR/mrpi"
unzip -oq "$KTERM_ZIP" -d "$EXTRACT_DIR/kterm"

cp "$EXTRACT_DIR/peki/KUAL.jar" "$KINDLE_ROOT/documents/KUAL.jar"
cp "$EXTRACT_DIR/peki/KUAL.sh" "$KINDLE_ROOT/documents/KUAL.sh"
copy_dir "$EXTRACT_DIR/mrpi/extensions" "$KINDLE_ROOT/extensions"
copy_dir "$EXTRACT_DIR/mrpi/mrpackages" "$KINDLE_ROOT/mrpackages"
copy_dir "$EXTRACT_DIR/kterm/kterm" "$KINDLE_ROOT/extensions/kterm"
cp "$USBNET_BIN" "$KINDLE_ROOT/mrpackages/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin"

{
  echo "Kindle community helper staging"
  echo
  echo "Generated: $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo "Target: PW5 / 11th gen+ / firmware 5.19.2 hard-float helpers"
  echo
  echo "Sources:"
  echo "- PEKI: $PEKI_URL"
  echo "- MRPI KHF: $MRPI_URL"
  echo "- MRPI fallback: $MRPI_FALLBACK_URL"
  echo "- KTerm armhf: $KTERM_URL"
  echo "- USBNetLite 11th gen plus: $USBNET_URL"
  echo
  echo "Checksums:"
  shasum -a 256 "$PEKI_ZIP" "$MRPI_TAR" "$KTERM_ZIP" "$USBNET_BIN"
  echo
  echo "Kindle root staging tree:"
  (
    cd "$KINDLE_ROOT"
    find . -maxdepth 3 -print | sed 's#^\.$#/#' | sed 's#^\./#/#' | sort
  )
} > "$MANIFEST"

"$ROOT/tools/kindle/build-berrry-kindle-helper.sh" >/dev/null

echo "Prepared community helper files under $KINDLE_ROOT"
echo "Manifest: $MANIFEST"
echo "Open $ARTIFACT_DIR/BerrryKindleHelper.app to copy them to a mounted Kindle."
