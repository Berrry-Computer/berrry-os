#!/usr/bin/env python3
"""Generate the QuickJS <-> wasm2c glue for berrry-wine.

Reads the header wasm2c wrote for wine-assembly (wa.h) and emits wine_bind.c:

  * one C shim per wasm import (w2c_host_NAME). On the JS thread it calls the
    JS function the widget passed to env.wine.instantiate(imports), via
    wine_call_import_*() in engine/wine/wine_env.c. On a guest thread's own
    pthread it never touches QuickJS: it posts the call to the JS thread
    (wine_rpc() in engine/wine/wine_threads.c) and blocks for the answer.
    Imports in NATIVE are served in C on every thread: the thread and sync
    primitives (wine_thr_*), the clock, math and the no-op traces;
  * one QuickJS C function per wasm export (w2c_wa_NAME), each run under
    WINE_GUARD so a wasm trap becomes a JS exception and nested
    export -> import -> export calls each get their own trap target;
  * the name tables wine_env.c uses to build `exports` and `importNames()`.

Value conventions match V8's JS API for wasm: i32 crosses as a signed int32,
f32/f64 as a Number, i64 as a BigInt.

Usage: gen-bind.py wa.h wine_bind.c
"""
import re
import sys

MANGLE = re.compile(r'0x([0-9A-F]{2})')


def demangle(c_name):
    return MANGLE.sub(lambda m: chr(int(m.group(1), 16)), c_name)


DECL = re.compile(r'^(?:extern\s+)?(u32|u64|f32|f64|void)\s+'
                  r'(w2c_(?:host|wa)_[A-Za-z0-9_]+)\((struct w2c_host\*|w2c_wa\*)([^)]*)\);')


def parse(header):
    imports, exports = [], []
    for line in open(header):
        m = DECL.match(line.strip())
        if not m:
            continue
        ret, cname, _, rest = m.groups()
        args = [a.strip().split()[0] for a in rest.split(',') if a.strip()]
        if cname.startswith('w2c_host_'):
            imports.append((ret, cname, demangle(cname[len('w2c_host_'):]), args))
        else:
            exports.append((ret, cname, demangle(cname[len('w2c_wa_'):]), args))
    return imports, exports


def to_js(t, v):
    return {'u32': 'JS_NewInt32(c, (int32_t)%s)',
            'f32': 'JS_NewFloat64(c, (double)%s)',
            'f64': 'JS_NewFloat64(c, %s)',
            'u64': 'JS_NewBigUint64(c, %s)'}[t] % v


def from_js(t, i):
    return {'u32': 'wine_arg_u32(c, argc, v, %d)',
            'f32': '(f32)wine_arg_f64(c, argc, v, %d)',
            'f64': 'wine_arg_f64(c, argc, v, %d)',
            'u64': 'wine_arg_u64(c, argc, v, %d)'}[t] % i


# Imports served in C on every thread. A string is the C body; None means
# wine_thr_NAME(h, args...) in engine/wine/wine_threads.c.
THREAD_PRIMITIVES = [
    'create_thread', 'duplicate_current_thread', 'suspend_thread', 'resume_thread',
    'thread_apc_target', 'thread_alert', 'get_thread_priority', 'set_thread_priority',
    'snapshot_threads', 'get_thread_locale', 'set_thread_locale',
    'com_initialize_thread', 'com_uninitialize_thread', 'exit_thread',
    'terminate_thread', 'get_exit_code_thread',
    'create_event', 'open_event', 'set_event', 'reset_event', 'close_event',
    'wait_single', 'wait_multiple',
    'create_semaphore', 'open_semaphore', 'release_semaphore',
]
NATIVE = {n: None for n in THREAD_PRIMITIVES}
for n in ['log_i32', 'log_api_exit', 'log_block', 'log_eip', 'dx_trace', 'ctrl_paint_trace',
          'erase_trace', 'unmapped_trace', 'heap_oom_trace', 'ctrl_sb_trace',
          'note_richedit_charformat_size', 'yield']:
    NATIVE[n] = ''
