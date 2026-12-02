# pins.sh — sourced by the Kindle USBNet installers (POSIX sh). Needs $ROOT.
# Reads tools/kindle/pins.txt (NAME VERSION SHA256 URL).

PINS_FILE="$ROOT/tools/kindle/pins.txt"

# pin_field NAME N: field N (2 version, 3 sha256, 4 url) of NAME's line.
pin_field() {
  awk -v n="$1" -v f="$2" '$1 == n { print $f; exit }' "$PINS_FILE"
}

sha256_of_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# pin_verify LABEL FILE WANT: FILE's sha256 must equal WANT (64 hex chars).
# Fails closed: an empty or TODO hash is an error, not a skip.
pin_verify() {
  _label="$1"; _file="$2"; _want="$3"
  case "$_want" in
    [0-9a-f]*) [ "${#_want}" -eq 64 ] || _want="" ;;
    *) _want="" ;;
  esac
  if [ -z "$_want" ]; then
    echo "no pinned sha256 for $_label (see $PINS_FILE); refusing to use $_file" >&2
    return 1
  fi
  _got="$(sha256_of_file "$_file")"
  if [ "$_got" != "$_want" ]; then
    echo "sha256 mismatch for $_label: $_file" >&2
    echo "  expected $_want" >&2
    echo "  got      $_got" >&2
    return 1
  fi
}

# shq VALUE: VALUE single-quoted for a remote (ssh) shell command line.
shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
