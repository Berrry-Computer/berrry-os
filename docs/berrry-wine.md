# berrry.wine in Berrry OS (experimental)

Branch `experimental/berrry-wine`. Goal: run Windows programs inside Berrry OS
as an ordinary app (`app.wine@full`), using berrry.wine (the `wine-assembly`
checkout: a Win32/x86 emulator written in WAT and compiled to one `.wasm`),
and later give GL/D3D programs a hardware path where the host has a GPU.

Status as of 2026-11-13: Win32 GDI programs (Solitaire with `cards.dll`,
Minesweeper, Notepad, SkiFree) and DirectDraw / Direct3D (DX5 immediate mode,
software rasterised inside the wasm) run on the Mac host runner and on an
iPad Air 5 (iOS 16.5), inside a Windows 98 style desktop. Android arm64 and
Kindle armv7 builds with the guest compile and link (opt-in, `BERRRY_WINE=1`)
but have not been run on those devices. Guest threads run as real threads
(one pthread and one wasm2c instance each on a shared memory), as the web
runs them in Workers. See "Guest threads", "Targets" and "The desktop".

## Architecture

```text
 app.wine@full (apps/tools/wine@full)      UI only: Win98 desktop, frame loop, touch/keys
        |
 lib/_wine.js                               host side of wine-assembly's import protocol
        |  (JS imports; 2290 exports)         in plain JS: PE load, window tree, GDI/DD
        |                                     surfaces -> one RGBA frame, files, input
 env.wine  (engine/wine/wine_env.c)          native: instantiate, memory as ArrayBuffer,
 env.wine.threads (engine/wine/wine_threads.c)  blit/fill, trap guard; guest threads
        |
 build/wine/wine_bind.c (generated)          per import: C body | wine_thr_* | JS call
        |                                     (on the JS thread) | wine_rpc (elsewhere)
 build/wine/wa.c  (wasm2c, ~30 MB of C)      wine-assembly.compat.wasm compiled ahead of time
        |
 wasm2c runtime + SIMDe + berrry_wasm_atomics.c (futex table for atomic.wait/notify)
```

Threads (the web's worker model, in C):

```text
  JS thread (widget render/onInput)            guest pthreads, one w2c_wa instance each
  ---------------------------------            ----------------------------------------
  _wine.js run(budget)                          thread 0 (main, own pthread when threaded)
    N.serve(ms) <------- RPC slot ------------  thread 1..15 (CreateThread)
      calls the JS import, writes the result      import kinds, from gen-bind.py:
      futex-wakes the caller                        C body   ticks, math, traces, yield
    N.status(), N.input(n), N.resume()              wine_thr_*  events, mutexes, waits,
    exports (draw, input) under the t0 lock                     CreateThread, Sleep ...
    guest.release() at the end of render            JS import   -> wine_rpc (blocks)
                                  \                 /
                       one shared linear memory (512 MB, wasm_rt_shared_memory_t)
                       sync table (web layout) + thread table, W.lock + condvar
```

- **One guest per process.** wasm2c keeps thread 0's instance in
  `wine_g_wa` (the one JS exports call), 8192 fixed pages of shared memory
  (512 MB reserved, guard-page memcheck on 64-bit hosts). Every guest thread
  gets its own `w2c_wa` on the same memory. `env.wine.destroy()` stops the
  threads and frees everything; the next `instantiate` starts fresh.
- **JS stays off the host main thread** as on every host. In the default
  threaded mode guest thread 0 runs on its own pthread; the widget's
  `render()` (on the JS thread) only serves the imports the guest threads
  post, for its slice (first frame: `bootMs`, default 300 ms; afterwards
  12 ms on VSYNC, 250 ms on INK), then composes the frame. See "Guest
  threads".
- **Gating.** `env.wine` and `env.capabilities.wine = true` exist only in a
  runner linked with the guest. The hook is `BerrryHost.install_env`; the
  Kindle/Mac host (`engine/hosts/kindle.c`) calls a weak
  `berrry_wine_install`, which is a no-op unless `engine/wine/wine_env.c` is
  linked. No `#ifdef` in `engine/*.c`. Without `env.wine` the app shows
  `drawUnavailable`.
- **Traps.** Every export runs under `WINE_GUARD` (`engine/wine/wine_bind.h`):
  save wasm2c's jump buffer, `sigsetjmp`, and on a trap restore it, unblock
  SIGSEGV/SIGBUS and throw a JS `InternalError`. A JS exception inside an
  import becomes a wasm trap (`wasm_rt_trap(UNREACHABLE)`) and is rethrown as
  the original exception at the export boundary.
- **Reference ownership.** The JS import functions and the memory
  `ArrayBuffer` are owned by the exports object (`__fns`, `__buffer`); C only
  borrows them. Holding them in C tripped QuickJS's `gc_obj_list` assertion
  in `JS_FreeRuntime`.
- **i64** crosses as BigInt, i32 as a signed number, f32/f64 as numbers.

### What _wine.js implements

wine-assembly's own hosts (`lib/host-imports.js`, browser and Node, ~17k
lines with the GPU code) are written against Node/DOM. `_wine.js` is a small
re-implementation (630 lines) of the subset a desktop program needs:

- PE load (`load_exe`-style exports), guest thread init, the run loop with
  yields (7 = message wait, resumed with `resume_message_wait` + `set_eip`).
