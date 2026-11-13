# berrry.wine in Berrry OS (experimental)

Branch `experimental/berrry-wine`. Goal: run Windows programs inside Berrry OS
as an ordinary app (`app.wine@full`), using berrry.wine (the `wine-assembly`
checkout: a Win32/x86 emulator written in WAT and compiled to one `.wasm`),
and later give GL/D3D programs a hardware path where the host has a GPU.

Status as of 2026-11-12: Mac host runner only. Win32 GDI programs and
DirectDraw / Direct3D (DX5 immediate mode, software rasterised inside the
wasm) run and draw. Nothing has been built for or run on a device.

## Architecture

```text
 app.wine@full (apps/tools/wine@full)      UI: exe picker, frame loop, touch/keys -> guest
        |
 lib/_wine.js                               host side of wine-assembly's import protocol
        |  (293 imports as JS functions;      in plain JS: PE load, window tree, GDI/DD
        |   2290 exports as JS functions)     surfaces -> one 640x480 RGBA frame, files,
        |                                     input queue, yield/resume loop, stubs
 env.wine  (engine/wine/wine_env.c)          native: instantiate, memory as ArrayBuffer,
        |                                     blit/fill of guest surfaces, trap guard
 build/wine/wine_bind.c (generated)          QuickJS <-> wasm2c shims, one per import/export
        |                                     (tools/wine/gen-bind.py from wa.h)
 build/wine/wa.c  (wasm2c, ~30 MB of C)      wine-assembly.compat.wasm compiled ahead of time
        |
 wasm2c runtime (wasm-rt-impl.c, guard pages) + SIMDe (SIMD lowering)
```

- **One guest per process.** wasm2c keeps one instance (`wine_g_wa`), 8192
  fixed pages (512 MB reserved, guard-page memcheck on 64-bit hosts).
  `env.wine.destroy()` frees it; the next `instantiate` creates a fresh one.
- **JS stays off the host main thread** as on every host: the guest runs
  inside the widget's `render()` on the JS thread, in bounded slices (first
  frame: `bootMs`, default 1500 ms; afterwards 25 ms per frame on VSYNC, 250 ms
  on INK), parked when the program waits in `GetMessage`/`Sleep`.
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
- Read-only files: the exe's directory and `C:\WINDOWS\FONTS` both resolve to
  `vibe/data/wine/` and `vibe/data/wine/fonts/` (`fs_*` and `fs_*_result`).
- `.ini` reads answer the default (`ini_read_result`); no registry.
- Mouse routed with the guest's own `wnd_child_from_point_deep` /
  `wnd_mouse_msg_origin_x/y`; keys as VK codes + character.
- Everything else is a stub returning 0, logged once per name.

## Runtime choice: wasm2c

| Runtime | Ran? | Notes |
| --- | --- | --- |
| **wasm2c (wabt 1.0.37), AOT to C, linked into the QuickJS runner** | **yes, chosen** | Needs the no-tail-call build, unshared memory, an atomics patch. Same C on Android, iOS (no JIT allowed) and Kindle |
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
   `memory.atomic.wait32/64` / `notify`. The patch emits calls, which
   `engine/wine/berrry_wasm_atomics.h` implements for one thread (wait
   returns "not-equal"/"timed-out", notify wakes 0).
2. `unshare-memory.py`: clears the `shared` flag on the imported memory;
   wasm2c has no shared v128 loads/stores, and one native thread needs no
   SharedArrayBuffer.