NATIVE.update({
    'cs_pump': 'return 0;', 'has_dom': 'return 0;',
    'get_ticks': 'return wine_ticks();', 'real_time_ms': 'return wine_ticks();',
    'math_sin': 'return sin(a0);', 'math_cos': 'return cos(a0);', 'math_tan': 'return tan(a0);',
    'math_atan2': 'return atan2(a0, a1);', 'math_log2': 'return log2(a0);',
    'math_pow': 'return pow(a0, a1);', 'math_pow2': 'return exp2(a0);',
    # GPU stream v2 (engine/wine/gps/gps_service.c): any guest thread, no JS.
    'gpu_stream_kick': 'return wine_gps_kick(h, a0, a1);',
    # OpenGL's WGL-mode query (engine/wine/wine_env.c): answered in C.
    'gpu_gl_call': 'return wine_gl_call(h, a0, a1, a2);',
})
# Ops of a JS import answered in C before the JS/RPC path: a C statement
# that returns, on every thread. process_ctl 13/14 (GetExitCodeThread)
# need the thread table (engine/wine/wine_threads.c); 19 is the host's
# monotonic ms clock (WaitForInputIdle's timeout), no round trip.
C_FIRST = {
    'process_ctl': ('if (a0 == 13 || a0 == 14) return wine_thr_exit_code_query(h, a0, a1);\n'
                    '  if (a0 == 19) return wine_ticks();'),
}
C_FIRST_DECL = {
    'process_ctl': 'u32 wine_thr_exit_code_query(struct w2c_host *h, u32 op, u32 handle);',
}
# Debug output only: dropped on a guest thread rather than a round trip.
JS_ONLY = {'log'}
# Served in C (engine/wine/wine_audio.c, wine_audio_NAME) on every thread
# while the native mixer runs (env.wine.audio.start: wine_audio_native),
# otherwise by lib/_wine_audio.js like any import (app param audiomix=js).
def native_audio(name):
    return name.startswith('voice_') or name.startswith('wave_out_')
# Answered in C (engine/wine/wine_fs.c, wine_NAME) for the handles
# lib/_wine.js attached there (env.wine.fs.attach), else in JS: reads, seeks
# and sizes, so a guest thread streaming a file never waits for the JS thread.
FS_NATIVE = {'fs_read_file', 'fs_read_file_result', 'fs_read_file_at', 'fs_set_file_pointer',
             'fs_seek_result', 'fs_get_file_size'}

SIG = {'u32': 'i', 'u64': 'I', 'f32': 'f', 'f64': 'd', 'void': 'v'}


