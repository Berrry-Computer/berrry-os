# Sourced (sh/bash) by scripts that talk to a specific test device:
#   . "$ROOT/tools/devices.sh"; berrry_load_devices "$ROOT"
# Exports MP01_SERIAL, A142_SERIAL, IPAD_UDID, APPLE_TEAM, ... from
# $ROOT/tools/devices.env (gitignored; template: tools/devices.env.example).
# A variable already set in the environment wins. The file is parsed as
# KEY=value lines, never executed. Missing file = nothing to load.
berrry_load_devices() {
  _bd_file="${1:-.}/tools/devices.env"
  [ -f "$_bd_file" ] || return 0
  while IFS= read -r _bd_line || [ -n "$_bd_line" ]; do
    case "$_bd_line" in ''|'#'*) continue ;; *=*) ;; *) continue ;; esac
    _bd_key="${_bd_line%%=*}"
    _bd_val="${_bd_line#*=}"
    case "$_bd_key" in ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac
    # Strip a trailing " # comment", surrounding blanks and one pair of quotes.
    _bd_val="${_bd_val%%[ 	]#*}"
    _bd_val="$(printf '%s' "$_bd_val" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    case "$_bd_val" in
      \"*\") _bd_val="${_bd_val#\"}"; _bd_val="${_bd_val%\"}" ;;
      \'*\') _bd_val="${_bd_val#\'}"; _bd_val="${_bd_val%\'}" ;;
    esac
    [ -n "$_bd_val" ] || continue
    eval "_bd_cur=\${$_bd_key-}"
    [ -n "$_bd_cur" ] && continue
    export "$_bd_key=$_bd_val"
  done < "$_bd_file"
  unset _bd_file _bd_line _bd_key _bd_val _bd_cur
}

# berrry_adb_serial [NAME] — print the adb serial to talk to, or explain on
# stderr and return 1. NAME (mp01, a142, ...) is looked up as <NAME>_SERIAL
# (MP01_SERIAL) in the environment, then tools/devices.env. Without NAME:
# $ANDROID_SERIAL, else the only attached device; with two or more and none
# chosen it lists them (named from devices.env) instead of adb's error.
# Call from the repo root, or set BERRRY_ROOT.
berrry_adb_serial() {
  _bs_root="${BERRRY_ROOT:-.}"
  berrry_load_devices "$_bs_root"
  if [ -n "${1:-}" ]; then
    _bs_var="$(printf '%s' "$1" | tr 'a-z-' 'A-Z_')_SERIAL"
    case "$_bs_var" in [A-Z]*) ;; *) echo "DEV=$1: not a device name" >&2; return 1 ;; esac
    case "$_bs_var" in *[!A-Z0-9_]*) echo "DEV=$1: not a device name" >&2; return 1 ;; esac
    eval "_bs_s=\${$_bs_var-}"
    if [ -z "$_bs_s" ]; then
      echo "DEV=$1: no $_bs_var in the environment or $_bs_root/tools/devices.env (template: tools/devices.env.example)" >&2
      return 1
    fi
    printf '%s\n' "$_bs_s"; return 0
  fi
  if [ -n "${ANDROID_SERIAL:-}" ]; then printf '%s\n' "$ANDROID_SERIAL"; return 0; fi
  _bs_list="$(adb devices 2>/dev/null | awk 'NR>1 && $2=="device" {print $1}')"
  _bs_n="$(printf '%s' "$_bs_list" | grep -c .)"
  if [ "$_bs_n" = 1 ]; then printf '%s\n' "$_bs_list"; return 0; fi
  if [ "$_bs_n" = 0 ]; then echo "no adb device attached (adb devices lists none ready)" >&2; return 1; fi
  echo "$_bs_n adb devices attached; pick one: DEV=<name> (make), --dev <name> (vibe-data) or ANDROID_SERIAL:" >&2
  for _bs_s in $_bs_list; do
    _bs_name="$(env | awk -F= -v s="$_bs_s" '$1 ~ /_SERIAL$/ && $1 != "ANDROID_SERIAL" && $2 == s {sub(/_SERIAL$/, "", $1); print tolower($1); exit}')"
    echo "  $_bs_s${_bs_name:+  (DEV=$_bs_name)}" >&2
  done
  return 1
}
