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
