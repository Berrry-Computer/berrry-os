#!/bin/sh
# Name: Berrry USBMS Restore
# Author: Berrry OS
#
# Runs on the Kindle as root via `;log runme`. Copy this to /mnt/us/runme.sh
# (BerrryKindleRunme.app does that, or plain cp while the volume is mounted).
#
# THE STATE THIS RECOVERS FROM. `/mnt/us/usbnetlite/auto` is USBNetLite's boot
# trigger: when it exists the device comes up in USB *network* mode instead of
# USB mass storage. If the g_ether side then fails to configure usb0 -- which
# is what hosts/kindle/artifacts/berrry-ssh-recover.txt captured on 2026-08-12
# ("auto: PRESENT", "usb0: not configured", no dropbear) -- the Kindle exports
# neither a disk nor a network interface. On the Mac that looks exactly like a
# dead device: enumerated on USB, configured, zero interface nubs, no
# /Volumes/Kindle, no RNDIS/Ethernet Gadget port. Nothing is wiped; USB drive
# mode is simply switched off and there is no KUAL toggle reachable to switch
# it back.
#
# So: drop the auto trigger (stop booting into usbnet) and hand USB back to
# mass storage. Both go through USBNetLite's own usbnetwork script rather than
# rm/modprobe by hand, because that path also does the volumd and mac-address
# work the toggle normally does.

OUT="/mnt/us/berrry-usbms-restore.txt"
BASE="/mnt/us/usbnetlite"
USBNETWORK="$BASE/bin/usbnetwork"

{
  echo "Berrry USBMS restore"
  date
  echo "uid=$(id -u)"
  echo

  echo "== before =="
  if [ -f "$BASE/auto" ]; then
    echo "auto: PRESENT (boots into USBNet mode)"
  else
    echo "auto: absent (boots into USBMS mode)"
  fi
  lsmod 2>/dev/null | grep -E 'g_ether|g_mass_storage|usb_f' || echo "(no gadget modules matched)"
  ifconfig usb0 2>/dev/null || echo "usb0: not configured"
  echo

  if [ ! -x "$USBNETWORK" ]; then
    echo "!! $USBNETWORK missing or not executable -- USBNetLite is not installed"
    echo "   Nothing to undo. If USB storage is still absent this is not a"
    echo "   USBNetLite problem; capture the state and stop here."
    echo done
    exit 0
  fi

  echo "== disable auto boot trigger =="
  "$USBNETWORK" disable_auto 2>&1
  if [ -f "$BASE/auto" ]; then
    echo "disable_auto left the file behind; removing directly"
    rm -f "$BASE/auto" 2>&1
  fi
  [ -f "$BASE/auto" ] && echo "auto: STILL PRESENT (failed)" || echo "auto: cleared"
  echo

  echo "== switch to usbms =="
  # usbnetwork refuses to switch while unplugged -- it says so and exits.
  "$USBNETWORK" usbms 2>&1
  echo

  echo "== after =="
  lsmod 2>/dev/null | grep -E 'g_ether|g_mass_storage|usb_f' || echo "(no gadget modules matched)"
  ifconfig usb0 2>/dev/null || echo "usb0: not configured"
  ps 2>/dev/null | grep -e dropbear -e sshd | grep -v grep || echo "(no dropbear/sshd process)"
  echo

  echo "Now unplug and replug USB. The Kindle should mount as a drive again."
  echo "If it does not, hard reboot (hold power ~40s) and replug: the auto"
  echo "trigger is gone, so boot lands in USBMS mode."
  echo done
} > "$OUT" 2>&1

exit 0
