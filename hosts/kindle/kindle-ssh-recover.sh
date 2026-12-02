#!/bin/sh
# Name: Berrry SSH Recover
# Author: Berrry OS
#
# Runs on the Kindle as root via `;log runme` -- no ssh needed, which is the
# point, because ssh is what is broken.
#
# THE BUG THIS RECOVERS FROM. /mnt/us/usbnetlite/bin/usbnetwork starts sshd
# like this, on every usbNetwork call:
#
#     if [ -f ${SSH_PID} ] ; then  stop sshd
#     else                         start sshd
#     fi
#
# So one KUAL toggle flips TWO independent things: the g_ether module (usb net
# up/down) and sshd (start/stop, keyed only on whether a pidfile exists). They
# are in phase only by luck. A stale pidfile -- from a crash, a hard reboot, or
# a transition that did not finish -- inverts them permanently: from then on,
# every toggle that brings the network UP is the same toggle that KILLS sshd.
# That is the "sshd comes up when usb is down and vice versa" symptom, and
# toggling twice cannot fix it (two flips return both halves to where they
# started, still inverted).
#
# This reports the real state and clears the pidfile ONLY when no live sshd
# owns it, which puts the two halves back in phase. It deliberately does not
# load g_ether or switch usb modes: that path does volumd and mac-address
# tweaks, and the KUAL toggle should do it once this is unstuck.

OUT="/mnt/us/berrry-ssh-recover.txt"
BASE="/mnt/us/usbnetlite"

{
  echo "Berrry SSH recover"
  date
  echo "uid=$(id -u)"
  echo

  echo "== config =="
  [ -r "$BASE/etc/config" ] && cat "$BASE/etc/config"
  echo

  echo "== boot marker =="
  if [ -f "$BASE/auto" ]; then
    echo "auto: PRESENT (device should boot into USBNet mode)"
  else
    echo "auto: absent (device boots into USBMS mode)"
  fi
  echo

  echo "== usb gadget =="
  lsmod 2>/dev/null | grep -E 'g_ether|g_mass_storage|usb_f' || echo "(no gadget modules matched)"
  echo
  ifconfig usb0 2>/dev/null || echo "usb0: not configured"
  echo

  echo "== sshd =="
  ps 2>/dev/null | grep -e dropbear -e sshd | grep -v grep || echo "(no dropbear/sshd process)"
  echo
  echo "-- pidfiles --"
  ls -l /var/run/*.pid 2>/dev/null || echo "(no pidfiles in /var/run)"
  echo

  # Find the pidfile the hack uses. libkh5 defines SSH_PID; sourcing it is
  # unnecessary and riskier than just checking the known locations.
  STALE=""
  for P in /var/run/dropbear.pid /var/run/sshd.pid /var/run/usbnet-sshd.pid; do
    [ -f "$P" ] || continue
    PID=$(cat "$P" 2>/dev/null)
    echo "pidfile $P -> pid=$PID"
    if [ -n "$PID" ] && ps -p "$PID" 2>/dev/null | grep -q -e dropbear -e sshd; then
      echo "  ALIVE: a real sshd owns this pidfile, leaving it alone"
    else
      echo "  STALE: no live sshd owns this pid"
      STALE="$STALE $P"
    fi
  done
  [ -z "$STALE" ] && echo "(no stale pidfile found)"
  echo

  echo "== action =="
  if [ -n "$STALE" ]; then
    for P in $STALE; do
      rm -f "$P" && echo "removed stale pidfile: $P"
    done
    echo
    echo "The next '* Toggle USBNetwork *' should now START sshd rather than"
    echo "stop it, and land in phase with the network coming up."
  else
    echo "nothing to clear."
    echo
    echo "If sshd is running and usb0 has no address, the two halves are still"
    echo "inverted: toggle ONCE to stop sshd, then toggle again to bring both"
    echo "up together."
  fi
  echo

  echo "== listening sockets =="
  netstat -ltn 2>/dev/null | head -20 || echo "(netstat unavailable)"

  echo
  echo "done"
} > "$OUT" 2>&1

EIPS="$(command -v eips 2>/dev/null || true)"
[ -z "$EIPS" ] && [ -x /usr/sbin/eips ] && EIPS="/usr/sbin/eips"
[ -n "$EIPS" ] && $EIPS 2 2 "berrry: ssh recover done -> berrry-ssh-recover.txt"

exit 0
