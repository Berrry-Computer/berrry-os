#!/usr/bin/env python3
"""Summarize JSBENCH lines from tools/android/js-bench-android.sh: median over
process runs of each run's per-workload median (ms), plus VmHWM peak."""
import collections
import statistics as st
import sys

med = collections.defaultdict(list)
peak = collections.defaultdict(list)
jit = collections.defaultdict(list)
over = collections.defaultdict(list)
for line in open(sys.argv[1]):
    f = line.strip().split('|')
    if f[0] != 'JSBENCH':
        continue
    label, wl = f[1], f[3]
    kv = dict(x.split('=', 1) for x in f[4:] if '=' in x)
    med[(label, wl)].append(float(kv['median']))
    if wl == 'gc_full':
        peak[label].append(int(kv['process_peak_kb']))
        jit[label].append(int(kv['jit_exec_kb']))
        over[label].append(int(kv['process_peak_over_start_kb']))
order = ['jsc-jit', 'jsc-nodfg', 'jsc-nojit', 'qjs-O2', 'qjs-Os']
labels = sorted({k[0] for k in med}, key=lambda l: order.index(l) if l in order else 99)
wls = ['cold_boot', 'render_2000_calls', 'json_200kb_roundtrip', 'compute_mix', 'jit_probe_loop2M']
print('%-22s' % 'median ms' + ''.join('%11s' % l for l in labels))
for w in wls:
    print('%-22s' % w + ''.join('%11.2f' % st.median(med[(l, w)]) for l in labels))
print('%-22s' % 'peak VmHWM KB' + ''.join('%11d' % st.median(peak[l]) for l in labels))
print('%-22s' % 'peak over start KB' + ''.join('%11d' % st.median(over[l]) for l in labels))
print('%-22s' % 'anon exec map KB' + ''.join('%11d' % st.median(jit[l]) for l in labels))
print('runs per config: %s' % ' '.join('%s=%d' % (l, len(peak[l])) for l in labels))
