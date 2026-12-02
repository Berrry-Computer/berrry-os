#!/bin/sh
# Hold with ALTERNATING positions: the kernel drops ABS values that repeat, so
# a static held contact vanishes after its first packet. A pixel of jitter is
# what makes a synthetic finger look sustained.
cd /mnt/us/bt
rm -f log.txt app-canceltest-full.json st.routes.json
(nohup ./berrry-js-runner dev/canceltest@full/index.js --stdlib lib/_stdlib.js \
   --module-root . --state st.json --interactive --duration-ms 15000 > log.txt 2>&1 &)
sleep 3
before=$(grep -c frame_timing log.txt)
cat k_down.bin > /dev/input/event1
i=0
while [ $i -lt 40 ]; do
  if [ $((i % 2)) -eq 0 ]; then cat k_mv_a.bin > /dev/input/event1
  else cat k_mv_b.bin > /dev/input/event1; fi
  now=$(grep -c frame_timing log.txt)
  [ "$now" -gt "$before" ] && break
  usleep 50000 2>/dev/null || sleep 1
  i=$((i + 1))
done
after=$(grep -c frame_timing log.txt)
cat k_up.bin > /dev/input/event1
echo "frames $before -> $after, move packets sent: $i"
sleep 12
echo "=== log ==="; grep "interactive_cancel\|interactive_tap\|interactive_hold\|events=" log.txt | tail -3
echo "=== state ==="; cat app-canceltest-full.json 2>/dev/null
