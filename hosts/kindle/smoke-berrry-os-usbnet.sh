#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
REPORT="$ARTIFACT_DIR/berrry-os-last.txt"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"

fail() {
  echo "[kindle-smoke] FAIL: $*" >&2
  [ -f "$REPORT" ] && tail -n 120 "$REPORT" >&2 || true
  exit 1
}

expect_report() {
  needle="$1"
  if ! grep -F "$needle" "$REPORT" >/dev/null 2>&1; then
    fail "missing '$needle' in $REPORT"
  fi
}

ssh_kindle() {
  ssh \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    "$USER@$HOST" \
    "$@"
}

scp_from_kindle() {
  remote_path="$1"
  local_path="$2"
  scp \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    "$USER@$HOST:$remote_path" \
    "$local_path" 2>/dev/null || true
}

run_remote() {
  name="$1"
  remote_cmd="$2"
  echo "[kindle-smoke] $name"
  rm -f "$REPORT"
  ssh_kindle "$remote_cmd"
  scp_from_kindle /mnt/us/extensions/berrry-os/reports/berrry-os-last.txt "$ARTIFACT_DIR/"
  [ -f "$REPORT" ] || fail "no report imported for $name"
  expect_report "render ok"
}

"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null
"$ROOT/hosts/kindle/control-berrry-os-usbnet.sh" stop >/dev/null 2>&1 || true
"$ROOT/hosts/kindle/install-berrry-os-usbnet.sh" --install-only

# Tile ids are indexes into Home's label-sorted app list, the same on every
# host, so read Clock's from a host render instead of hard-coding it (the
# device runner does not always write the list back). Start from a clean
# route on grid page 1, or a restored route or the dashboard takes the tap.
HOST_STATE="$ARTIFACT_DIR/smoke-home-index.json"
rm -f "$HOST_STATE"
"$ARTIFACT_DIR/berrry-js-runner-host" \
  --stdlib "$ROOT/vibe/android/eink/minimal_phone/lib/_stdlib.js" \
  --module-root "$ROOT/vibe/android/eink/minimal_phone" \
  --w 600 --h 800 --out-pgm "$ARTIFACT_DIR/smoke-home-index.pgm" \
  --state "$HOST_STATE" \
  "$ROOT/vibe/android/eink/minimal_phone/apps/system/home_launcher@full+scroll__columns~int/index.js" >/dev/null 2>&1
clock_tile="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).apps; const i=a.map(x=>x.spec).indexOf("app.clock@full()"); if (i<0) process.exit(1); console.log(i)' "$HOST_STATE")" \
  || fail "no Clock tile in $HOST_STATE"
ssh_kindle "rm -f /mnt/us/extensions/berrry-os/state/home.routes.json; printf '{\"page\":1}\n' > /mnt/us/extensions/berrry-os/state/home.json"

run_remote route-open \
  "BERRRY_OS_HIT_SEQ=app:$clock_tile /mnt/us/extensions/berrry-os/bin/berrry-os.sh home"
expect_report "navigate=app.clock@full()"

run_remote route-restore \
  "/mnt/us/extensions/berrry-os/bin/berrry-os.sh home"
expect_report "route_restore=app.clock@full() stack=1"

run_remote route-back \
  "BERRRY_OS_HIT=back_btn /mnt/us/extensions/berrry-os/bin/berrry-os.sh home"
expect_report "back_path="
expect_report "home_launcher"

run_remote notes-keyboard \
  "BERRRY_OS_HIT_SEQ=kbd:h,kbd:i,kbd:escape /mnt/us/extensions/berrry-os/bin/berrry-os.sh notes"
expect_report "input_hit_seq_count=3"
scp_from_kindle /mnt/us/extensions/berrry-os/state/notes.json \
  "$ARTIFACT_DIR/berrry-os-state-notes.json"
grep -F '"activeId": null' "$ARTIFACT_DIR/berrry-os-state-notes.json" >/dev/null 2>&1 \
  || fail "notes keyboard did not clear active note"

run_remote swipe-left \
  "BERRRY_OS_SWIPE=left /mnt/us/extensions/berrry-os/bin/berrry-os.sh home"
expect_report "interactive_swipe=left"

ssh_kindle "printf '{\"page\":0}\n' > /mnt/us/extensions/berrry-os/state/home.json"
run_remote drag-home \
  "BERRRY_OS_DRAG=1000,800:200,820 /mnt/us/extensions/berrry-os/bin/berrry-os.sh home"
expect_report "interactive_drag_end"
expect_report "input_drag=1000,800:200,820"
scp_from_kindle /mnt/us/extensions/berrry-os/state/home.json \
  "$ARTIFACT_DIR/berrry-os-state-home.json"
grep -F '"page": 1' "$ARTIFACT_DIR/berrry-os-state-home.json" >/dev/null 2>&1 \
  || fail "home drag did not page Home"

ssh_kindle "ls /mnt/us/extensions/berrry-os/state/*.tmp.* >/dev/null 2>&1 && exit 1 || exit 0" \
  || fail "atomic temp files left behind on Kindle"

if [ "${BERRRY_OS_SMOKE_RESTART_LIVE:-1}" = "1" ]; then
  "$ROOT/hosts/kindle/control-berrry-os-usbnet.sh" restart home >/dev/null
fi

echo "[kindle-smoke] PASS route restore/back, notes keyboard, swipe, home drag, atomic temp cleanup"