- Windows and GDI surfaces composed into one 640x480 frame; DirectDraw
  primary surfaces; palettes; 1/4/8/16/24/32 bpp blits done natively
  (`env.wine.blit`).
- Files: reads from the app's data (catalog files by guest path, then by
  name, then the fonts); writes go to an in-memory overlay for the session
  (`CreateFile` with a create disposition, `WriteFile`, `SetEndOfFile`);
  the current directory is the program's own; `GetFullPathName`,
  `FindFirstFile`/`FindNextFile` over the catalog's file list and the
  overlay; CRT `_open` (read only); Win16 `_lopen`/`OpenFile`
  (`fs_create_legacy_file`, an HFILE below 0xFFFF or -1). A file over 12 MB
  (Diablo's 50 MB `spawn.mpq`) is not read whole: `WineApps.fileReader`
  hands `_wine.js` a lazy read-only view that reads 256 KB blocks through
  `env.fs.readBytes(path, offset, length)` and keeps the last 24 (the web
  streams the same file with HTTP ranges). `readBytes` without a range still
  refuses files over 16 MB; a write to a lazy file fails with
  `ERROR_ACCESS_DENIED`.
- `.ini` reads answer the default (`ini_read_result`); no registry.
- Program DLLs (`loadStaticDlls`): every non-system import of the exe that
  exists next to it (`CARDS.DLL`) is loaded with `load_dll`, its imports
  bound and the exe's IAT patched, then `DllMain(PROCESS_ATTACH)` runs
  through `callGuest`. Skipped for a Win16 task (below), whose modules the
  NE loader stages instead.
- Win16 (NE) programs, ported from wine-assembly's `ne-lifecycle` and
  `loadWin16Dlls`: when `load_pe` finds an NE header (`is_win16`), every
  module the exe references that the catalog ships (`win16Modules`, e.g.
  Rodent's Revenge's `FIELD100`, `WEPUTIL`, plus `VBRUN100.DLL` and
  `CARDS.DLL`) is staged into a dynamic module slot (13 on, 24 slots) with
  `load_ne_dll` from `win16_dll_staging`, its `LibMain` queued
  (`win16_queue_dll_init`) and started with `win16_begin_dll_inits`; a module
  the guest asks for later comes through the `win16_stage_module` import (JS,
  over RPC from a guest thread, as `gen-bind.py` classifies it). System
  modules (KERNEL, USER, GDI, ...) and the emulated ones (DDEML, WIN87EM, VER,
  TOOLHELP, AVIFILE, MSVIDEO, DISPLAY, LZEXPAND) are the guest's own and never
  staged. The window imports VB1 relies on answer as the web host does:
  `GetWindowRect` of a child is in screen coordinates, `GetWindowText`,
  `GetWindow` (z-ordered siblings, `GW_CHILD`), `PostMessage` to another
  window, window class names for the built-in classes 0x80-0x85.
- The virtual LAN: `net_link_open` / `net_frame_send` answer 1 and
  `net_frame_peek` 0 (a link with nobody on it), as the web's default. A 0
  from `net_link_open` means "park and retry" to the guest, so Moorhuhn's
  first `socket()` used to spin there forever.
- Menus are drawn by the guest (WAT `menu_load` / `menu_paint_bar` /
  `menu_paint_dropdown`); the host composes the bar into each window and the
  open dropdown from the overlay surface.
- The pointer model is the web host's (`renderer-input.js`): open menu,
  caption buttons (`nc_sysbutton_*`), caption drag (`host_move_commit`),
  menu bar, dialogs (`dialog_route_mouse_screen`), comboboxes, then
  `WM_NCHITTEST` + button messages to the deepest enabled child, with
  capture, coalesced moves and double-click folding (500 ms, 4 px).
  `pointerDown/Move/Up(x, y, button)` take guest-screen coordinates.
- Keys as VK codes + character (`key`), or `typeChar` for WM_CHAR only.
- Everything else is a stub returning 0, logged once per name.

## Runtime choice: wasm2c

| Runtime | Ran? | Notes |
| --- | --- | --- |
| **wasm2c (wabt 1.0.37), AOT to C, linked into the QuickJS runner** | **yes, chosen** | Needs the no-tail-call build and two wabt patches (atomic wait/notify, SIMD on shared memory). Same C on Android, iOS (no JIT allowed) and Kindle |
| V8 (Node 24) | yes, reference | Not embeddable in our hosts (no V8 on iOS, size); `tools/wine/node-host.js` |
| WAMR | no | Cloned, not built in this experiment |
| wasm3 | no | No SIMD, no tail calls: cannot load wine-assembly |
| iwasm 1.2.3 (Homebrew) | no | Too old for the proposals the module uses |
| QuickJS | n/a | Has no wasm engine |

Why wasm2c: iOS forbids JIT, so the only fast option there is AOT; wasm2c's
output is portable C that every host toolchain already builds (NDK clang,
Xcode, the Kindle armv7 cross compiler), and calls between the guest and
QuickJS are direct C calls.

### Benchmark

TUNNEL.EXE (DirectX 5 SDK sample, D3D immediate mode, software rasteriser in
the guest), ~6 s of guest time, Mac (Apple Silicon), same
`wine-assembly.compat.wasm` for every row. "blocks/s" is wine-assembly's own
counter (translated x86 basic blocks executed per second of guest run time).

| Runtime / build | run 1 | run 2 | vs V8 |
| --- | --- | --- | --- |
| V8 (Node), `tools/wine/node-host.js` | 379k | 380k | 1.00 |
| wasm2c -O2, guard pages (default) | 381k | 398k | 1.03 |
| wasm2c -O1, guard pages | 405k | 379k | 1.03 |
| wasm2c -O3, guard pages | 387k | 389k | 1.02 |
| wasm2c -O2, explicit bounds checks | 367k | 364k | 0.96 |

(blocks/s; the counter advances in 20000-block batches, so ~5% is noise. An
earlier run on the previous wine-assembly build gave V8 401k vs wasm2c -O2
434k.) The guest's own fps counter agrees: TUNNEL reports 77-86 fps,
FLIP3DTL 430-475 fps in its 640x480 window.

Notes:

- wasm2c at -O2 with guard pages runs about as fast as V8's optimising tier
  on the same module.
- `WASM_RT_MEMCHECK_BOUNDS_CHECK` (explicit bounds checks) is what a 32-bit
  host has: the Kindle is armv7 and cannot reserve the 8 GB guard region. The
  cost of that is the bounds row: about 5-8%.
- -O1 and -O3 are no better than -O2; -O1 compiles fastest, which may matter
  for 30 MB of C on smaller build machines.
- The tail-call build (`wine-assembly.wasm`) could not be compared: wasm2c
  1.0.37 emits import fallbacks for `return_call` that do not compile, and
  under Node the tail-call build behaved anomalously (the guest clock read
  ~1000 s after a 6 s run), so it was set aside.
- Build cost: `wa.c` is ~30 MB; clang -O2 takes ~41 s on the Mac, one
  object of ~6 MB.

### wasm2c workarounds (all in `tools/wine/`)

1. `patches/wabt-atomic-wait.patch`: stock wasm2c aborts on
   `memory.atomic.wait32/64` / `notify`. The patch emits calls to
   `berrry_wasm_atomic_*` (`engine/wine/berrry_wasm_atomics.h`), real waits
   on a futex table keyed by address (`berrry_wasm_atomics.c`: 64 buckets,
   a mutex + condvar each). `tools/wine/test-futex.sh` tests it
   (not-equal, timeouts, notify counts, 48 waiters, a 20000-round
   ping-pong).
2. `patches/wabt-shared-simd.patch`: wasm2c 1.0.37 emits v128 loads,
   stores, splats and lane ops only for unshared memory, so the output did
   not compile with the guest's shared memory. The patch adds the `_shared`
   variants (plain accesses, as wasm2c does for scalar non-atomic shared
   loads). `build-wine.sh` regenerates the SIMD template from it.
   (`unshare-memory.py`, which cleared the `shared` flag instead, is gone:
   one memory has to be visible to every guest thread. Measured cost of the
   shared memory on TUNNEL: none, 377/391 vs 373/386 kblocks/s.)
3. `wasm_rt_init_thread` / `wasm_rt_free_thread` on every guest pthread
   (guard-page mode: the alternate signal stack; bounds-check mode on iOS,
   Android and Kindle: a no-op).
4. SIMDe provides the SIMD intrinsics wasm2c's v128 lowering uses.
5. `gen-bind.py` generates the binding from `wa.h` (demangling wasm2c's
   `0xHH` escapes in import/export names) and decides per import where it
   runs (see "Guest threads").

## Guest threads

wine-assembly's web host runs each guest thread in its own Worker on one
shared memory. Berrry does the same in C (`engine/wine/wine_threads.c`):

- **One instance and one pthread per guest thread**, all on the guest's one
  shared linear memory. `CreateThread` follows the web's `spawnPending`:
  instantiate a new `w2c_wa`, `init_thread` from the creator's getters, copy
  the DLL count, VLAN settings and ANSI code page, allocate and zero the
  stack (`stack_reserve` from the PE header), push the parameter and a 0
  return address, set the hwnd base (`0x10001 + 0x8000 + (slot-1)*0x800`),
  build a TIB with its TLS slots, copy the inherited globals (MMX, SMC, winver,
  x87 predecode), then start the pthread (8 MB stack) unless
  `CREATE_SUSPENDED`. Up to 15 threads besides thread 0; handles start at
  `0xE1000`, the Win32 thread id is slot + 1.
- **Sync objects in C**, in the web's table layout: events, mutexes
  (abandoned when the owner exits), semaphores, named objects (`create_event`
  bit 31 = already existed), `WaitForSingleObject` / `WaitForMultipleObjects`
  (all/any). A wait off the JS thread blocks on a condvar in 20 ms slices; on
  the JS thread it returns the park code and the run loop polls it.
- **Where each import runs** (`gen-bind.py`): thread primitives call
  `wine_thr_*`; trivial or hot imports have a C body (ticks, math, traces,
  `yield`, `cs_pump`, `has_dom`); the rest are JS. A JS import called on the
  JS thread calls QuickJS directly; called on a guest thread it packs its
  arguments into the RPC slot, rings a futex bell and blocks until the JS
  thread has served it (`env.wine.threads.serve(ms)`). **No guest thread ever
  enters QuickJS.** `log` alone is dropped on a guest thread.
- **Cross-thread `SendMessage`**: a send to a window another thread owns
  (Blobby Volley's render thread to its main window) is queued on the owner's
  inbox in C (`SendReq`) and the sender blocks until the owner delivers it at
  its next message point (yields 7, 10, 15, 17: GetMessage, PeekMessage, the
  send wait itself, a nested modal loop) and writes the result back
  (`send_step` / `send_dispatch` / `send_deliver`). A send to a window thread
  0 owns, from thread 0 on the JS side, goes through
  `env.wine.threads.sends()` in the run slice. Before this, a yield 10 send was
  never delivered: Blobby's render thread waited forever and the window stayed
  black at 1 fps.
- **uop tier**: `set_uop` is on for every program unless the catalog says
  `uop: false`, as on the web, and `CreateThread` copies the creator's
  setting to the new instance.
- **Thread 0** runs its yields in C too (`run_loop`): 7 message wait (parks
  until a message or host input), 1 handle wait, 5 LoadLibrary (asks JS to
  map the DLL), Sleep, spin yields 9/13/14/15, exit and traps. JS calls to
  thread 0's exports (drawing, input) take a sticky lock that the JS thread
  keeps until `serve()` or `guest.release()` (called at the end of every
  render and onInput), so the guest never runs while JS reads its state.

Modes:

| Mode | Thread 0 | Others | Default on | Set with |
| --- | --- | --- | --- | --- |
| threaded | own pthread | own pthreads, in parallel | 64-bit hosts | (default) |
| inline | in render(), on the JS thread | own pthreads, in parallel | - | `WINE_T0_THREAD=0` |
| serial | in render(), on the JS thread | own pthreads, one guest thread at a time (ticket lock, dropped while parked) | 32-bit ARM (Kindle) | `WINE_SERIAL=1` (`0` turns it off) |

Serial is the web's `serialSlices`: one core's worth of guest at a time,
for a single-core device or a deterministic test.

**Why thread 0 left the JS thread.** Profiling (the `importStats=1` app
param prints imports per second on the perf line) showed the TUNNEL gap was
not import cost: TUNNEL calls about 1257 `dx_trace`, 667 `get_window_rect`,
534 math and 171 `get_ticks` per second, and Solitaire 2.1M `get_ticks` per
second (those are now C). The gap was time: the app gave the guest 12 ms per
render, rendered on a 16 ms timer and the iOS display link ran at 30 Hz, so
the guest ran about 25% of wall time. On its own pthread it runs all the
time, and the JS thread only serves imports and draws.

**Design change from the brief.** The brief said "C glue, JS widget keeps
only the UI". Porting all ~300 JS imports (windows, GDI, files, DirectX) to
C would have been a second host. Instead only the thread primitives and the
hot or trivial imports are C, and everything else stays in `_wine.js`,
reached by RPC. That keeps one implementation of the Win32 host per platform
(JS) while still keeping QuickJS single-threaded. `wine_g_wa` stays as
thread 0's instance for the JS exports.

Measured (Mac host runner, TUNNEL, `kblocks/s` = guest translated blocks per
second of run time; the program's own counter in brackets):

| Build | kblocks/s | TUNNEL fps (own) |
| --- | --- | --- |
| before (unshared memory, inline) | 373 / 386 | |
| shared memory, inline | 377 / 391 | |
| threaded | 377-402 | 119 at 640x480 |

On the host runner a boot render gives the guest the whole render either
way (inline and threaded both 377-378 in back-to-back runs), so the win is
on a device, where frames are paced by the display.

On the iPad Air 5 (Debug build, bounds checks), TUNNEL in its 640x480
window: inline 21 fps shown / 17 ms renders, the program's own counter 59;
threaded 30 fps shown (the 30 Hz display link) / 16 ms, own counter 91. The
guest now runs while the app waits for the next frame. No crash reports from
the threaded build; SkiFree and the desktop run as before.

Tests: `tools/wine/test-futex.sh`; the event test in every mode
(`WINE_SERIAL=1 tools/wine/test-events.sh 1640x2360 all`): threaded 93/1,
serial 93/1 (Task Manager), against 90/4 before threads. NFS3 and NFS2 SE now create their
worker threads (six each), load their sound DLL and tracks; NFS2 SE then
stops in the Glide path (no `glide_submit` backend: `grSstWinOpen` fails and
the next Glide call traps), NFS3 on two files the demo never shipped
(`GameData\Audio\Speech\English\off03B.bnk`, picked by the random seed the
web's harness pins).

## GL / D3D path

What the guest does today:

- **DirectDraw**: surfaces live in guest memory; `_wine.js` presents the
  primary surface through `env.wine.blit`. Works.
- **Direct3D DX5 immediate mode**: the D3DIM executor in the wasm asks the
  host first (`gpu_gl_call` opcodes `0x20000`-`0x20006`: draw, fence, ready,
  flip, clear). Our host answers 0, so the guest takes its exact synchronous
  path and rasterises in software inside the wasm. TUNNEL, FLIP3DTL (textured,
  "HAL" device) and DONUT render correctly this way.
- **OpenGL** (`opengl32` calls) is encoded by the WAT side into a command
  stream in linear memory and flushed with `gpu_gl_call(0x10001, off, len)`;
  `0x10002` is the readback barrier before GDI touches a GL window. wine-
  assembly replays that stream in JS (`lib/gl-command-stream.js`,
  `gl-render-host.js`, WebGL/headless-gl). Not implemented here: our stub
  returns 0, so a GL program gets nothing on screen.
- **Glide** (`glide_submit`/`glide_batch`) and **D3D9** (`0x30000`-`0x30019`,
  shader bytecode + bridge) are the same shape. Not implemented.

Planned hardware path (not built):

```text
guest WAT encoder --(gpu_gl_call 0x10001: offset,len in linear memory)--> host
   Android/iOS: decode in C, replay on GLES 3 on the env.layers.gl thread
                (engine/layers/gles/, capability appGl), present as a layer
   Kindle/no GPU: keep answering 0 -> guest software path (D3DIM), or a CPU
                  replay of the GL stream (port of gl-software-producer.js)
   D3DIM: answer 0x20000-0x20006 from the same GLES executor (a port of
          d3dim-gpu.js) instead of rasterising in the wasm
```

The stream is binary and the opcodes are documented in
`lib/gl-command-stream.js`, so the replay belongs in C next to
`engine/layers/gles/`, not in JS. It runs on the GL thread, never on main.
Gate it behind `appGl` and keep the software answer (0) as the fallback.

No GL program was runnable to test against: the sample exes that use
`opengl32` need DLL loading (below) or are large games (Quake 3, Unreal's
OpenGlDrv.dll).

## Targets

Every target is opt-in through `BERRRY_WINE=1`. Without it each build is the
same as before: the host keeps a weak no-op `berrry_wine_install`, `env.wine`
is absent and the launcher hides the Windows tile. All device builds use
**explicit bounds checks** (`WASM_RT_MEMCHECK_BOUNDS_CHECK=1`), which also
switches wasm2c to stack-depth counting. That way no process-wide SIGSEGV
handler competes with ART (Android) or the crash reporter (iOS), and no 8 GB
guard region is needed (iOS caps the address space, and the Kindle is
32-bit). The cost is about 5-8% (benchmark above). All three were built from
the same guest (a local build, sha256 `196667d2...`; the lock now pins site v695, see "Pinned guest").

| Target | Built | Artifact | Size without / with wine | Run |
| --- | --- | --- | --- | --- |
| Mac host runner | yes | `tools/kindle/artifacts/berrry-js-runner-host-wine` | guard pages, -O2 | yes: render sweep, `test-android-host.sh` |
| Android arm64 | yes | `build/libs/arm64-v8a/libvibe.so`, `build/vibe-os.apk` | .so 2.13 MB / 10.25 MB; APK 1.22 MB / 4.04 MB | no (not installed) |
| Android loader APK | yes | `build/vibe-os-loader.apk` | 248 KB both (it carries only the loader; the guest is in the pushed `libvibe_real.so`) | no |
| iOS iphoneos (Debug) | yes | `build/ios/Build/Products/Debug-iphoneos/Berrry.app`, `build/wine/ios-iphoneos/libberrry_wine.a` (9.8 MB) | `Berrry.debug.dylib` 3.54 MB / 11.40 MB; .app 417 MB / 424 MB | yes: iPad Air 5, iOS 16.5 (the 512 MB reservation is accepted) |
| Kindle armhf | yes | `tools/kindle/artifacts/berrry-js-runner-wine` (static, stripped) | 1.44 MB / 9.15 MB | no (not copied) |

How each one is built:

- **Android.** `make apk BERRRY_WINE=1` (or `make ndk` / `loader-apk`). The
  Makefile runs `tools/wine/build-wine.sh` with `WINE_GEN_ONLY=1`, and
  `app/jni/Android.mk` compiles the generated C as the `berrry_wine` static
  library. It is linked with `LOCAL_WHOLE_STATIC_LIBRARIES`; a normal static
  link would keep the weak no-op and drop the guest. For the loader flow,
  push the BERRRY_WINE `libvibe.so` as `libvibe_real.so` as usual.
  `HARNESS_WINE=1 bash scripts/test-android-host.sh` links the same
  bounds-check guest into the Mac harness: 22/22 pass, the same as without it.
- **iOS.** `BERRRY_WINE=1 scripts/build-ios.sh iphoneos -allowProvisioningUpdates`.
  `tools/wine/build-wine-ios.sh` builds `libberrry_wine.a` with
  `xcrun clang -target arm64-apple-ios16.0`. `build-ios.sh` passes
  `BERRRY_WINE_LDFLAGS=-force_load <lib>`, which `project.yml` appends to
  `OTHER_LDFLAGS` (empty by default). The guest is a prebuilt library rather
  than an Xcode source, because 30 MB of C would recompile on every clean
  build. `engine/wine/` stays excluded from the app's sources.
  `Runtime.m`'s `install_env` (`berrry_ios_install_services`) calls the hook.
  The guest runs inside widget `render()`, so it is on the JS thread, never
  on main.
- **Kindle.** `BERRRY_WINE=1 tools/kindle/build-berrry-js-runner.sh kindle`
  cross-compiles the guest with
  `zig cc -target arm-linux-musleabihf -mcpu=cortex_a53` into
  `build/wine/kindle/` (`wa.o` is 48 MB unstripped, about a minute to
  compile), then links `berrry-js-runner-wine`. It needs
  `-U__ARM_FEATURE_CRYPTO`: with crypto on, SIMDe uses `poly128_t`, which
  32-bit `arm_neon.h` lacks. The 30 MB of C is not too big to build, and the
  stripped binary adds 7.7 MB.

First things to check on hardware:

- **Kindle.** Serial mode by default (`WINE_SERIAL`, one guest thread at a
  time). The guest reserves 512 MB of linear memory (8192 pages,
  touched lazily) inside a 3 GB 32-bit address space on a device with
  512 MB of RAM. If that `mmap` fails, lower the import's page count in
  `wine_env.c`, or have wine-assembly declare a smaller maximum.
- **iOS.** Done: the 512 MB reservation is accepted on an iPad Air 5
  without the extended-virtual-addressing entitlement.
- **Android.** Check that the guest's time slice per frame (12 ms on VSYNC,
  250 ms on INK) is still right on the device's CPU.

## The desktop

`app.wine@full` opens a Windows 98 style desktop, like the web version:

- Teal desktop with the web desktop's programs, in its order: the 46 of
  site v695's `DESKTOP_APPS` (see "Catalog" below), each with the web's PNG
  icon (fetched once into `wine/icons/<id>.png`; the web's emoji until then,
  or offline). A tap opens the program: one that cannot run here says why
  in a message box; one not on the device yet is downloaded first (asking
  before anything over 4 MB, with a progress box and Cancel); a cached one
  starts at once, also offline.
- Taskbar: Start (the downloaded catalog programs and every staged .exe
  in `vibe/data/wine/`, plus Shut Down, which leaves the app), the running
  program's button (a tap minimises / restores it, a hold opens Restore /
  Minimize / Close), a keyboard toggle (shows the
  soft keyboard), `R` (the next tap is a right click) and the clock (a tap
  toggles fps / frame ms; `stats=1` turns it on and logs it every 2 s).
- Windows are composed at the guest's own positions at an integer zoom
  (`floor(min(w/640, h/520))`: 2x on the iPad, a 820x1180 guest desktop).
  The guest desktop size follows the screen. Captioned windows are moved
  once to fit on screen, right of the icon column. A full-screen DirectDraw
  window is fitted to the screen instead, and so is the window that holds
  DirectDraw exclusive mode (`get_dx_exclusive_hwnd`) wherever it sits:
  Moorhuhn's 640x480 window is at 80,0 on the wide guest desktop and was
  drawn over the icons.
- Phone-sized screens (under 640x520 logical) follow the web single-app
  rule: the program alone, fitted to the width under a Back header with
  `Kbd` / `Right` actions.
- One program at a time (one guest per process). Launching another closes
  the first. The program closes the Win98 ways: its close box, File > Exit,
  Alt+F4 and the taskbar's Close all send it `WM_SYSCOMMAND SC_CLOSE` on its
  own pump, so it can still ask to save; one that has not gone 5 s after a
  taskbar Close is ended ("<name> did not close; ended it"). Minimise and
  maximise go through the guest's own `DefWindowProc` (`sys_command`); a
  minimised program waits on its taskbar button (phone: a Restore button).
  The program ending (ExitProcess, or its last window destroyed) brings the
  desktop back. Back / Escape closes a message box, the Start menu, then the
  program, then leaves the app.
- Touch maps to the mouse: press = button down at the finger, drag = moves
  with the button held, release = up, two quick taps = double click, a
  hold = right click. A tap whose finger wobbled past the tap slop arrives
  as a drag and is still a click where it started (the close box used to
  miss those). While a finger holds the button the view does not refit.
  Hardware keys and the soft keyboard (`kbd:` keys) go to the guest as
  WM_KEYDOWN / WM_CHAR (F1-F12, arrows, Enter, Backspace, Tab included).
- Deep link: `berrry://app.wine@full?app=sol&stats=1` opens a catalog
  program (downloading it first if needed), `exe=SOL.EXE` a staged one
  (`link-params` lists `app`, `exe` and `stats`; params are opt-in per app).

## Catalog

`lib/_wine_catalog.js` is generated by `tools/wine/gen-catalog.js` from the
pinned site version (`WINE_SITE_VERSION` in `tools/wine/wine-assembly.lock`,
the one source of truth): the web desktop's `DESKTOP_APPS` from that
version's `lib/apps.js`, with each program's files, sizes and DLLs, and a
`why` for those that cannot run here. It lists only files the site answered
200 for, with their true sizes (the site gzips on the wire, so a HEAD's
content-length is not the size; the generator takes the site's
`lib/app-file-sizes.generated.js`, else counts a GET). Notes the generator
cannot derive go in `tools/wine/catalog-notes.json`. For an NE exe the
generator reads the module-reference table, marks the entry `win16: true`,
lists the referenced modules the site ships next to the exe (`NAME.DLL`,
`.VBX` or `.EXE`, by HEAD; system and emulated modules skipped) as
`win16Modules`, and adds them to `files`.

Fonts: the eight bitmap `.FON` strikes plus the open TrueType faces the web
mounts under Win98 names (`fonts/substitutions.json`: `TIMESBD.TTF` is
Liberation Serif Bold), taken from `fonts/subset/`, the CP1252 subsets the
browser loads (the full `fonts/liberation/` files are not published). A
missing face does not fail: the guest measures another font, and a dialog
sized in its base units comes out the wrong size. Diablo's menu dialog did
(576x507 instead of 640x480), and its fire logo, blitted at the art's own
pitch into a narrower window, turned into horizontal streaks.

`lib/_wine_apps.js` fetches a program on first open, one file at a time with
`env.http(..., {binary: true})`, checks each size, joins files the site split
into `.partNNN` pieces, and writes `wine/apps/<id>/.installed` (the site
version) last; fonts land in `wine/fonts/`, icons in `wine/icons/`. Offline,
the error box says so (`netErrorText`); a cached program runs offline. The
guest's file reads go through `WineApps.fileReader`: full guest path, then
the name alone, then the fonts. DLLs a program brings load at boot as the
web does; `LoadLibrary` (yield 5) maps a cached DLL and its dependencies at
run time, and `FreeLibrary` is answered in place.

`tools/wine/fetch-apps.js` fills a data root the same way (default
`build/wine/data`, programs under `--max-mb 30`) for host tests.

Site v695: 46 programs. On the host runner (`test-events.sh`, catalog
scenario):

| Result | Programs |
| --- | --- |
| run and close cleanly | Notepad, Calculator, Paint, Regedit, Sound Recorder, FreeCell, Solitaire, Cruel, Golf, Pegged, Snake, Taipei, TicTactics, Reversi, Minesweeper, SkiFree, Spider, Pipe Dream, Crossword |
| run, close only by the 5 s end | Pinball, Marbles, Blackjack, Blobby Volley, Moorhuhn, SimCity 2000 demo, Winamp (setup dialog), Funtris, Peaks, Pyramid, Four Stones (About box first), Bricks, DX-Ball, NFS2 SE (needs DirectX 5 box) |
| fail | Task Manager (trap) |
| start their threads, then stop | NFS2 SE (missing Glide backend), NFS3 (files the demo lacks); see "Guest threads" |
| blocked, with the reason in a box | screensavers (need the web's WAT module), Quake 3 demo (files not published) |
| Win16, in the `games` scenario | Rodent's Revenge (board, F2 new game, arrow keys push blocks); JezzBall is in the catalog (`WEP4UTIL`, `CARDS`) but not driven by a test |
| not fetched by the test (> 30 MB or asked first) | StarCraft, Diablo, Heroes 2, RollerCoaster Tycoon, Quake 2 demo, Half-Life Uplink |

The event test (`tools/wine/test-events.sh [WxH] [scenarios]`, runner
`dev/winetest@full`) drives Solitaire drags, Minesweeper click and flag,
Notepad typing / menu / close, SkiFree keys, launch-and-close of every
staged exe, the catalog pass above and a `games` pass (Blobby Volley
paints, Moorhuhn's title fills the view, Rodent's Revenge lays out its board
and moves on arrow keys after F2, Diablo shareware reaches its main menu;
each skipped as a pass when not fetched). On a phone-sized screen it closes
with Alt+F4 and then Back (no taskbar). Last runs at 1640x2360: threaded
98 pass / 1 fail (Task Manager) with the games; before them threaded
93 / 1, `WINE_SERIAL=1` 93 / 1 (the same). Before guest threads: 90 / 4
(WordPad, Task Manager, NFS3, `BELLHOP.EXE`).

## What works

Mac host runner (`render-wine.sh`, `--hit-seq` taps) and the iPad Air 5
(iOS 16.5, Debug build, wasm2c -O2 with bounds checks). iPad numbers are
`[wine] perf` lines with `stats=1`: fps = guest frames that changed per
second, frame ms = the whole widget render (guest slice + compose + draw).
The iOS display link runs at 30 Hz, so 30 is the ceiling.

| Program | Result | iPad fps / frame ms |
| --- | --- | --- |
| Solitaire (`SOL.EXE` + `CARDS.DLL`) | deals, menus, drag cards, double click | idle 0 / 3.6 |
| Minesweeper (`WINMINE.EXE`) | menus (Expert resizes), cells, caption drag, close | idle 0 / 1.7 |
| Notepad (`NOTEPAD.EXE`) | typing, Enter, menus | idle 0 / 2.4 |
| SkiFree (`SKI32.EXE`) | runs, F2 restarts | 25 / 7.7 |
| TUNNEL (D3D IM, DX5) | runs, menu bar | 30 / 16 threaded (program's own counter 91); inline before: 21 / 17 (own 59) |
| FLIP3DTL (D3D IM, textured cube) | runs | 26-29 / 15.5 |
| DONUT (DirectDraw sprites) | runs, full screen | 28-30 / 8 |
| DDEX1, DDEX3 (DirectDraw flip samples) | run, full screen | 2 / 4.5 (they flip twice a second) |

Before the slice fix TUNNEL showed 10 fps (70 ms renders) and FLIP3DTL 15.
Screenshots of a host run are in `build/wine/review/` (git-ignored;
re-create with `tools/wine/render-wine.sh`, e.g.
`WINE_TAG=-launch tools/wine/render-wine.sh NONE.EXE 300 1640x2360 --hit-seq '80,80;'`
taps the Solitaire icon on an empty desktop).

## What's missing

- **Task Manager** traps (`unreachable`) right after creating its window.
  (WordPad, which stopped after its frame, now opens and closes.)
- **Glide** (`glide_submit`) has no backend: NFS2 SE stops there.
- **Stubs Moorhuhn calls**: an anonymous named `CreateFileMapping`
  (`fs_create_file_mapping_result`), `DuplicateHandle`, `process_ctl(11)`.
- **One program at a time**: no overlapping programs from two exes.
- **Catalog extras the web applies at boot**: `args` (command line),
  `startupRegistry` / `startupIni` seeding (`setup` in the catalog) and
  `workingDirectory` beyond resolving relative paths are not applied yet.
- **No tap injection on iOS**, so desktop taps, menus and keys were tested on
  the Mac host runner and in the V8 reference host, and the iPad runs were
  opened by deep link.
- **GL/Glide/D3D9 replay** (above). D3DIM offload to the GPU.
- **Writes** last only for the session (in memory); no registry; `.ini`
  reads give defaults.
- **Audio** (`beep_*`, waveOut, DirectSound) are stubs.
- **Guest threads**: done (above). Not yet: thread priorities as scheduling
  hints; `SuspendThread` of a running thread takes effect at its next run
  slice boundary, not mid-slice.
- **Device runs**: the iPad runs (above). Android and Kindle builds link but
  have not been run on hardware (see "Targets" for what to check first).
- **Hot reload**: a JS reload drops `_wine.js` state but the native instance
  lives on; the app re-instantiates (destroying the old one) on next boot. A
  guest does not survive a reload.
- **One guest per process** (wasm2c globals). Fine for one app on screen.
- **Input**: right click only through the taskbar `R` toggle; no hover
  without a pressed finger; keys only through the VK map in the app.
- **WAMR** was not built: comparing an interpreter/fast-JIT for the Kindle,
  where AOT C at 30 MB may be too big, is still open.

## Build and run

```sh
# once: the QuickJS tree the glue compiles against
sh tools/kindle/build-berrry-js-runner.sh host
# runner with the guest -> tools/kindle/artifacts/berrry-js-runner-host-wine
BERRRY_WINE=1 sh tools/kindle/build-berrry-js-runner.sh host
# data dir: fonts + programs (dx-sdk samples bring their .ppm/.bmp textures)
python3 tools/wine/stage-data.py /path/to/wine-assembly build/wine/data \
  /path/to/SKI32.EXE /path/to/wine-assembly/binaries/dx-sdk/bin
# render one exe (PNG + log under build/wine/review/)
tools/wine/render-wine.sh SKI32.EXE 2500 600x800
tools/wine/render-wine.sh WINMINE.EXE 2000 600x800 --tap 132,410 --after-ms 600
# V8 reference run of the same .wasm and host protocol
node tools/wine/node-host.js --wasm /path/to/wine-assembly.compat.wasm \
  --exe SKI32.EXE --seconds 3 --png out.png
```

Device builds (build only; install as usual):

```sh
make apk loader-apk BERRRY_WINE=1                      # Android
BERRRY_WINE=1 scripts/build-ios.sh iphoneos -allowProvisioningUpdates
BERRRY_WINE=1 tools/kindle/build-berrry-js-runner.sh kindle
```

On the iPad (data goes to the app's `Documents/data/wine/`, including
`icons/`; never uninstall the app, it holds user data):

```sh
BERRRY_WINE=1 scripts/build-ios.sh iphoneos -allowProvisioningUpdates
ios-deploy --id <ipad> --bundle build/ios/Build/Products/Debug-iphoneos/Berrry.app --justlaunch
ios-deploy --id <ipad> --bundle_id com.berrry.os --upload SOL.EXE --to /Documents/data/wine/SOL.EXE
# attached (not --detach) so the [wine] log lines come back on stdout
idevicedebug -u <ipad> -e BERRRY_BUNDLED_WIDGETS=1 -e BERRRY_TEST_RUN=1 \
  -e 'BERRRY_TEST_OPEN=berrry://app.wine@full?exe=TUNNEL.EXE&stats=1' run com.berrry.os
```

### Pinned guest

Every target compiles the same module, named in `tools/wine/wine-assembly.lock`:
a berrry.app version URL (`wine-assembly-v<N>.dev.berrry.app`, which serves
version N's files after later deploys too; berrry-server
`src/subdomain-handler.js`) and its sha256. `build-wine.sh` downloads it once
into `build/wine/cache/<sha256>.wasm`, refuses a file whose sha256 differs, and
rebuilds `wa.c` whenever the guest's sha256 changes (`build/wine/wa.c.sha256`),
not only when it is newer. Now: site v695 (build `f6f249389+`, 2026-11-13).
To move, put another version's URL and sha256 in the lock
(`curl -sI <url>` shows it as the etag), rebuild and rerun the programs.
`WINE_WASM=/path/to/x.compat.wasm` builds a local wine-assembly build instead;
the wine-assembly checkout is still where `stage-data.py` gets fonts, icons
and programs. `build-wine.sh` writes `wa.c`/`wa.h` atomically, and the glue
objects depend on `wa.h`, because `sizeof(w2c_wa)` changes with the module.

Variant knobs for `tools/wine/build-wine.sh`: `WINE_OPT` (-O2), `WINE_CFLAGS`
(e.g. `-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1`), `WINE_OBJ_DIR` (keeps variant
objects apart), `BERRRY_WINE_SUFFIX` (runner name suffix);
`render-wine.sh` takes `WINE_RUNNER`, `WINE_TAG`, `WINE_DATA`.

Tools needed: cmake + ninja (wabt), python3, clang; per target the NDK, Xcode +
xcodegen, zig (Kindle). Nothing is installed
globally; wabt and SIMDe are cloned into `build/third_party/`.
