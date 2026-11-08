#!/usr/bin/env python3
"""Multi-touch input for an Android device over adb, no root, nothing installed.

`adb shell input` drives one finger only (`motionevent` has no POINTER_DOWN),
and writing /dev/input/event* with sendevent is blocked by SELinux. The stock
`/system/bin/uinput` tool (Android's CTS input tool) is allowed: it registers a
virtual multi-touch screen through /dev/uinput (the shell uid is in its group)
and injects raw evdev frames. InputReader maps it onto display 0 as a DIRECT
touchscreen, so apps see real fingers: POINTER_DOWN, pinches, held drags. The
device disappears when the script ends.

  touch.py pinch CX CY FROM TO [--ms 450] [--vertical]
      two fingers FROM px apart -> TO px apart about (CX, CY);
      TO > FROM spreads (zoom in), TO < FROM pinches (zoom out)
  touch.py drag X0 Y0 X1 Y1 [--ms 300] [--hold-ms 0]
      one finger; --hold-ms keeps it down at (X1, Y1) before lifting
  touch.py ... --shot out.png [--shot-at MS]
      screenshot while the gesture runs: MS after the fingers land
      (default: the moment the motion stops, i.e. mid-hold)
  touch.py ... --dump        print the uinput JSON instead of running it

Device: ANDROID_SERIAL or -s SERIAL. Coordinates are screen pixels; the axis
range comes from `wm size`.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

EV_SYN, EV_KEY, EV_ABS = 0, 1, 3
BTN_TOUCH = 330
ABS_MT_SLOT, ABS_MT_POSITION_X, ABS_MT_POSITION_Y, ABS_MT_TRACKING_ID = 47, 53, 54, 57
INPUT_PROP_DIRECT = 1
FRAME_MS = 8          # ~120 Hz, like a real panel
SETUP_MS = 1200       # InputReader needs the device added before the first frame
REMOTE = '/data/local/tmp/berrry-touch.jsonl'


def adb(serial, *args, **kw):
    cmd = ['adb'] + (['-s', serial] if serial else []) + list(args)
    return subprocess.run(cmd, **kw)


def screen_size(serial):
    out = adb(serial, 'shell', 'wm', 'size', capture_output=True, text=True).stdout
    size = None
    for line in out.splitlines():          # "Override size" wins over "Physical size"
        if 'size:' in line:
            w, h = line.split(':')[1].strip().split('x')
            size = (int(w), int(h))
    if not size:
        sys.exit('touch.py: cannot read screen size: ' + out.strip())
    return size


class Script:
    def __init__(self, w, h):
        self.lines = []
        self.t = 0
        axis = lambda code, mx: {'code': code, 'info': {'value': 0, 'minimum': 0, 'maximum': mx,
                                                        'fuzz': 0, 'flat': 0, 'resolution': 0}}
        self.emit({'id': 1, 'command': 'register', 'name': 'berrry-touch',
                   'vid': 0x18d1, 'pid': 0xbe77, 'bus': 'usb',
                   'configuration': [
                       {'type': 'UI_SET_EVBIT', 'data': [EV_KEY, EV_ABS]},
                       {'type': 'UI_SET_KEYBIT', 'data': [BTN_TOUCH]},
                       {'type': 'UI_SET_ABSBIT', 'data': [ABS_MT_SLOT, ABS_MT_POSITION_X,
                                                          ABS_MT_POSITION_Y, ABS_MT_TRACKING_ID]},
                       {'type': 'UI_SET_PROPBIT', 'data': [INPUT_PROP_DIRECT]}],
                   'abs_info': [axis(ABS_MT_SLOT, 9), axis(ABS_MT_POSITION_X, w - 1),
                                axis(ABS_MT_POSITION_Y, h - 1), axis(ABS_MT_TRACKING_ID, 65535)]})
        self.delay(SETUP_MS)
        self.touch_at = self.t
        self.down = set()

    def emit(self, obj):
        self.lines.append(json.dumps(obj))

    def delay(self, ms):
        ms = int(round(ms))
        if ms > 0:
            self.emit({'id': 1, 'command': 'delay', 'duration': ms})
            self.t += ms

    def frame(self, points):
        """points: {slot: (x, y)} for every finger that is down this frame;
        a slot missing from it lifts."""
        ev = []
        for slot, (x, y) in sorted(points.items()):
            ev += [EV_ABS, ABS_MT_SLOT, slot]
            if slot not in self.down:
                ev += [EV_ABS, ABS_MT_TRACKING_ID, 100 + slot]
            ev += [EV_ABS, ABS_MT_POSITION_X, int(round(x)), EV_ABS, ABS_MT_POSITION_Y, int(round(y))]
        for slot in sorted(self.down - set(points)):
            ev += [EV_ABS, ABS_MT_SLOT, slot, EV_ABS, ABS_MT_TRACKING_ID, -1]
        if not self.down and points:
            ev += [EV_KEY, BTN_TOUCH, 1]
        if self.down and not points:
            ev += [EV_KEY, BTN_TOUCH, 0]
        ev += [EV_SYN, 0, 0]
        self.down = set(points)
        self.emit({'id': 1, 'command': 'inject', 'events': ev})

    def path(self, points_at, ms):
        """points_at(f) -> {slot: (x, y)} for f in 0..1, played over ms."""
        steps = max(1, int(ms // FRAME_MS))
        self.frame(points_at(0.0))
        for i in range(1, steps + 1):
            self.delay(ms / steps)
            self.frame(points_at(i / steps))


def build(args, w, h):
    s = Script(w, h)
    if args.cmd == 'pinch':
        def at(f):
            d = (args.frm + (args.to - args.frm) * f) / 2
            if args.vertical:
                return {0: (args.cx, args.cy - d), 1: (args.cx, args.cy + d)}
            return {0: (args.cx - d, args.cy), 1: (args.cx + d, args.cy)}
    else:
        def at(f):
            return {0: (args.x0 + (args.x1 - args.x0) * f, args.y0 + (args.y1 - args.y0) * f)}
    s.path(at, args.ms)
    moved_at = s.t
    s.delay(args.hold_ms)
    s.frame({})
    s.delay(300)          # let the UP drain before the device is removed
    return s, moved_at


def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    p.add_argument('-s', dest='serial', default=os.environ.get('ANDROID_SERIAL'))
    sub = p.add_subparsers(dest='cmd', required=True)
    pp = sub.add_parser('pinch')
    pp.add_argument('cx', type=float); pp.add_argument('cy', type=float)
    pp.add_argument('frm', type=float); pp.add_argument('to', type=float)
    pp.add_argument('--vertical', action='store_true')
    pd = sub.add_parser('drag')
    for n in ('x0', 'y0', 'x1', 'y1'):
        pd.add_argument(n, type=float)
    for q, ms in ((pp, 450), (pd, 300)):
        q.add_argument('--ms', type=float, default=ms)
        q.add_argument('--hold-ms', type=float, default=0)
        q.add_argument('--shot')
        q.add_argument('--shot-at', type=float)
        q.add_argument('--dump', action='store_true')
    args = p.parse_args()

    w, h = (1084, 2412) if args.dump else screen_size(args.serial)
    script, moved_at = build(args, w, h)
    text = '\n'.join(script.lines) + '\n'
    if args.dump:
        sys.stdout.write(text)
        return
    with tempfile.NamedTemporaryFile('w', suffix='.jsonl', delete=False) as f:
        f.write(text)
    try:
        adb(args.serial, 'push', f.name, REMOTE, check=True, stdout=subprocess.DEVNULL)
    finally:
        os.unlink(f.name)
    proc = subprocess.Popen(['adb'] + (['-s', args.serial] if args.serial else []) +
                            ['shell', 'uinput - < ' + REMOTE])
    if args.shot:
        at = script.touch_at + (args.shot_at if args.shot_at is not None
                                else moved_at - script.touch_at + min(args.hold_ms, 400) / 2)
        time.sleep(at / 1000.0)
        with open(args.shot, 'wb') as out:
            adb(args.serial, 'exec-out', 'screencap', '-p', stdout=out, check=True)
    sys.exit(proc.wait())


if __name__ == '__main__':
    main()