3. SIMDe provides the SIMD intrinsics wasm2c's v128 lowering uses.
4. `gen-bind.py` generates the QuickJS binding from `wa.h` (demangling
   wasm2c's `0xHH` escapes in import/export names).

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

## What works

All on the Mac host runner, `BERRRY_WINE=1` build. Screenshots are in
`build/wine/review/` (git-ignored; re-create with `tools/wine/render-wine.sh`).

| Program | Result | Screenshot |
| --- | --- | --- |
| SkiFree (`SKI32.EXE`) | runs, skier + stats window | `SKI32.EXE-600x800.png`, `SKI32.EXE-1236x1648.png` |
| Minesweeper (`WINMINE.EXE`) | runs, a tap opens cells | `WINMINE.EXE-600x800.png`, `WINMINE.EXE-600x800-tap.png` |
| Notepad (`NOTEPAD.EXE`) | runs, edit control + caret | `NOTEPAD.EXE-600x800.png`, `NOTEPAD.EXE-1084x2412.png` |
| DDEX1 (DirectDraw sample) | runs, front buffer text | `DDEX1.EXE-600x800.png` |
| DONUT (DirectDraw sprites) | runs, matches the wine-assembly reference frame | `DONUT.EXE-600x800.png` |
| TUNNEL (D3D IM, DX5) | runs, ~86 fps reported by the program | `TUNNEL.EXE-600x800.png` |
| FLIP3DTL (D3D IM, textured cube, "HAL") | runs, ~430 fps reported | `FLIP3DTL.EXE-600x800.png` |
| Solitaire (`SOL.EXE`) | fails: `unimplemented API cdtInit` | `SOL.EXE-600x800.png` |

## What's missing

- **DLL loading.** `has_dll_file` / `load_library` (yield 5) is not
  implemented, so anything that imports a non-system DLL fails (Solitaire
  needs `cards.dll`). Next thing to do.
- **Menu bars** draw empty: wine-assembly draws menus on the host side.
- **GL/Glide/D3D9 replay** (above). D3DIM offload to the GPU.
- **Writes**: files are read-only; no registry; `.ini` reads give defaults.
- **Audio** (`beep_*`, waveOut, DirectSound) are stubs.
- **Guest threads**: one guest thread; programs that create threads and wait
  on them stall.
- **Android / iOS / Kindle builds**: only the Mac host runner links the guest.
  Android needs `wa.c` in `Android.mk` (behind a build flag; ~6 MB of code),
  iOS a target that compiles it (`engine/wine/` is excluded from the app for
  now), the Kindle the bounds-check build (32-bit).
- **Hot reload**: a JS reload drops `_wine.js` state but the native instance
  lives on; the app re-instantiates (destroying the old one) on next boot. A
  guest does not survive a reload.
- **One guest per process** (wasm2c globals). Fine for one app on screen.
- **Input**: no right-click, no hover (taps send move/down/up), keys only
  through the VK map in the app.
- **Launcher**: `app.wine@full` is not on the home screen yet; add it with
  `requires: ['wine']` when a device build exists.
- **WAMR** was not built: comparing an interpreter/fast-JIT for the Kindle,
  where AOT C at 30 MB may be too big, is still open.

## Build and run

```sh
# once: the QuickJS tree the glue compiles against
sh tools/kindle/build-berrry-js-runner.sh host
# runner with the guest -> tools/kindle/artifacts/berrry-js-runner-host-wine
BERRRY_WINE=1 WINE_ASSEMBLY=/path/to/wine-assembly \
  sh tools/kindle/build-berrry-js-runner.sh host
# data dir: fonts + programs (dx-sdk samples bring their .ppm/.bmp textures)
python3 tools/wine/stage-data.py /path/to/wine-assembly build/wine/data \
  /path/to/SKI32.EXE /path/to/wine-assembly/binaries/dx-sdk/bin
# render one exe (PNG + log under build/wine/review/)
tools/wine/render-wine.sh SKI32.EXE 2500 600x800
tools/wine/render-wine.sh WINMINE.EXE 2000 600x800 --tap 110,230 --after-ms 600
# V8 reference run of the same .wasm and host protocol
node tools/wine/node-host.js --wasm /path/to/wine-assembly.compat.wasm \
  --exe SKI32.EXE --seconds 3 --png out.png
```

Variant knobs for `tools/wine/build-wine.sh`: `WINE_OPT` (-O2), `WINE_CFLAGS`
(e.g. `-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1`), `WINE_OBJ_DIR` (keeps variant
objects apart), `BERRRY_WINE_SUFFIX` (runner name suffix);
`render-wine.sh` takes `WINE_RUNNER`, `WINE_TAG`, `WINE_DATA`.

Tools needed: cmake + ninja (wabt), python3, clang. Nothing is installed
globally; wabt and SIMDe are cloned into `build/third_party/`.
