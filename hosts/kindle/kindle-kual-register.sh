#!/bin/sh
# Name: Berrry KUAL Register
# Author: Berrry OS
#
# Runs on the Kindle as root via `;log runme`. Performs the appreg.db
# registration PEKI's installer skipped.
#
# THE BUG. /mnt/us/documents/KUAL.sh guards its entire install block on the
# booklet jar:
#
#     if [ ! -f /opt/amazon/ebook/booklet/KUALBooklet.jar ]; then
#         cp -f /mnt/us/documents/KUAL.jar  ...KUALBooklet.jar
#         sqlite3 /var/local/appreg.db <<EOF   <-- handler registration
#         ...
#     fi
#
# On this device the jar is the ORIGINAL from the 2026-08-01 install (Aug 1
# 20:44, 50709 bytes, intact zip): /opt is on the system partition, so the
# 2026-08-16 factory reset left it alone. /var/local/appreg.db is NOT on that
# partition and was wiped. So the guard sees a jar, skips the block, and the
# registration never runs -- appmgrd then answers every launch with
#   registry_lookup_fail:uri=app://com.mobileread.ixtab.kindlelauncher
# which surfaces as "Application Error". A reboot cannot help: there is
# nothing to read.
#
# The INSERTs below are copied verbatim from KUAL.sh lines 13-25. They are
# INSERT OR IGNORE, so running this twice is harmless.

OUT="/mnt/us/berrry-kual-register.txt"
DB="/var/local/appreg.db"
APPID="com.mobileread.ixtab.kindlelauncher"
BOOKLET="/opt/amazon/ebook/booklet/KUALBooklet.jar"

{
  echo "Berrry KUAL register"
  date
  echo "uid=$(id -u)"
  echo

  echo "== preconditions =="
  ls -l "$BOOKLET" 2>&1
  ls -l "$DB" 2>&1
  command -v sqlite3 >/dev/null 2>&1 || { echo "!! no sqlite3 -- cannot register"; echo done; exit 0; }
  [ -f "$BOOKLET" ] || { echo "!! booklet missing -- register would point at nothing"; echo done; exit 0; }
  echo

  echo "== before =="
  sqlite3 "$DB" "SELECT * FROM handlerIds WHERE handlerId LIKE '%kindlelauncher%';" 2>&1
  sqlite3 "$DB" "SELECT * FROM properties WHERE handlerId LIKE '%kindlelauncher%';" 2>&1
  echo "(empty above = the missing registration)"
  echo

  echo "== registering =="
  sqlite3 "$DB" <<EOF 2>&1
INSERT OR IGNORE INTO "handlerIds" VALUES('$APPID');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','lipcId','$APPID');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','jar','$BOOKLET');

INSERT OR IGNORE INTO "properties" VALUES('$APPID','maxUnloadTime','45');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','maxGoTime','60');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','maxPauseTime','60');

INSERT OR IGNORE INTO "properties" VALUES('$APPID','default-chrome-style','NH');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','unloadPolicy','unloadOnPause');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','extend-start','Y');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','searchbar-mode','transient');
INSERT OR IGNORE INTO "properties" VALUES('$APPID','supportedOrientation','U');
EOF
  echo "sqlite exit=$?"
  echo

  echo "== after =="
  sqlite3 "$DB" "SELECT * FROM handlerIds WHERE handlerId LIKE '%kindlelauncher%';" 2>&1
  sqlite3 "$DB" "SELECT * FROM properties WHERE handlerId LIKE '%kindlelauncher%';" 2>&1
  echo

  # appmgrd caches the registry, so a fresh row is not visible until it
  # re-reads. Try the launch first; if it still fails, the framework restart
  # below is the documented way to make it pick the entry up.
  echo "== launch attempt =="
  lipc-set-prop com.lab126.appmgrd start "app://$APPID" 2>&1
  echo "exit=$?"
  sleep 6
  grep -iE "kindlelauncher" /var/log/messages 2>/dev/null | tail -10
  echo

  echo "If the launch still logs registry_lookup_fail, reboot once: appmgrd"
  echo "reads appreg.db at start, and the rows now exist for it to find."
  echo done
} > "$OUT" 2>&1

exit 0
