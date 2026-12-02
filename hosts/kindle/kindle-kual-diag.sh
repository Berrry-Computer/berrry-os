#!/bin/sh
# Name: Berrry KUAL Diagnostic
# Author: Berrry OS
#
# Runs on the Kindle as root via `;log runme`. Answers one question: what is
# eating /mnt/us/documents/KUAL.jar?
#
# Observed twice on 2026-08-16: KUAL.jar is copied to documents/ (verified
# 50709 bytes on the volume from macOS), the Kindle is ejected and unplugged,
# KUAL is tapped -> "Application Error", and on the next mount the jar is gone
# while KUAL.sh and its KUAL.sh.sdr/icon.png survive. A full depth-4 sweep of
# the userstore found no *.jar anywhere, so it is deleted rather than moved --
# but the sweep can only see /mnt/us, which is why this looks off-volume too.
#
# Hypotheses this separates:
#   A. the content indexer/cleanup reaps an unindexable loose .jar
#   B. PEKI's KUAL.sh consumes the jar into /var/local or /usr/local by design
#      (then the Application Error is a separate, later failure)
#   C. something else deletes it on boot/scan
#
# Also stashes a copy at /mnt/us/kual/KUAL.jar when one is present, so any
# future restore is a device-side cp instead of another USB round trip.

OUT="/mnt/us/berrry-kual-diag.txt"

{
  echo "Berrry KUAL diagnostic"
  date
  echo "uid=$(id -u)"
  echo

  echo "== documents =="
  ls -l /mnt/us/documents/ 2>&1 | grep -iE "kual|\.jar|\.sh" || echo "(no kual/jar/sh entries)"
  echo

  echo "== jars anywhere we can reach =="
  for d in /mnt/us /var/local /usr/local /opt /mnt/base-us; do
    [ -d "$d" ] || continue
    found=$(find "$d" -name '*.jar' 2>/dev/null | head -20)
    if [ -n "$found" ]; then
      echo "-- $d --"
      echo "$found"
    fi
  done
  echo "(end jar search)"
  echo

  echo "== KUAL-related install dirs =="
  ls -l /var/local/ 2>&1 | head -30
  echo
  ls -ld /var/local/mkk /var/local/java /usr/local/kual 2>&1
  echo

  echo "== log mentions of KUAL / jar / booklet =="
  for f in /var/log/messages /var/log/messages.0 /var/log/system; do
    [ -r "$f" ] || continue
    echo "-- $f --"
    grep -iE "kual|\.jar|booklet.*error|scriptlet" "$f" 2>/dev/null | tail -40
  done
  echo

  echo "== deletions / indexer complaints =="
  grep -iE "unindexable|deleting|removed .*documents|cleanup" /var/log/messages 2>/dev/null | tail -30
  echo

  echo "== stash =="
  if [ -f /mnt/us/documents/KUAL.jar ]; then
    mkdir -p /mnt/us/kual
    cp -f /mnt/us/documents/KUAL.jar /mnt/us/kual/KUAL.jar && echo "stashed to /mnt/us/kual/KUAL.jar"
    ls -l /mnt/us/kual/
  else
    echo "documents/KUAL.jar not present right now -- nothing to stash"
    [ -f /mnt/us/kual/KUAL.jar ] && { echo "existing stash:"; ls -l /mnt/us/kual/; }
  fi
  echo

  echo "== jailbreak markers =="
  ls -l /mnt/us/documents/JAILBROKEN.txt 2>&1
  ls -ld /mnt/us/extensions/* 2>&1 | head -10
  echo done
} > "$OUT" 2>&1

exit 0
