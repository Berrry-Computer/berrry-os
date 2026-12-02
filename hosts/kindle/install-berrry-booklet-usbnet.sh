#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
CONNECT_TIMEOUT="${KINDLE_USBNET_CONNECT_TIMEOUT:-5}"
APP_ID="com.berrry.os.booklet"
JAR_PATH="/mnt/us/extensions/berrry-os/bin/BerrryBooklet.jar"
TARGET="${1:-home}"

RUN_AFTER_INSTALL=1
if [ "$TARGET" = "--install-only" ]; then
  RUN_AFTER_INSTALL=0
  TARGET="home"
fi

case "$TARGET" in
  home|notes|clock-app|stopwatch|files|terminal|codex|claude|fx|clock|date)
    ;;
  *)
    echo "Usage: $0 [--install-only|home|notes|clock-app|stopwatch|files|terminal|codex|claude|fx|clock|date]" >&2
    exit 2
    ;;
esac

"$ROOT/hosts/kindle/install-berrry-os-usbnet.sh" --install-only

"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST" \
  sh -s -- "$APP_ID" "$JAR_PATH" <<'REMOTE'
set -eu

APP_ID="$1"
JAR_PATH="$2"
DB="/var/local/appreg.db"

if [ ! -s "$JAR_PATH" ]; then
  echo "missing booklet jar: $JAR_PATH" >&2
  exit 1
fi

sqlite3 "$DB" <<SQL
INSERT OR IGNORE INTO handlerIds VALUES('$APP_ID');
DELETE FROM properties WHERE handlerId = '$APP_ID';
INSERT INTO properties VALUES('$APP_ID','lipcId','$APP_ID');
INSERT INTO properties VALUES('$APP_ID','jar','$JAR_PATH');
INSERT INTO properties VALUES('$APP_ID','maxUnloadTime','45');
INSERT INTO properties VALUES('$APP_ID','maxGoTime','60');
INSERT INTO properties VALUES('$APP_ID','maxPauseTime','60');
INSERT INTO properties VALUES('$APP_ID','default-chrome-style','NH');
INSERT INTO properties VALUES('$APP_ID','unloadPolicy','unloadOnPause');
INSERT INTO properties VALUES('$APP_ID','extend-start','Y');
INSERT INTO properties VALUES('$APP_ID','searchbar-mode','transient');
INSERT INTO properties VALUES('$APP_ID','supportedOrientation','U');
SQL

sync
echo "registered $APP_ID -> $JAR_PATH"
REMOTE

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST" \
  "lipc-set-prop com.lab126.appmgrd stop 'app://$APP_ID' >/dev/null 2>&1 || true; sleep 2"

if [ "$RUN_AFTER_INSTALL" -eq 0 ]; then
  exit 0
fi

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST" \
  "mkdir -p /mnt/us/extensions/berrry-os/state && printf '%s\n' '$TARGET' > /mnt/us/extensions/berrry-os/state/booklet-target.txt && lipc-set-prop com.lab126.appmgrd start 'app://$APP_ID?target=$TARGET'"
