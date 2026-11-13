#!/usr/bin/env python3
"""Clear the `shared` flag on a wasm module's imported memory.

berrry-wine runs the guest on one native thread, so the 512 MB memory does not
need to be a SharedArrayBuffer. wasm2c lacks v128 load/store helpers for shared
memories; atomics stay valid on an unshared memory (threads proposal), so this
one-byte change is all the module needs.

Usage: unshare-memory.py in.wasm out.wasm
"""
import sys


def uleb(b, i):
    r = s = 0
    while True:
        x = b[i]
        i += 1
        r |= (x & 0x7f) << s
        s += 7
        if not x & 0x80:
            return r, i


def skip_limits(b, j):
    fl = b[j]
    j += 1
    _, j = uleb(b, j)
    if fl & 1:
        _, j = uleb(b, j)
    return j


def main(src, dst):
    b = bytearray(open(src, 'rb').read())
    assert b[:4] == b'\0asm', 'not a wasm module'
    i = 8
    patched = 0
    while i < len(b):
        sid = b[i]
        i += 1
        size, i = uleb(b, i)
        end = i + size
        if sid == 2:  # import section
            n, j = uleb(b, i)
            for _ in range(n):
                l, j = uleb(b, j)
                j += l
                l, j = uleb(b, j)
                j += l
                kind = b[j]
                j += 1
                if kind == 0:
                    _, j = uleb(b, j)
                elif kind == 1:
                    j = skip_limits(b, j + 1)
                elif kind == 2:
                    if b[j] & 2:
                        b[j] &= ~2 & 0xff
                        patched += 1
                    j = skip_limits(b, j)
                elif kind in (3, 4):
                    j += 2
                else:
                    raise SystemExit('unknown import kind %d' % kind)
        i = end
    open(dst, 'wb').write(b)
    print('unshared %d memory import(s)' % patched)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
