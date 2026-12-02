#!/bin/sh
# Name: Berrry KUAL Launch Probe
# Author: Berrry OS
#
# Runs on the Kindle as root via `;log runme`. Separates "KUAL is registered
# but won't start" from "KUAL was never installed properly".
#
# WHAT WE KNOW (2026-08-16). PEKI's /mnt/us/documents/KUAL.sh installs the
# booklet itself: it copies documents/KUAL.jar to
# /opt/amazon/ebook/booklet/KUALBooklet.jar, writes handler rows into
# /var/local/appreg.db for com.mobileread.ixtab.kindlelauncher, deletes the
# source jar on purpose, then launches with
#   lipc-set-prop com.lab126.appmgrd start app://com.mobileread.ixtab.kindlelauncher
# Tapping KUAL gives "Application Error", and a reboot did not fix it, so the
# install half is done and the launch half is failing.
#
# This runs that same lipc call by hand with output captured, dumps the
# registration rows, and tails the log afterwards -- the three facts needed to
# tell which side is broken. It changes nothing except (optionally) starting
# KUAL, so it is safe to run repeatedly.

OUT="/mnt/us/berrry-kual-launch.txt"
BOOKLET="/opt/amazon/ebook/booklet/KUALBooklet.jar"
APPID="com.mobileread.ixtab.kindlelauncher"

{
  echo "Berrry KUAL launch probe"
  date
  echo "uid=$(id -u)"
  echo

  echo "== booklet =="
  if [ -f "$BOOKLET" ]; then
    ls -l "$BOOKLET"
    echo "md5: $(md5sum "$BOOKLET" 2>/dev/null | cut -d' ' -f1)"
    echo "(source KUAL.jar from PEKI is 50709 bytes)"
    # A jar the JVM cannot open is indistinguishable from a missing one at the
    # UI layer, so check the zip magic rather than trusting the size.
    head -c 2 "$BOOKLET" 2>/dev/null | od -c 2>/dev/null | head -2
  else
    echo "MISSING: $BOOKLET  -- install half never completed"
  fi
  echo
  ls -ld /opt/amazon/ebook/booklet 2>&1
  echo

  echo "== registration in appreg.db =="
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 /var/local/appreg.db \
      "SELECT * FROM handlerIds WHERE handlerId LIKE '%kindlelauncher%';" 2>&1
    echo "-- properties --"
    sqlite3 /var/local/appreg.db \
      "SELECT * FROM properties WHERE handlerId LIKE '%kindlelauncher%';" 2>&1
  else
    echo "(no sqlite3 on PATH)"
  fi
  echo

  echo "== java / mkk dirs =="
  ls -l /var/local/mkk 2>&1 | head -10
  ls -l /var/local/java 2>&1 | head -10
  echo

  echo "== appmgrd state =="
  lipc-get-prop com.lab126.appmgrd 2>&1 | head -20
  echo

  echo "== launching KUAL =="
  lipc-set-prop com.lab126.appmgrd start "app://$APPID" 2>&1
  echo "exit=$?"
  sleep 6
  echo

  echo "== log tail after launch =="
  grep -iE "kindlelauncher|KUALBooklet|appmgrd.*(error|fail)|booklet.*(error|fail)|ClassNotFound|Exception" \
    /var/log/messages 2>/dev/null | tail -40
  echo done
} > "$OUT" 2>&1

exit 0
