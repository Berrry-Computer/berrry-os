#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"

SSID="${KINDLE_WIFI_SSID:-}"
PSK="${KINDLE_WIFI_PSK:-}"
PSK_FILE=""
OPEN=0
HIDDEN=0
TIMEOUT=45

usage() {
  cat >&2 <<EOF
Usage: $0 --ssid NAME [--psk-file FILE|--open] [--hidden] [--timeout SECONDS]

The password never goes on a command line (here or over SSH): it is asked for
at the prompt, or read from --psk-file FILE (first line; '-' = stdin) or
KINDLE_WIFI_PSK, and reaches the Kindle inside the script sent over SSH stdin.

Env:
  KINDLE_WIFI_SSID=NAME
  KINDLE_WIFI_PSK=PASSWORD
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ssid)
      [ "$#" -ge 2 ] || { usage; exit 2; }
      SSID="$2"
      shift 2
      ;;
    --psk)
      echo "--psk PASSWORD put the password in the process list; use the prompt," >&2
      echo "--psk-file FILE (or -, stdin), or KINDLE_WIFI_PSK instead" >&2
      exit 2
      ;;
    --psk-file)
      [ "$#" -ge 2 ] || { usage; exit 2; }
      PSK_FILE="$2"
      shift 2
      ;;
    --open)
      OPEN=1
      shift
      ;;
    --hidden)
      HIDDEN=1
      shift
      ;;
    --timeout)
      [ "$#" -ge 2 ] || { usage; exit 2; }
      TIMEOUT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

case "$TIMEOUT" in
  ""|*[!0123456789]*)
    echo "invalid timeout: $TIMEOUT" >&2
    exit 2
    ;;
esac

if [ -z "$SSID" ]; then
  usage
  exit 2
fi

if [ -n "$PSK_FILE" ]; then
  if [ "$PSK_FILE" = "-" ]; then
    IFS= read -r PSK || [ -n "$PSK" ]
  else
    [ -r "$PSK_FILE" ] || { echo "cannot read $PSK_FILE" >&2; exit 2; }
    IFS= read -r PSK < "$PSK_FILE" || [ -n "$PSK" ]
  fi
fi

if [ "$OPEN" -eq 0 ] && [ -z "$PSK" ]; then
  if [ -t 0 ]; then
    printf 'Wi-Fi password for %s: ' "$SSID" >&2
    old_stty="$(stty -g)"
    stty -echo
    IFS= read -r PSK
    stty "$old_stty"
    printf '\n' >&2
  else
    echo "missing --psk-file FILE or --open" >&2
    exit 2
  fi
fi

mkdir -p "$ARTIFACT_DIR"
"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Only non-secret values go in the remote command line. The PSK is the first
# line of the script piped to `sh -s`, so it is never in either side's argv.
REMOTE_CMD="sh -s -- $(shell_quote "$SSID") $OPEN $HIDDEN $TIMEOUT"

{
  printf 'PSK=%s\n' "$(shell_quote "$PSK")"
  cat <<'REMOTE'
set -eu

SSID="$1"
OPEN="$2"
HIDDEN="$3"
TIMEOUT="$4"
WPA="wpa_cli -i wlan0"

wpa_quote() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/"/; s/$/"/'
}

is_hex64() {
  val="$1"
  [ "$(printf '%s' "$val" | wc -c | tr -d ' ')" = "64" ] || return 1
  case "$val" in
    *[!0123456789abcdefABCDEF]*) return 1 ;;
    *) return 0 ;;
  esac
}

echo "[kindle-wifi] enabling Wi-Fi"
lipc-set-prop com.lab126.wifid enable 1 >/dev/null 2>&1 || true
ifconfig wlan0 up >/dev/null 2>&1 || true

status_before="$($WPA status 2>/dev/null || true)"
state_before="$(printf '%s\n' "$status_before" | sed -n 's/^wpa_state=//p')"
ssid_before="$(printf '%s\n' "$status_before" | sed -n 's/^ssid=//p')"

if [ "$state_before" = "COMPLETED" ] && [ "$ssid_before" = "$SSID" ]; then
  echo "[kindle-wifi] already associated to SSID: $SSID"
else
  echo "[kindle-wifi] preparing supplicant network for SSID: $SSID"
  $WPA disconnect >/dev/null 2>&1 || true
  NETID="$($WPA list_networks 2>/dev/null | awk -F '	' -v want="[$SSID]" 'NR > 1 && $2 == want { print $1; exit }')"
  if [ -z "$NETID" ]; then
    NETID="$($WPA add_network 2>/dev/null | tail -n 1)"
    case "$NETID" in
      ""|*[!0123456789]*)
        echo "[kindle-wifi] add_network failed: $NETID" >&2
        exit 1
        ;;
    esac
  fi

  $WPA set_network "$NETID" ssid "$(wpa_quote "$SSID")" >/dev/null
  if [ "$HIDDEN" -eq 1 ]; then
    $WPA set_network "$NETID" scan_ssid 1 >/dev/null
  fi

  if [ "$OPEN" -eq 1 ]; then
    $WPA set_network "$NETID" key_mgmt NONE >/dev/null
  else
    if is_hex64 "$PSK"; then
      psk_value="$PSK"
    else
      psk_value="$(wpa_quote "$PSK")"
    fi
    $WPA set_network "$NETID" psk "$psk_value" >/dev/null
  fi

  $WPA set_network "$NETID" priority 99 >/dev/null 2>&1 || true
  $WPA enable_network "$NETID" >/dev/null
  $WPA select_network "$NETID" >/dev/null
  $WPA reconnect >/dev/null 2>&1 || true

  echo "[kindle-wifi] waiting for association"
  i=0
  while [ "$i" -lt "$TIMEOUT" ]; do
    state="$($WPA status 2>/dev/null | sed -n 's/^wpa_state=//p')"
    if [ "$state" = "COMPLETED" ]; then
      break
    fi
    i=$((i + 1))
    sleep 1
  done
fi

$WPA status 2>&1 || true

state="$($WPA status 2>/dev/null | sed -n 's/^wpa_state=//p')"
if [ "$state" != "COMPLETED" ]; then
  echo "[kindle-wifi] association failed or timed out" >&2
  exit 1
fi

need_dhcp=0
if ! ifconfig wlan0 2>/dev/null | awk '/inet addr:/ { found = 1 } END { exit found ? 0 : 1 }'; then
  need_dhcp=1
fi
if ! route -n 2>/dev/null | awk '$1 == "0.0.0.0" && $8 == "wlan0" { found = 1 } END { exit found ? 0 : 1 }'; then
  need_dhcp=1
fi
if [ "$need_dhcp" -eq 1 ]; then
  echo "[kindle-wifi] running DHCP"
  udhcpc -i wlan0 -n -q -t 5 -T 3 >/tmp/berrry-wifi-udhcpc.log 2>&1 || {
    cat /tmp/berrry-wifi-udhcpc.log >&2 || true
    exit 1
  }
else
  echo "[kindle-wifi] IP/default route already present"
fi

j=0
while [ "$j" -lt 5 ]; do
  if route -n 2>/dev/null | awk '$1 == "0.0.0.0" && $8 == "wlan0" { found = 1 } END { exit found ? 0 : 1 }'; then
    break
  fi
  j=$((j + 1))
  sleep 1
done

echo "[kindle-wifi] interface"
ifconfig wlan0 2>/dev/null || true
echo "[kindle-wifi] routes"
route -n 2>/dev/null || true
echo "[kindle-wifi] resolver"
cat /etc/resolv.conf 2>/dev/null || true
REMOTE
} | ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST" \
  "$REMOTE_CMD"