def main(header, out):
    imports, exports = parse(header)
    o = []
    w = o.append
    w('/* GENERATED by tools/wine/gen-bind.py from wa.h -- do not edit. */')
    w('#include <math.h>')
    w('#include <string.h>')
    w('#include "wine_bind.h"\n')
    w('const int wine_import_count = %d;' % len(imports))
    w('const char *const wine_import_names[] = {')
    for _, _, name, _ in imports:
        w('  "%s",' % name)
    w('};\n')
    w('/* Return type then argument types: v void, i i32, I i64, f f32, d f64. */')
    w('const char *const wine_import_sigs[] = {')
    for ret, _, _, args in imports:
        w('  "%s",' % (SIG[ret] + ''.join(SIG[t] for t in args)))
    w('};\n')
    for idx, (ret, cname, name, args) in enumerate(imports):
        params = ''.join(', %s a%d' % (t, i) for i, t in enumerate(args))
        callargs = ''.join(', a%d' % i for i in range(len(args)))
        if name in NATIVE:
            body = NATIVE[name]
            if body is None:
                w('%s wine_thr_%s(struct w2c_host *h%s);' % (ret, name, params))
                body = ('' if ret == 'void' else 'return ') + 'wine_thr_%s(h%s);' % (name, callargs)
            w('%s %s(struct w2c_host *h%s) {' % (ret, cname, params))
            w('  (void)h;%s' % ''.join(' (void)a%d;' % i for i in range(len(args))))
            if body:
                w('  ' + body)
            w('}')
            continue
        if native_audio(name):
            w('%s wine_audio_%s(struct w2c_host *h%s);' % (ret, name, params))
        if name in FS_NATIVE:
            assert ret == 'u32', name
            w('int wine_%s(struct w2c_host *h%s, u32 *ret);' % (name, params))
        if name in C_FIRST_DECL:
            w(C_FIRST_DECL[name])
        w('%s %s(struct w2c_host *h%s) {' % (ret, cname, params))
        if name in C_FIRST:
            w('  ' + C_FIRST[name])
        # A constant JS left in C (wine_const, wine_bind.h): no JS, no RPC.
        if ret in ('void', 'u32', 'u64') and idx < 512:
            w('  { uint64_t k_; if (wine_const(%d, &k_)) %s }' % (idx, 'return;' if ret == 'void' else 'return (%s)k_;' % ret))
        if name in FS_NATIVE:
            w('  { u32 r_; if (wine_%s(h%s, &r_)) return r_; }' % (name, callargs))
        if native_audio(name):
            call = 'wine_audio_%s(h%s)' % (name, callargs)
            w('  if (wine_audio_native) %s' % (('{ %s; return; }' % call) if ret == 'void' else 'return %s;' % call))
        w('  if (!wine_on_js_thread) {')
        if name in JS_ONLY:
            w('    %s' % ('return;' if ret == 'void' else 'return 0;'))
        else:
            w('    uint64_t rv[%d];' % max(1, len(args)))
            for i, t in enumerate(args):
                if t in ('u32', 'u64'):
                    w('    rv[%d] = (uint64_t)a%d;' % (i, i))
                elif t == 'f64':
                    w('    memcpy(&rv[%d], &a%d, 8);' % (i, i))
                else:
                    w('    { double d = a%d; memcpy(&rv[%d], &d, 8); }' % (i, i))
            w('    uint64_t r = wine_rpc(h, %d, %d, rv);' % (idx, len(args)))
            if ret == 'void':
                w('    (void)r; return;')
            elif ret in ('u32', 'u64'):
                w('    return (%s)r;' % ret)
            else:
                w('    double d; memcpy(&d, &r, 8); return (%s)d;' % ret)
        w('  }')
        w('  JSContext *c = h->ctx;')
        if args:
            w('  JSValue av[%d] = {%s};' % (len(args), ', '.join(to_js(t, 'a%d' % i) for i, t in enumerate(args))))
        else:
            w('  JSValue *av = NULL;')
        call = 'h, %d, %d, av' % (idx, len(args))
        if ret == 'void':
            w('  (void)wine_call_import_u32(%s);' % call)
        elif ret == 'u32':
            w('  return wine_call_import_u32(%s);' % call)
        elif ret in ('f32', 'f64'):
            w('  return (%s)wine_call_import_f64(%s);' % (ret, call))
        else:
            w('  return wine_call_import_u64(%s);' % call)
        w('}')
    w('')
    for ret, cname, name, args in exports:
        w('static JSValue x_%s(JSContext *c, JSValueConst self, int argc, JSValueConst *v) {' % cname)
        w('  (void)self;')
        for i, t in enumerate(args):
            w('  %s a%d = %s;' % (t, i, from_js(t, i)))
        w('  if (wine_arg_error(c)) return JS_EXCEPTION;')
        callargs = ''.join(', a%d' % i for i in range(len(args)))
        if name == 'run':
            # Runs guest code: one guest thread at a time under WINE_SERIAL.
            w('  WINE_GUARD(c, wine_serial_enter(); %s(wine_g_wa%s); wine_serial_leave());' % (cname, callargs))
            w('  return JS_UNDEFINED;')
        elif ret == 'void':
            w('  WINE_GUARD(c, %s(wine_g_wa%s));' % (cname, callargs))
            w('  return JS_UNDEFINED;')
        else:
            w('  %s r = 0;' % ret)
            w('  WINE_GUARD(c, r = %s(wine_g_wa%s));' % (cname, callargs))
            w('  return %s;' % to_js(ret, 'r'))
        w('}')
    w('')
    w('const int wine_export_count = %d;' % len(exports))
    w('const WineExport wine_exports[] = {')
    for ret, cname, name, args in exports:
        w('  {"%s", x_%s, %d},' % (name, cname, len(args)))
    w('};')
    open(out, 'w').write('\n'.join(o) + '\n')
    print('gen-bind: %d imports, %d exports -> %s' % (len(imports), len(exports), out))


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
