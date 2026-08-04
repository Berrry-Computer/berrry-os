#!/bin/sh
set -eu

SERVICE="${KINDLE_USBNET_SERVICE:-RNDIS/Ethernet Gadget}"
HOST_IP="${KINDLE_USBNET_HOST_IP:-192.168.15.201}"
KINDLE_IP="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"

if ! networksetup -listallnetworkservices | grep -Fx "$SERVICE" >/dev/null 2>&1; then
  echo "Missing network service: $SERVICE"
  echo "Enable USBNetLite on the Kindle, replug USB, then check:"
  echo "  networksetup -listallhardwareports"
  exit 1
fi

networksetup -setmanual "$SERVICE" "$HOST_IP" 255.255.255.0 0.0.0.0

echo "Configured $SERVICE:"
networksetup -getinfo "$SERVICE"
echo
echo "Route to Kindle:"
route -n get "$KINDLE_IP" | sed -n '1,8p'
echo
echo "Ping:"
ping -c 1 -W 1000 "$KINDLE_IP" || true
echo
echo "SSH port:"
nc -vz -G 2 "$KINDLE_IP" 22 || true
