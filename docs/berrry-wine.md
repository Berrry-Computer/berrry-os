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
  12 ms on VSYNC, 250 ms on INK; 24 ms for 5 s after a playing sound runs
  dry, which Winamp's MP3 on the A142 needs; 24 ms on every sound made
  Moorhuhn's iPad frames 32 ms and its crosshair trail the finger), then
  composes the frame. See "Guest threads".
- **Gating.** `env.wine` and `env.capabilities.wine = true` exist only in a
  runner linked with the guest. The hook is `BerrryHost.install_env`; the
  Kindle/Mac host (`hosts/kindle/kindle.c`) calls a weak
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
  (`CreateFile` with a create disposition, `WriteFile`, `SetEndOfFile`),
  except the catalog's `persistFiles` globs (the web's
  `lib/vfs-persistence.js`): those are written to
  `wine/apps/<id>/saved/<drive>/<path>` within 2 s, on close/flush and when
  the program stops, and shadow the shipped file on the next run (Diablo's
  `C:\SPAWN_0.SV`). The rest of the web's `fs_*` imports live in
  `lib/_wine_fs.js` with its return values and error codes: attributes,
  delete/move/copy, create/remove directory, temp path and names,
  `SearchPath`, short names, `DuplicateHandle`, `LockFile`, flush, file
  information and times, CRT descriptor query/adopt, `SHFileOperation`, and
  change notifications (tracked, never signalled: the host has no
  `ResetEvent`). Diablo's "Unable to write to save file archive" was
  `SetFileAttributesA(C:\SPAWN_0.SV, 0)` hitting the stub's FALSE.
  The current directory is the program's own; `GetFullPathName`,
  `FindFirstFile`/`FindNextFile` over the catalog's file list and the
  overlay; CRT `_open` (read only); Win16 `_lopen`/`OpenFile`
  (`fs_create_legacy_file`, an HFILE below 0xFFFF or -1). A file over 12 MB
  (Diablo's 50 MB `spawn.mpq`) is not read whole: `WineApps.fileReader`
  hands `_wine.js` a lazy read-only view that reads 256 KB blocks through
  `env.fs.readBytes(path, offset, length)` and keeps the last 24 (the web
  streams the same file with HTTP ranges). `readBytes` without a range still
  refuses files over 16 MB; a write to a lazy file fails with
  `ERROR_ACCESS_DENIED`.
- File mappings (`CreateFileMapping` / `OpenFileMapping` / `MapViewOfFile` /
  `UnmapViewOfFile` / `FlushViewOfFile`), the copy path of the web's
  `lib/filesystem.js`: a view is `guest_map_alloc`'d and filled from the file
  or a pagefile section; a writable view is copied back on flush/unmap; a
  named section is found again by name. RollerCoaster Tycoon maps its
  scenarios this way. Positional `ReadFile` (`fs_read_file_at`) and
  `SetCurrentDirectory` (to any directory the file list knows) too.
- Registry (`lib/_wine_registry.js`, the web's `lib/storage.js` reg_*
  imports): starts from the web's default keys
  (`lib/_wine_registry_seed.js`, generated by `tools/wine/gen-registry-seed.js`;
  RCT finds its install `Path` there), then the catalog's manifest registry
  and `startupRegistry`; what the program writes is saved per app to
  `wine/apps/<id>/registry.json` (seed keys nobody changed are left out).
  Heroes II needs it (it opened a 0x0 window without its settings). The
  file's `@host` member is not a key: `{midi: 1}` says the host that saved it
  had a MIDI device (see Audio, "MIDI", for why).
- Process setup from the catalog: `args` (`set_extra_cmdline`),
  `colorDepth` 8 (`set_desktop_color_depth`, SimCity 2000's "256 colors"),
  `environment` (`set_process_environment_a`).
- Ordinal imports (`resolve_ordinal`): the web's `ORDINAL_MAP` mapped to this
  guest's API ids (`lib/_wine_ordinals.js`, `tools/wine/gen-ordinals.js`);
  -1 for the rest, as the web.
- Compat byte patches (`lib/_wine_compat.js`, `tools/wine/gen-compat.js`
  from the web's `EXE_PATCHES`), written after `load_pe` only over exactly
  the bytes they expect: QuickBlackjack, RCT, and four exes not in the
  catalog. The web's thread-exit hook (Winamp's visualizer) is not ported.
- MCI: `mciSendString` / `mciSendCommand` open devices under their alias and
  succeed without playing (Half-Life's launcher stops on a failed open),
  except the sequencer, which plays MIDI files (see Audio, "MIDI").
- `.ini` files (port of the web's `lib/storage.js`): `ini_read_result`
  reads strings, ints, whole sections and the section/key lists;
  `ini_write_string` / `ini_write_section` rewrite the file in place, keeping
  other lines and a UTF-16 BOM. A bare name is `C:\WINDOWS\<name>`. Winamp
  reads its winamp.ini and skips the first-run setup dialog.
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
- Build cost: wasm2c writes `WINE_SPLIT` (default 8) files `wa_0.c ..
  wa_7.c`, compiled in parallel: ~24 s of guest compile for the Mac app
  against ~108 s as one `wa.c` (`WINE_SPLIT=1`), objects ~11.6 MB.
  `docs/wine-split-build.md`.

#### Re-run 2026-12-13 on wine-assembly e8e4bd206 (branch `wine-w2c-bench-20261213`, not on main)

The Nov table above measured blocks/s, and wine-assembly's block counter
has since changed meaning (the µop tier counts differently: TUNNEL now
reports 5-11 M blocks/s). Blocks/s cannot be compared across guest builds.
This re-run uses fixed work instead.

- **Laptop, Berrry runner, TUNNEL** (shape only: M1, load 3-4, 3 reps):
  the new `benchBlocks` param of `wine@full` runs the guest to a fixed
  block count (60 M) in the first slice and logs `[wine] bench`. User CPU, ms:

  | runner | rep 0 | rep 1 | rep 2 | median | vs O2 |
  | --- | --- | --- | --- | --- | --- |
  | wasm2c 1.0.37 -O2, guard pages | 9920 | 10510 | 10760 | 10510 | 1.00 |
  | -O2, `WASM_RT_MEMCHECK_BOUNDS_CHECK` | 13090 | 11400 | 13810 | 13090 | 1.25 |
  | -O3, guard pages | 8400 | 9480 | 10290 | 9480 | 0.90 |

  `BERRRY_GPS=null` (the null GPS executor) so the rows time the guest,
  not the GL backend. There is no V8 row: `node-host.js` has no GPS
  executor, and TUNNEL now traps without one (see below).
- **Box, x86-64, quotable**: wine-assembly's `tools/wasm-replay.js`
  replays recorded windows (exact guest work, end-hash checked) under d8,
  sm and wasm2c 1.0.42 builds of the same module. Numbers and the profile
  are in wine-assembly `docs/wasm-replay.md` ("Results, 2026-12-13");
  summary, pure guest time relative to d8 (V8 16.1) on the same window:

  | wasm2c 1.0.42, compat build | Heroes II | StarCraft | Spelunky | UT2003 |
  | --- | --- | --- | --- | --- |
  | clang -O2, guard pages | 0.52 | 0.53 | 0.81 | 0.68 |
  | clang -O2, bounds checks | 0.81 | 0.64 | 1.09 | 0.85 |
  | clang -O3 | 0.48 | 0.45 | 0.77 | 0.70 |
  | gcc -O2 | 0.51 | 0.49 | 0.89 | 0.77 |

  AOT wins most where V8 pays wasm-JS crossings (Heroes II, StarCraft)
  and least on pure emulator work (Spelunky's µop compiler, UT's
  SSE/x87). Bounds checks cost +21-57%, far above Nov's 5-8%: a 32-bit
  host (Kindle) runs ~1.25-1.5x slower than a 64-bit one with guard
  pages.

#### Kindle: bounds vs mask (2026-12-13, branch `wine-w2c-mask32-20261213`)

The Kindle build defaults to the mask build (wasm2c workarounds 5 and 6).
Fixed-work mode: `app.wine@full` param `bench=BATCH:TICKMS:FROM:TO[:bc]`
(`lib/_wine.js` `benchRun`, ported from `bench/wasm2c-compat`) runs the
guest on wine-assembly's batch clock, with no audio and nothing composed,
and logs `[wine] bench result {...}`. The result carries user/sys CPU, the
block count and `mem`, a hash of the whole 512 MB guest memory
(`env.wine.memHash`). `tools/wine/bench-run.sh` makes one run on the Mac;
`tools/wine/kindle-bench.sh` does the A/B on the Kindle and cleans up after
itself.

Correctness, Mac runner (`bench=20000:10:0:300`): bounds and mask give the
same block count and the same memory hash on dxball (2837094 blocks),
marbles (5178967), ski32, empipe, fourstones and funtris. Pinball, snake and
bricks are not deterministic run to run even on one build, so they cannot
be hash-compared. `tools/wine/test-stack-limit.sh` passes.

Kindle timing is **not measured yet**: the Kindle was not on USBNet (no
RNDIS port, 192.168.15.244 unreachable) during this work. Run
`tools/wine/kindle-bench.sh OUT 3 20000:10:0:300 dxball marbles ski32 pinball`
once it is connected. For the expected size, see wine-assembly
`docs/wasm-replay.md` "Results, 2026-12-13b": i386 mask runs at 0.62-0.70x
the cycles of bounds, and on armv7 `$uop_fast` drops from 10628 to 7024
instructions.

Pin: moved to e8e4bd206 on main (2026-12-13, owner's call). Item 6 is
covered (the CPU executor is the default wherever GL is missing); item 5
is not finished, see "Imports still stubbed" below. A diff of the binding
does not catch every break: the guest also changed what existing imports
mean (item 8).

What broke moving the pin from b4470851b to e8e4bd206, and the fixes on
the branch:

1. `wine_threads.c` copied `x87_island_predecode` into new guest threads;
   upstream deleted it (x87 folds removed). The inherited-globals list
   now matches upstream's `lib/worker-imports.js`: delphi_fold, gm_fold,
   uop_evict and uop.
2. New import `voice_refresh_ring` (upstream reports a DirectSound Unlock
   as its own call): `wine_audio.c` and `_wine_audio.js` re-arm the ring
   like `voice_play_ring`; the mixer reads the ring from guest memory.
3. `engine/wine/gps/gps_layout.h` regenerated from upstream
   `lib/gpu-stream.generated.js` (additive: API ids, fog table, stats,
   texture descriptors, ring KICK words).
4. `tools/wine/node-host.js` had bitrotted: the `_wine*` resolver hook
   ran after the `require` it serves ("Cannot find module
   '_wine_ordinals'"), and `--app` lacked `readDirStat`. Fixed; it also
   gained `--blocks N` (fixed-work CPU report). node-host must load the
   unshared twin of the module (shared memory is a LinkError there).
5. **Not fixed, a pin-bump risk:** of the 16 new imports (diff of the
   generated binding), 15 have no Berrry implementation and fall to the
   logging stub that returns 0:
   bass_music_control, bass_music_load, check_input_extra_info,
   com_is_initialized, cs_released, di_mouse_receipt, fs_disk_path_error,
   fs_file_attributes_ex, get_dialog_item, getclientrect_foreign,
   getwindowrect_foreign_retired, is_child, map_window_points_nc,
   publish_clip_cursor, shared_heap.
   Upstream's rule is that stubs fail fast; these should be implemented
   (or crash) before the pin moves.
6. **D3DIM needs a GPS executor now.** Upstream deleted the software
   D3DIM rasteriser behind the GPS producer. With no executor
   (`BERRRY_GPS=0`, the Kindle default, and node-host) TUNNEL traps in
   `$d3g_fail` (`unreachable`, eip 0x40d6a5) on its first draw. The CPU
   executor (`gps_soft.c`) or GL must be on for D3D apps.
8. **Fixed on merge:** `ini_read_result` gained kinds 3-8 (guest
   addresses for app/key/default/file; 7 and 8 read the default profile
   with a wasm-address file name) and `ini_write_string` modes 2/3/4.
   `_wine.js` answered every new kind as kind 0, so each
   GetPrivateProfileInt returned 0: Minesweeper read Color=0 and drew its
   black-and-white bitmaps. `ini_get_string/int/section` and
   `ini_prepare_read` (silent stubs) are implemented too.
7. `JS_FreeRuntime` asserted `list_empty(&rt->gc_obj_list)` at runner
   exit. Not reproduced on 2026-12-13 (asserts compiled in): WINMINE,
   TUNNEL, DONUT and SOL headless runs and the Mac app's quits all exit 0.
   The reference-ownership fix above (C borrows `__fns` / `__buffer`) is
   the likely cure; reopen with the program if it comes back.

Imports still stubbed: of the 322 guest imports, 62 have no JS definition
and are not served in C (gen-bind.py's native sets), so they fall to
`_wine.js`'s logging stub that returns 0 (78 at the e8e4bd206 merge).
Implemented since, from wine-assembly's hosts: `beep_*` (the ownership
protocol; `beep_start` answers ERROR_NOT_SUPPORTED, no tone output),
`process_ctl` (op 11 = input-ready -> 1; no child processes otherwise),
`input_pump_idle` (no held hover to complete here), `find_window` (-1, no
shared desktop: the guest's own table answers; the stub's 0 hid a
program's own windows), `di_mouse_receipt` (0, unarmed), `menu_*`, and
`di_keyboard_buffer` (buffered keyboard input).
A census of Diablo, Quake II, Half-Life, NFS II SE, Heroes II, SimCity
2000, DX-Ball, StarCraft and the GDI samples on 2026-12-13 hit only those
plus `play_sound` (Half-Life; needs a native-mixer one-shot voice, C side).
The rest: arrange_windows, audio_mixer_{get,set}_{mute,volume},
audio_mixer_get_peak, bass_music_{control,load},
broadcast_registered_message, cmos_io, com_{create_instance,
get_pending_dll,interface_operation,interface_result,is_initialized,
localserver_information,proxy_stub,register_class_object,
revoke_class_object}, da_image_{blit,resolve},
draw_animated_rects, draw_rect, draw_text, exit_windows, file_download,
fs_file_attributes_ex, fs_set_volume_label, fs_volume_{label,serial,size},
get_dialog_item, getclientrect_foreign, getwindowrect_foreign_retired,
io_fill_sync, is_child, map_window_points_nc, message_beep, notify_icon,
pick_file_upload, pit_io, play_sound, process_spawn,
queue_{keyboard,mouse}_input, read_file, richedit_stream, send_ctrl_msg,
set_wallpaper, shared_heap, shell_about, shell_execute,
shell_extract_icon_resource, show_find_dialog, socket_event,
wave_error_text, wave_in_{open,close,start,stop,reset,add_buffer}.
`tools/wine/stub-census.js` lists them.

#### Pin 3fdef0cc2 (2026-12-13, branch `wine-pin-bump-20261213`)

Moved from e8e4bd206 to wine-assembly origin/main 3fdef0cc2 (process-wide
WH_KEYBOARD hooks db32b6ae2, per-app uopGate §51, §52 CHKF, §54 msvcr70
qsort fold, strike rule). The guest wasm reproduced from the local clone
(sha256 `6bd3371a...`). Binding diff: imports +`duplicate_primary_thread`,
+`uop_jit_call`, `process_spawn` gained `creationFlags` (no Berrry
implementation: still the 0 stub); export `get_fpu_raw_tags` gone (unused
here), 30 new (`set_uop_qsort`, `set_x87_double`, `set_uop_arena_mb`, ...).
Stub census unchanged at 63 of 322 (both new imports defined in
`_wine.js`: 0 / throw, the web's answers). What else moved:

1. **Changed meaning, `process_ctl`:** the guest now sends ops 13-21.
   GetExitCodeThread no longer calls `get_exit_code_thread` but
   process_ctl 13 (valid?) and 14 (code); the old `-1` answer made every
   GetExitCodeThread fail. 13/14 and 19 (WaitForInputIdle's ms clock) are
   answered in C before the JS call (`gen-bind.py` `C_FIRST`,
   `wine_thr_exit_code_query`), on any guest thread; `_wine.js` ports
   upstream's single-process `defaultProcessCtl` for OpenProcess of self
   (15/16 -> 0x00E6xxxx aliases), 17, 18 (WaitForInputIdle, the guest's
   INPUT_IDLE_STATE word), 20/21 (handle flags of aliases and files) and
   4-8 on aliases.
2. **Hard-coded region base:** `_wine.js`'s DirectInput mouse FIFO used
   `0x07B8F300`, stale since before e8e4bd206 (0x07B91300), so Quake 3's
   DirectInput mouse wrote into the wrong region. Region bases now come
   from `os/lib/_wine_regions.js`, generated with `gps_layout.h` and
   checked by `build-wine.sh`.
3. Inherited globals: `uop_qsort` and `uop_evict_strikes` (upstream's
   `INHERITED_WASM_GLOBALS` with a getter) copied into new threads.
4. The EIP-after-resume rule of db32b6ae2 (set EIP only when
   `resume_message_wait` left it at the parked call) was already in
   `wine_threads.c` `message_wait_resume` and `_wine.js` (80da671f).
5. Per-app `uopGate` (deus_ex, ut2003) is not plumbed: the catalog is
   generated from site v701, whose apps carry no such field, and neither
   app is a desktop app. Add it in `gen-catalog.js` + `loadExe`
   (`set_uop_hot_age` before the run, `set_uop_arena_mb` after `load_pe`)
   if one joins the catalog.

Mac QA on the pinned build (scratch/runs/pin-bump-20261213, laptop load
22-128, so no fps is a measurement): Minesweeper colour + cells, Diablo
menu -> class select, Quake II console, Quake 3 menu cursor follows the
mouse, Half-Life menu, Heroes II menu, SimCity 2000 menu, Blobby full
screen scaled, NFS II SE: holding Up drives (92 mph at 5 s); all exit 0,
no traps. NFS fps read 10-19 for the first ~60 s of the race and 5-8 at
the end, when the load average rose to 128; guest-ms per frame stayed
12.6-13.3 throughout, so the 25 -> 5 drop is not reproduced as a guest
slowdown here and stays unmeasured.

Tail calls: wasm2c 1.0.37 rejects the tail-call build (`unexpected opcode
0x12`); with `--enable-tail-call` it emits C that does not compile (21
type errors in the `return_call` import fallbacks). wasm2c **1.0.42**
plus wine-assembly's local patch (atomics as host calls, a tail-callee
locals fix) compiles the tail-call build and replays it hash-exact; see
the box numbers for what it costs. The compat build stays the right
choice for Berrry.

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
5. `patches/wabt-memcheck-mask.patch` (32-bit hosts):
   `-DWASM_RT_MEMCHECK_MASK=1` turns every default32 access into
   `base[(addr + offset) & mask]`, with no compare, branch or trap. The
   memory is one power-of-two mmap reservation plus a 64-byte pad, all
   read/write, so a masked access never faults and no signal handler or
   8 GB guard region is needed. On a 32-bit host the patch switches wasm2c to
   its mmap allocator. `engine/wine/wine_env.c` creates the memory with
   max = initial (8192 pages), so the reservation is the 512 MB memory itself.
   An out-of-range access wraps inside the guest's memory instead of
   trapping. The mask is a `uint32_t` const global, so armv7 masks with one
   AND. Bulk ops keep their range checks; atomic wait/notify addresses are
   masked too (`berrry_wasm_atomics.h`). `-DWASM_RT_MEMCHECK_NONE=1` is the
   no-check ceiling, for benchmarks only.
   This is wine-assembly's 1.0.42 patch (bebe0f567,
   `tools/wasm-replay/wabt-1.0.42-memcheck-mask.patch`) ported to 1.0.37. It
   is the Nov `bench/wasm2c-compat` 64-bit patch plus the 32-bit deltas:
   `WASM_RT_USE_MMAP` on 32-bit, no `UINTPTR_MAX` `#error`, the mask as a
   `uint32_t`, and no FORCE_READ under the mask. That was chosen over moving
   to wabt 1.0.42, which would mean re-porting the atomic-wait, shared-SIMD
   and stack-limit patches and re-checking every target for an
   about 40-line change.
6. `patches/wabt-stack-limit.patch`: `-DWASM_RT_STACK_LIMIT_CHECK=1` replaces
   wasm2c's per-call TLS depth counter (what every mode without the SIGSEGV
   handler otherwise gets) with one compare of the native stack pointer
   against a per-instance limit. It traps inside the lowest 128 KB of the
   running thread's stack (`pthread_getattr_np` / `pthread_get_stackaddr_np`;
   export wrappers install the calling thread's limit). It goes with
   `-DWASM_RT_NONCONFORMING_UNCHECKED_STACK_EXHAUSTION=1` (wasm2c's own
   checks off). `tools/wine/test-stack-limit.sh` checks it on the main
   thread, on a 512 KB pthread and with two threads in one instance.
7. `gen-bind.py` generates the binding from `wa.h` (demangling wasm2c's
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
  The lock does not make it a safe point: thread 0 drops it whenever it
  parks in an import RPC, in the middle of a guest call. Exports that draw
  through WAT's GDI (the menu bar and dropdown in `compose`) first call
  `threads.settle(ms)`, which answers thread 0's imports until it is back
  between batches; otherwise they share its half-done state (WAT's DrawText
  decodes into one text scratch: Calculator's "C", "MC" and "0." drew as the
  bar's "Help", "H"/"He", on the A142). Unsettled, the bar waits for the
  next compose. `winetest` `calc` provokes it with 1 ms serves.

Modes:

| Mode | Thread 0 | Others | Default on | Set with |
| --- | --- | --- | --- | --- |
| threaded | own pthread | own pthreads, in parallel | 64-bit hosts | (default) |
| inline | in render(), on the JS thread | own pthreads, in parallel | - | `WINE_T0_THREAD=0` |
| serial | in render(), on the JS thread | own pthreads, one guest thread at a time (ticket lock, dropped while parked) | 32-bit ARM (Kindle) | `WINE_SERIAL=1` (`0` turns it off) |

Serial is the web's `serialSlices`: one core's worth of guest at a time,
for a single-core device or a deterministic test.

**App Nap (Mac).** While a guest runs, `wine_threads_init` / `_free` call
`BerrryHost.cpu_busy(1/0)`; the Mac host holds a latency-critical,
user-initiated `NSProcessInfo` activity for that time (`MacServices.m`).
Without it, macOS put the whole app in App Nap ~30 s after its window was
covered while it played no audio (muted): every thread went from priority
31/46 to 4 (`ps -M`), and NFS II fell from 26-53 to 4-6 presents/s with the
same guest work per present (~160-240 kblocks, no µop-tier churn), each
guest block, GL draw and JS render running 6-10x slower. `WINE_CPU_BUSY=0`
turns the hook off for an A/B. `winetest nfsaudio` with `nfsprof=1` prints
the guest work per present (`gc:` kblocks/present and thread 0's µop and
cache counters) next to the per-thread sampler.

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

The pin is a local build of upstream a6e88fb7d (past d083ce168, GPU
stream v2, and the GL retire; `tools/wine/wine-assembly.lock`). What it does here:

- **DirectDraw**: surfaces live in guest memory; `_wine.js` presents the
  primary surface through `env.wine.blit`. Works everywhere.
- **Glide 2/3**: on the GPU stream, drawn by the C executor
  (`engine/wine/gps/`) on the host's GL thread. Mac, iOS and Android. The
  new guest has no Glide software path, so on the Kindle (no GL) a Glide
  open fails. That is final: Glide games are real-time and get no Kindle
  support (no software executor port).
- **Direct3D DX5 immediate mode**: with an executor `_wine.js` turns on
  `d3dim_gpu_enable(1)` + `d3dim_lazy_enable(1)`; frames come back to the
  DirectDraw surface through READBACK. Without one (Kindle) the wasm's
  software rasteriser stays.
- **OpenGL**: on the GPU stream. The guest owns WGL (contexts, make-current,
  swap, ReadPixels; upstream src/09a8cw-gl-wgl.wat, the "GL retire" S1-S3)
  and lowers software GL onto the ring. A host answers one record, the
  0x10008 mode query that arrives as a `gpu_gl_call` stream flush (0x10001):
  `wine_gl_call` in `engine/wine/wine_env.c` says "WAT owns, GPU stream on"
  (0x57470007), in C on any thread. Quake 3 and Hexen II reach their menus.
  Without an executor (Kindle, `BERRRY_GPS=0`) it answers "off" (0x57470003)
  and the guest's software rasteriser draws into the DIB (Quake 3 and Hexen II
  reach their menus that way on the Mac host).
- **D3D9**: upstream lowers it onto the ring too, but its shader validator
  (`gpu_gl_call` 0x30000) is still host JS; we decline it (0).
- **COMCTL32**: the guest's common controls are WAT only since a6e88fb7d; the
  Win98 COMCTL32.DLL is never loaded (`NEVER_FILE` in `lib/_wine.js`), even
  where the site's file list still carries it (NFS3).

### Upstream moved to GPU stream v2 (Nov 14-16 2026)

wine-assembly (`docs/gpu-stream-v2.md`, `docs/gpu-stream-v2-migration.md`)
now lowers every 3D API inside the WAT into one byte-level command stream:
about 20 generic ops (CREATE, UPLOAD, RELEASE, SHADER, LAYOUT, SAMPLER,
TARGETS, VIEWPORT, RASTER, BIND, CONSTS, DRAW, DRAW_UP, CLEAR, COPY, FENCE,
READBACK, PRESENT, MARK, WRAP) written into a ring plus an upload arena in
wasm memory. The host sees one import:

```text
gpu_stream_kick(ring_header_wa, mode) -> i32
  mode 0 ASYNC  records published, run them whenever
       1 SYNC   return after every published record ran
       2 CLOSE  SYNC, then drop every resource of the device
  returns 1 when an executor exists, 0 when none (the open fails)
```

| API | upstream status (d083ce168, 2026-11-16) |
| --- | --- |
| Glide 2/3 | on the ring |
| D3DIM (DX2-7) | on the ring; software arm still a JS Worker (D4) |
| D3D9 / D3D8 | on the ring, `--d3d9-gps` on by default |
| OpenGL | browser default is gps; CLI still the old JS path |

API semantics, state rules, texture decode and fixed-function -> shader IR
all live in the WAT. An executor only runs records in order, never reads
guest memory outside the ring/arena, and fails loudly (`error_code`) on
anything it did not advertise. The old per-API plan (decode the
`gl-command-stream.js` stream in C, port `d3dim-gpu.js`) is obsolete: we
write one executor for the ring.

### The executor (built)

```text
 guest thread (wasm, any)          GL thread (never main, never JS)
 ------------------------          ---------------------------------
 frontend writes records           gps_exec_drain(rings of the device)
 into ring + arena    ---------->    reads records in wasm memory (no
 gpu_stream_kick(ring, mode)          copies), runs GLES 3 / GL 3.3,
   (gen-bind NATIVE: no JS hop)       publishes read_pos / done_seq /
   ASYNC: post a drain, return 1      slots / error_seq+code
   SYNC/CLOSE: post, wait done      PRESENT -> glReadPixels -> frame
     (30 s cap)                       store (per hwnd, mutex)
 _wine.js compose (JS thread): windows, then env.wine.gpsBlit of each
 GPU frame over its window's client area (+ PRESENT dst)
```

Files:

- `engine/wine/gps/gps_layout.h`: generated (`node tools/wine/gen-gps-header.js`,
  `--check`) from the pinned guest's `lib/gpu-stream.generated.js`;
  `build-wine.sh` refuses a header whose wasm sha256 is not the pin's.
  The same run writes `os/lib/_wine_regions.js` from the sibling
  `lib/region-map.generated.js` (DI_MOUSE_INPUT_STATE, INPUT_IDLE_STATE).
- `gps_exec.c/.h`: the ring (cursors, WRAP, caps before the first record,
  CAP_VALID last, merge of rings sharing a `seq_counter` by seq, arena
  ranges, 16 completion slots, error publishing) and the null executor's
  validation (a port of `lib/gpu-stream.js`), then a backend
  (`GpsBackendOps`). `gps_exec_replay` runs a `--gpu-stream-dump` file.
- `gps_gles.c/.h`: the backend, a port of `lib/gpu-stream-webgl.js` on GLES
  3 (Android, iOS) or GL 3.3 core (Mac): RTs as texture + FBO, DS as
  renderbuffers, a program cache keyed by (PS IR hash, VS IR or layout hash,
  variant hash), one VAO, vertices and indices appended to 4 MB / 1 MB
  stream buffers (unsynchronized map, orphan when full), per-draw texture
  state on cached sampler objects (never glTexParameter on a texture a
  pending draw reads: a tiler copies it), texture storage made at the first
  UPLOAD (a whole level-0 upload becomes the allocation itself), gamma at
  PRESENT on the GPU. The last two took NFS II SE on the A142's Mali from
  1.5 to 7.5 presents/s: it creates, uploads (6 kB) and releases ~500
  textures a frame, and an upload into a just-zeroed texture cost 2 ms. Caps: STENCIL, VS_IR (>= 258 vertex uniform
  vectors), BORDER_LINEAR (a BORDER axis with linear filtering is filtered
  in the shader from NEAREST fetches, as upstream's WebGL executor; without
  it software GL declines every GL_CLAMP + GL_LINEAR draw, reason 10, and
  Quake 3 / Hexen II drew every frame in the guest's rasterizer: "0
  draws/present"). Not advertised: LOGIC_OP (destination-reading ops fail
  UNSUPPORTED; the translator can do them in-shader from a dst copy on unit
  9, not wired yet), OCCLUSION, MIRRORONCE. COPY is
  UNSUPPORTED, as upstream's.
- `gps_ir_glsl.c/.h`: shader IR -> GLSL ES 3.00 / 330 core (its own tests:
  `tools/wine/test-gps-ir.sh`).
- `gps_service.c/.h`: `gpu_stream_kick` -> devices by `seq_counter`, posts
  to `BerrryHost.gl_worker_post`, the SYNC wait, CLOSE (drain, destroy on
  the GL thread, forget the rings, drop the frames), the frame store,
  `env.wine.gpsStats()`. `BERRRY_GPS=0` turns it off (kick 0),
  `BERRRY_GPS=null` runs the null executor inline (tests),
  `BERRRY_GPS=cpu` the software executor inline (no GL thread needed: bare
  metal, "Glide on bare metal"). `BERRRY_GPS_DUMP=FILE.gpsd` writes the
  stream as a GPSD v1 dump (`tools/wine/gps-replay.c` replays it).
- `gps_soft.c/.h`: the software executor (`GpsBackendOps`, plain C, no
  host code): RGBA8 targets, 16/24-bit depth (Z and Glide's W buffer),
  textured / gouraud triangles with perspective, points and lines as
  1-px quads, the pixel IR interpreted per pixel after copy propagation
  and dead-store removal (the Glide combiner forms: modulate, decal,
  blend, chroma texkill, fog table), the blend factors and alpha test,
  A8B8G8R8 textures with mips (the producers convert at UPLOAD), PRESENT
  into a frame like the GL executor's. Skipped and counted (never an
  error): vertex-shader IR, cube maps, IR it cannot decode; stencil draws
  are drawn with the test ignored (`gpsStats().info`: `cpu px=N vs=N
  ...`). Destination-reading logic ops, COPY and occlusion queries fail
  UNSUPPORTED, as on GL. `tools/wine/test-gps.sh`
  checks its last frame against the GL replay (RMSE <= 0.08).

Hosts give one hook, `gl_worker_post(fn, arg)` (NULL: kick answers 0):

| host | GL thread |
| --- | --- |
| Mac host runner | `hosts/kindle/gl_worker_cgl.c`, offscreen CGL 3.2+ core, linked into `berrry-js-runner-host-wine` |
| iOS | `hosts/ios/LayerGL.m`'s GL thread, with an ES3 context of its own (the app-GL context is dropped on a JS reload) |
| Android | `hosts/android/jni/gl_worker_egl.c`, its own thread + ES3 pbuffer context (the compositor's context goes with its window); stopped in `a_shutdown` before a .so swap |
| Kindle | none |

### Results

`?stats=1` puts `gps=<presents/s>/<draws per present>/e<errors>` in the
header, and the perf log line adds GL-thread busy %, time guests spent in
SYNC kicks, and the three ops that took the most GL time
(`top: UPLOAD 3932/187ms, ...`): `env.wine.gpsStats()` has the per-op
counts and milliseconds (`ops`).

A142 (Mali-G610, ES 3.2), `berrry://app.wine@full?app=<id>&stats=1`:

| program | before (v701, software) | now |
| --- | --- | --- |
| nfs2se_glide_demo | 0.5 swaps/s, 1729 ms/swap | 7-8 presents/s in the race, ~1400 draws/present, 0 errors, GL thread 30% busy |
| nfs3_glide_demo | 1298 ms/swap for 74 draws | 3.5 presents/s, 0 errors, GL thread 2% busy (the guest is the limit) |

Mac host, GL 3.3 core on an M1 (`tools/wine/test-events.sh 1640x2360 gpu`):

| program | GPU stream |
| --- | --- |
| nfs2se_glide_demo | 47.8 presents/s, ~1430 draws/present, 0 errors |
| nfs3_glide_demo | 95 presents/s, 0 errors |
| TUNNEL.EXE (D3DIM) | 6974 draws/s (its own counter: 400 fps), 0 errors (was the wasm rasteriser) |
| FLIP3DTL.EXE (D3DIM) | 1826 draws/s (its own counter: 121 fps, HAL), 0 errors (was the wasm rasteriser) |

Against upstream captures (`tools/wine/test-gps.sh`): the null executor's
counts and FNV hash equal `node tools/gpu-stream.js stats` (nfs3: 7045
records, hash 55cb83d1; flip3dtl: 1864, 1114e330), and the GL replay's last
frame is within RMSE 0.0004 (nfs3 PRESENT) / 0.0125 (flip3dtl READBACK) of
upstream's WebGL `--png`.

Tests:

- `tools/wine/test-gps.sh [dump.gpsd ...]`: null parity + GL pixels.
  Dumps: in a separate clone (`build/wa-src`, never the working checkout),
  `node test/run.js --app=nfs3_glide_demo --no-build --glide-renderer=webgl
  --headless-gl --gpu-stream-dump=nfs3.gpsd --png=nfs3-ref.png
  --max-seconds=N` (`--d3dim-gpu` for a D3DIM program).
- winetest `gpu` (in `all`): each Glide demo must present with no executor
  error and a lit frame over its window; TUNNEL/FLIP3DTL (staged in the data
  root's `wine/`) must draw on the GPU. Logs presents/s, draws/present.
- iPad: `WineControlsTests/testGpuProgramsPresent` (the stat zone's
  `gps=<presents/s>/<draws per present>/e<errors>`, and >= 8 colours in
  the window), portrait and landscape.

## Targets

Every target is opt-in through `BERRRY_WINE=1`. Without it each build is the
same as before: the host keeps a weak no-op `berrry_wine_install`, `env.wine`
is absent and the launcher hides the Windows tile. All device builds use
**explicit bounds checks** (`WASM_RT_MEMCHECK_BOUNDS_CHECK=1`), which also
switches wasm2c to stack-depth counting. That way no process-wide SIGSEGV
handler competes with ART (Android) or the crash reporter (iOS), and no 8 GB
guard region is needed (iOS caps the address space, and the Kindle is
32-bit). The cost is about 5-8% (benchmark above). **Exception: the Kindle**
(32-bit) defaults to the mask build (`WINE_MEMCHECK=mask`: mask + native
stack-limit check, wasm2c workarounds 5 and 6); `WINE_MEMCHECK=bounds` gives
the old build for A/B. 64-bit hosts are unchanged (guard pages on the Mac
runner; bounds on Android/iOS, which keep ART's and the crash reporter's
signal handlers). All three were built from
the same guest (a local build, sha256 `196667d2...`; the lock now pins site v701, see "Pinned guest").

| Target | Built | Artifact | Size without / with wine | Run |
| --- | --- | --- | --- | --- |
| Mac host runner | yes | `hosts/kindle/artifacts/berrry-js-runner-host-wine` | guard pages, -O2 | yes: render sweep, `test-android-host.sh` |
| Android arm64 | yes | `build/libs/arm64-v8a/libvibe.so`, `build/vibe-os.apk` | .so 2.13 MB / 10.25 MB; APK 1.22 MB / 4.04 MB | no (not installed) |
| Android loader APK | yes | `build/vibe-os-loader.apk` | 248 KB both (it carries only the loader; the guest is in the pushed `libvibe_real.so`) | no |
| iOS iphoneos (Debug) | yes | `build/ios/Build/Products/Debug-iphoneos/Berrry.app`, `build/wine/ios-iphoneos/libberrry_wine.a` (9.8 MB) | `Berrry.debug.dylib` 3.54 MB / 11.40 MB; .app 417 MB / 424 MB | yes: iPad Air 5, iOS 16.5 (the 512 MB reservation is accepted) |
| Mac app (Berrry.app, arm64) | yes | `build/mac/Berrry.app`, `build/wine/mac-arm64-angle/libberrry_wine.a` | guard pages | yes: SkiFree, Solitaire, Notepad, DX-Ball, DONUT/BOIDS/FLIP3DTL, StarCraft Demo with keyboard and mouse (`docs/mac-berrry-os.md`) |
| Kindle armhf | yes | `hosts/kindle/artifacts/berrry-js-runner-wine` (static, stripped) | 1.44 MB / 9.15 MB | no (not copied) |
| Bare-metal x86 (i586) | yes | `build/baremetal/zig-out/bin/berrry-boot.elf` (`-Dwine=true`) | boot ELF 2.91 MB / 10.79 MB | yes: Solitaire and Notepad in QEMU and DOSBox-X |
| Bare-metal aarch64 (QEMU virt) | yes | `build/baremetal-aarch64-virt/zig-out/bin/berrry.elf` (`-Dwine=true`) | kernel 80 MB (17 MB without) | yes: Solitaire, Notepad (type, save, reopen), Moorhuhn and Pinball (threads + sound on virtio-sound) under hvf |
| Bare-metal aarch64 (Raspberry Pi 3/4) | yes | `build/baremetal-aarch64-raspi3/zig-out/bin/kernel8.img` (`-Dwine=true`) | kernel8.img 18 MB (10 MB without) | QEMU raspi3b (TCG) only: Solitaire deals on a click; no sound driver |

The Kindle and Mac runners cap the JS heap at 16 MB unless
`BERRRY_JS_MEMORY_MB` says otherwise (Android and iOS: 256 MB). That is too
little for a program that plays sound: Half-Life's first `waveOut` write ran
out of memory. `test-events.sh` and `render-wine.sh` set 256; a Kindle
install of the wine runner has to set it in its launch script too.

How each one is built:

- **Android.** `make apk BERRRY_WINE=1` (or `make ndk` / `loader-apk`). The
  Makefile runs `tools/wine/build-wine.sh` with `WINE_GEN_ONLY=1`, and
  `hosts/android/jni/Android.mk` compiles the generated C as the `berrry_wine` static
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
- **Mac app.** `BERRRY_WINE=1 bash scripts/build-mac.sh`.
  `tools/wine/build-wine-mac.sh` builds the guest with
  `xcrun clang -target arm64-apple-macos14.0` (guard pages) into
  `libberrry_wine.a`, force-loaded; `hosts/mac/MacPCM.m` is the sound sink.
  With ANGLE the GPU stream runs on its worker; without, on `gps_soft`.
- **Kindle.** `BERRRY_WINE=1 hosts/kindle/build-berrry-js-runner.sh kindle`
  cross-compiles the guest with
  `zig cc -target arm-linux-musleabihf -mcpu=cortex_a53` into
  `build/wine/kindle-<mode>/` (`wa.o` is 48 MB unstripped, about a minute to
  compile), then links `berrry-js-runner-wine` (+ `BERRRY_WINE_SUFFIX`).
  `WINE_MEMCHECK=mask` (default) or `bounds` picks the memory check (wasm2c
  workarounds 5 and 6). It needs
  `-U__ARM_FEATURE_CRYPTO`: with crypto on, SIMDe uses `poly128_t`, which
  32-bit `arm_neon.h` lacks. The 30 MB of C is not too big to build, and the
  stripped binary adds 7.7 MB.

- **Bare-metal x86.** `tools/baremetal/mk-image.sh --wine` (below). The
  guest is linked into the kernel: Limine's int13 load of the 10.79 MB ELF
  takes QEMU (TCG) 11.3 s from start to the first kernel line, against
  6.8 s for the 2.91 MB kernel (+4.5 s). A separate blob would go through
  the same int13 path, so it stays linked in.
  Details under "Bare metal" below.

### Bare metal (QEMU, DOSBox-X)

`hosts/baremetal/wine_build.zig` compiles the guest (`wa_0.c` .. `wa_7.c`,
or `wa.c` with `WINE_SPLIT=1`; `-Dwine-split` must match, mk-image.sh
passes it), `wine_bind.c`, `engine/wine/*.c` and the wasm2c
runtime for i586 (and aarch64, below) at ReleaseFast with explicit bounds checks; the first
build takes ~170 s and 2 GB, relinks 27 s. `src/libc_wine.zig` adds what
the guest needs from libc: setjmp/longjmp (the trap path), signal-mask
stubs, `nearbyintf`; pthreads and C11 `mtx_*` are in `src/threads.zig`. The 512 MB linear
memory is a calloc from the kernel heap, so QEMU needs `--mem 1536` and
DOSBox-X `--mem 1024`. `host.zig` installs `env.wine` from
`install_env` and raises the JS heap to 256 MB.

Threads: serial mode (`getenv("WINE_SERIAL")` is "1"), thread 0 inline
in `render()`. The guest's `pthread_create`/`pthread_join` are renamed
(`-D`) to `berrry_wine_pthread_create`/`_join` (`src/threads.zig`), which
run each thread on a cooperative kernel fiber (default stack 1 MB, or the
attr's size: CreateThread asks for 8 MB). Every `__thread`/`_Thread_local`
of the guest is compiled into the `.wtls` section (wine_build.zig;
193 bytes: wasm2c's jmp_buf and stack depth, wine_threads.c's lock depths
and `t_self`), and `fiber.zig` swaps that block on every switch to a
fiber that has one. Mutexes and conds are real (futex words on fibers);
a thread yields at a mutex unlock after 8 ms (serial mode unlocks at
every slice end), on a cond/sleep/`sched_yield`, and the main loop runs
ready fibers each pass. With no thread alive a cond wait on main returns
at once, as the old stubs did. Measured in QEMU: Moorhuhn's CreateThread
(8 MB) and the native audio mixer thread (1 MB) both start and run
(`threads: #2 ... 2 live`, fiber time 1.3-2.3 s per 10 s while it loads);
Pinball starts its mixer thread. Solitaire and Notepad are unchanged.

```sh
mk-image.sh --wine --wine-apps 'sol notepad winmine_wep' \
  --boot 'app.wine@full()' --boot-params '{"app":"sol","stats":"1"}'
run-qemu.sh --no-build --mem 1536
run-dosbox.sh --no-build --mem 1024   # retry on exit 139; stop with kill -9
```

`--boot-params` becomes the boot widget's `env.params` (`/vibe/boot-params`).
`--inputtest FILE` replays "SEC click X Y" / "SEC type TEXT" / "SEC key
Enter" / "SEC fbdump" lines from the kernel, for DOSBox-X, which has no
monitor.

| | QEMU 10 TCG (`--no-accel`, `--mem 1536`) | DOSBox-X 2026.01.02 (dynamic, `--mem 1024`) |
| --- | --- | --- |
| Solitaire, app loaded / first frame | 1.5-1.7 s / 0.9-1.2 s | 14.1-16.1 s / 2.6-7.0 s |
| Wall clock, QEMU start to first frame | 17.9 s (11.3 s to the kernel; 6.8 s without wine) | |
| Frame, idle desktop (render / guest) | 46-61 ms / 0.5-0.9 ms | 59-172 ms / 1-12 ms |
| First guest frame (render / guest) | 648 ms / 462 ms | 2422-5381 ms / 1805-3865 ms |
| Input | mouse click on the deck deals 3 cards; Notepad takes typed text and Enter; one Minesweeper click opens a region | scripted click on the deck deals 3 cards |
| Sound (SB16, `--audiotest 'tone 440 1000'` on the wine kernel) | 1000 ms at 439 Hz in the wav, peak 16383 | 993 ms at 442 Hz in `--audio-out`, peak 16370 |

Enter: `wine@full` sends WM_CHAR 13 for VK_RETURN (the key event's text
is "\n", which Notepad's edit control ignored).

DOSBox-X: Solitaire's title bar and menu looked garbled in the half-size
`--fbdump` frame. That was the dump dropping every 2nd pixel column; a
full-size dump (`SEC fbdump 1` in `--inputtest`) shows them correct, so
it is not the x87 NaN bug and needs no NaN-safe build. The guest's ~640
wasm2c float compares (`wa.c`, plain C operators) are still exposed to
it; the QuickJS side has `-Dx87_nan_safe` on the bm-claude2 branch, and a
guest fix should reuse that flag.

i386 has not played sound from a Windows program yet: the SB16 path
works with the wine kernel (table above), but Moorhuhn under TCG had not
reached its menu (black DirectDraw screen, no voices) after 150 s, with
thread 0 getting ~13 ms of each 30-90 ms frame, and Pinball showed no
window in 60 s. On aarch64 (below) both run and play through the same
mixer, and Moorhuhn there also stays black until a click: the i386 run
may have needed one (and time), not a missing piece.

aarch64 (QEMU `virt` under hvf, 2026-12-11): the same wine_build.zig
for `aarch64-freestanding` plus `-DWASM_RT_USE_MMAP=0` (on a 64-bit target
wasm2c would reserve the linear memory with mmap/mprotect; the kernel has
neither, so it is a calloc as on i386 and the checks stay explicit), and
an aarch64 setjmp/longjmp in `libc_wine.zig` (musl's jmp_buf: x19-x30,
sp, d8-d15, plus x18, which fiber.zig also saves). Kernel 80 MB ELF (17 MB
without wine; 62 MB of it debug info, 18 MB loaded: the Pi's flat `kernel8.img` is 18 MB
with wine, 10 MB without). Threads are the i386 design unchanged: serial
mode, guest pthreads on fibers, the `.wtls` block swapped per fiber (the
aarch64 linker scripts have it too), atomics as plain ldxr/stxr on one
core. Nothing in it needed an aarch64 fix.

```sh
mk-image.sh --arch aarch64 --wine --wine-apps 'sol notepad moorhuhn pinball' \
  --boot 'app.wine@full()' --boot-params '{"app":"sol","stats":"1"}'
run-qemu-aarch64.sh --no-build --mem 2048 --mouse --audio out.wav   # virtio-sound -> out.wav
mk-image.sh --arch aarch64 --board raspi3 --wine --wine-apps 'sol notepad' --boot 'app.wine@full()'
run-qemu-aarch64.sh --board raspi3 --no-build     # usb-tablet: tap through QMP input-send-event
```

Against i386 (same guest, same apps; i386 = QEMU TCG `pentium3`, the
table above; aarch64 virt = hvf on an M1, so the CPU column is not a
like-for-like emulator comparison, raspi3b = TCG):

| | i386 QEMU TCG | aarch64 virt, hvf | aarch64 raspi3b, TCG |
| --- | --- | --- | --- |
| Solitaire app loaded / first frame | 1.5-1.7 s / 0.9-1.2 s | 1.44 s / 338 ms | 47-88 s / 2.1-2.9 s (SD over PIO, single-thread TCG) |
| Idle frame (render / guest) | 46-61 ms / 0.5-0.9 ms | 0.2-0.7 ms guest | 220-400 ms / 150-260 ms |
| Heap live with the guest | | 628-657 MiB of 2024 | 596 MiB of 940 (1 GiB board) |
| Notepad | typed text, Enter | typed text, Enter, File > Save As `ARM64.TXT`, File > New, File > Open: the text comes back | |
| Moorhuhn (2 guest threads: CreateThread 8 MB + the mixer 1 MB) | black DirectDraw screen after 150 s, thread 0 ~13 ms per 30-90 ms frame | threads start, the screen stays black (fps 0) for ~80 s, music starts during it (voices 1/1); the first click, then the title at 33-37 fps, frame 23-27 ms, guest 15 ms, 2 of 10 voices, 0 underruns | not tried |
| Pinball (mixer thread) | no window in 60 s | table at 24-36 fps, frame 15-25 ms, guest 4-8 ms, sound effects | not tried |
| Sound | SB16: tone 1000 ms at 439 Hz | virtio-sound: tone 1000 ms at 439 Hz, peak 16383; Moorhuhn music in the wav, rms 4900-6400, no zero gap >= 256 samples | none (no Pi audio driver) |

Sound on `virt` is virtio-sound (`virtio_snd.zig`,
`docs/baremetal-berrry-os.md`, "Audio"): QEMU's `virtio-sound-device` on
virtio-mmio behind the same `audio.Driver` as SB16/AC'97, so wine's native
mixer (`pcm_*`, source 1) and env.pcm need nothing new. The kernel's
`audio:` line counted 0-2 underruns and up to 469 late buffer returns
(max gap 125 ms) per run: QEMU hands TX buffers back in bursts from its
audio timer, its own buffer absorbs that, and the wav has no dropouts.

The Raspberry Pi boards take `--wine` too: QEMU raspi3b's 1 GiB (940 MiB
of heap after the firmware split and the kernel) holds the 512 MiB linear
memory and the 256 MB JS heap; Solitaire deals on a tap. It is slow
(single-threaded TCG; the guest costs ~200 ms per idle frame) and silent:
the Pi has no sound driver (its PWM/HDMI audio is not written, and QEMU's
raspi machines have no sound device to test one against). A relative
usb-mouse at 3-4 frames/s lost its motion (the cursor stayed at 0,0); the
default usb-tablet tapped fine through QMP `input-send-event`, with the
button held under ~0.1 s (longer is a hold, not a click, at that frame
rate). raspi4 builds (`-Dboard=raspi4 -Dwine=true`) but was not booted
with wine. Never run on a physical Pi.

#### Glide on bare metal

The Glide demos run on the wine kernel with the GPU stream executed
inline: `mk-image.sh --gps null|cpu|off|auto` writes `/vibe/gps.conf`,
which `gps_bm.zig` hands to `getenv("BERRRY_GPS")`, so `cpu` is the
software executor (`gps_soft.c`) and `null` executes nothing (the cost of
the guest alone). One run:

```sh
WINE_DATA=<data root> sh tools/baremetal/mk-image.sh --wine \
  --wine-apps 'nfs2se_glide_demo nfs3_glide_demo' --no-soundfont \
  --gps cpu --boot 'app.winetest@full()' \
  --boot-params '{"run":"gpsbench","shotDir":"bench","reps":"3","benchSec":"30","warmSec":"600","firstSec":"300"}'
sh tools/baremetal/gps-bench.sh qemu|dosbox TAG [LIMIT_SEC]   # -> build/gps-bench/TAG/
```

`gpuApps` (comma list) picks the demos. mk-image keeps the data partition
of the previous `disk.img`: delete it to get one that holds only the apps
asked for, and refetch (`tools/wine/fetch-apps.js`) when the `.installed`
marks predate the catalog's sha256 (`skipped: not fetched`).

Results, 2026-12-08, Mac host (TCG / DOSBox-X dynamic core), 3 reps of 30 s
guest clock per demo after the warm-up. pps = presents per guest second,
d/p = draws per present, ms = guest ms per present / executor ms per
present. Load = host 1-min load average at start -> end (other agents'
QEMU runs shared the host).

| run | demo | presents / s | pps per rep | d/p | ms | load |
| --- | --- | --- | --- | --- | --- | --- |
| QEMU null | nfs2se | 3 / 90 | 0.033 | 765, 0, 0 | - | 2 -> 5 |
| QEMU null | nfs3 | 32 / 90 | 0.33 / 0.33 / 0.40 | 58 / 70 / 102 | 2500-3026 / 0.1-0.4 | 2 -> 5 |
| QEMU cpu | nfs2se | 4 / 91 | 0.03 / 0.07 / 0.03 | 1074-1124 | 9078-23724 / 6300-6400 | 104 -> 15 |
| QEMU cpu | nfs3 | 9 / 98 | 0.09-0.10 | 61-71 | 5804-6754 / 4280-4609 | 104 -> 15 |
| DOSBox null | nfs2se | 1 / 92 | 0.011 | 949 | - | 6.9 -> 1.6 |
| DOSBox null | nfs3 | 0 / 90 | 0 | - | - | 2.4 -> 3.1 |
| DOSBox cpu | nfs2se | 1 / 91 | 0.011 | 529 | 23620 / 6756 | 2.4 -> 1.7 |
| DOSBox cpu | nfs3 | 0 / 90 | 0 | - | - | 2.0 -> 2.4 |

For comparison, the Mac host (wine@full, not bare metal): GL nfs2se
10-16 pps, nfs3 19-52; cpu nfs2se 2.0-5.2, nfs3 3.2-44.7.

- The QEMU cpu rows started at load 104 (another agent's QEMU batch); the
  null rows at 2-5. Treat cpu/null ratios as upper bounds.
- In QEMU both demos reach the race (screendumps `screen-N.png`). The
  executor costs 4.3-6.4 s of each present; the guest's own 2.5-3 s per
  nfs3 frame (null) is the other limit.
- DOSBox nfs3 (null and cpu alike): first PRESENT after 6 s, then
  `LoadLibrary eacsnd.dll` and no further present in 600 s of warm-up plus
  90 s of bench; fiber time 82 ms over 748 s, so the guest is waiting, not
  drawing. QEMU has no SB16 (`sb16: no DSP at 0x220/0x240`) and passes
  that point; DOSBox has one, so the likely cause is a sound-init wait.
  Open.
- DOSBox nfs2se: one present per 90 s with either executor, so the
  emulated CPU, not the executor, is the limit there.

First things to check on hardware:

- **Kindle.** Serial mode by default (`WINE_SERIAL`, one guest thread at a
  time). The guest reserves 512 MB of linear memory (8192 pages,
  touched lazily) inside a 3 GB 32-bit address space on a device with
  512 MB of RAM. If that `mmap` fails, lower the import's page count in
  `wine_env.c`, or have wine-assembly declare a smaller maximum.
- **iOS.** Done: the 512 MB reservation is accepted on an iPad Air 5
  without the extended-virtual-addressing entitlement.
- **Android.** The A142 (1084x2412) draws a scaled guest frame in 13-19 ms
  when warm, so on VSYNC the slice shrinks to `22 - draw` ms (at least 6,
  fast hosts keep 12); the frame timer aims at a 16 ms period while the
  guest draws (it counted from the end of render); and a slice ends early
  once thread 0 has drawn and parked in a message wait
  (`serve(ms, status().idleSeq)`, not with sound). SkiFree: 16-17 fps / 38 ms
  renders before, 32-35 fps / 22 ms after, its own pace unchanged.

## The desktop

`app.wine@full` opens a Windows 98 style desktop, like the web version:

- Teal desktop with the web desktop's programs, in its order: the 46 of
  site v701's `DESKTOP_APPS` (see "Catalog" below), each with the web's
  icon, by its `lib/app-icon-manifest.json` buckets: a pre-extracted PNG
  (fetched once into `wine/icons/<id>.png`), or for the "runtime" ones
  (catalog `iconFrom: 'exe'`: DX-Ball, Blobby Volley) the exe's own
  RT_GROUP_ICON/RT_ICON (`lib/_wine_icons.js`, a port of the web's
  `resources-icon.js` extractIconRgba: PE `.rsrc` or NE table, 32 px first
  then depth, 1/4/8/16/24/32-bit DIB + AND mask; byte-identical to the
  web's on every exe in the data root), decoded once (from the installed
  exe, or the exe alone fetched while the app is not installed, as the web
  does) and kept as `wine/icons/<id>.icon` (`WICO`, version, w, h, RGBA;
  0x0 = none). With neither (Screen Savers, or offline) the web's fallback:
  the emoji in a 36 px `#c0c0c0` outset box.
- The icon grid is the web's `#desktop-icons` CSS in CSS px times u (the
  guest zoom on the desktop layout, the UI scale on a phone): 12 px padding
  (plus the safe area), 80 px columns 8 apart, 84 px rows 4 apart, filled
  row by row; 32 px icon with the web's drop-shadow filter (halo + 1 px
  hard drop, baked per icon), its name 4 px below in 11 px white with a
  1 px black text-shadow, at most 76 px wide, wrapped (a word too long
  breaks, but may use the column pitch first: our UI font is wider than MS
  Sans Serif), 3 lines at most. A tap selects an icon (name on navy, dotted
  white outline); on the desktop layout a second tap within 500 ms opens
  it (the web's double-click), on a phone the first tap does (the web's
  single-app rule). More icons than a screen (the A142) are pages turned by
  a vertical swipe, with page dots (the web scrolls). The program: one
  that cannot run here says why in a message box; one not on the device
  yet is downloaded first (asking before anything over 4 MB, with a
  progress box and Cancel); a cached one starts at once, also offline.
  Not ported: Sources / Read Me icons, the build stamp, hover.
- Taskbar: Start (the web's menu look: gradient banner, 16 px icons in 26
  px rows; it lists the downloaded catalog programs and every staged .exe
  in `vibe/data/wine/`, plus Shut Down, which leaves the app), the running
  program's button (bold while active, as the web's; a tap minimises / restores it, a hold opens Restore /
  Minimize / Close), a keyboard toggle (shows the
  soft keyboard; it belongs to one program session: off when a program
  starts or ends, never up over a game unless toggled there, and the
  iPad's own hide key turns the toggle off too; while a docked keyboard is
  up the taskbar sits on top of it), `R` (the next tap is a right click), the Pad toggle (a
  cross: shows or hides the game controls below) and the clock (a tap
  toggles fps / frame ms; `stats=1` turns it on and logs it every 2 s).
- Windows are composed at the guest's own positions at an integer zoom
  (`floor(min(w/640, h/520))`: 2x on the iPad, a 820x1180 guest desktop).
  The guest desktop size follows the screen. Captioned windows are moved
  once to fit on screen, right of the icon column. A full-screen DirectDraw
  window is fitted to the screen instead, and so is the window that holds
  DirectDraw exclusive mode (`get_dx_exclusive_hwnd`) wherever it sits:
  Moorhuhn's 640x480 window is at 80,0 on the wide guest desktop and was
  drawn over the icons. The fit is the web's
  (`_computeExclusivePresentationViewport`, default `nearest` mode): as big
  as fits at any scale, not a whole zoom, so the screen's width in portrait
  and the height above the taskbar in landscape, centred, nearest pixel
  (bilinear only below 1:1, on a phone). Moorhuhn on the iPad: 1640x1230
  (x2.5625) in portrait, 2075x1556 (x3.24) in landscape; a whole zoom
  left it 1280x960. In portrait a pad with a direction control keeps the
  band under the picture (at most 35% of the height, the web's
  `_exclusiveTouchInset`) and the picture centres above it.
- A full-screen program (exclusive, or a DirectDraw window at the origin)
  hides the taskbar and gets the whole screen, as the web's
  `exclusive-fullscreen` does; the keyboard and pad toggles ride as chips
  left of the close chip.
- A GDI program that takes the display with ChangeDisplaySettings (3D
  Pinball's Options > Full Screen / F4, saved and so also at boot) counts
  as exclusive by the web's rule (`get_display_fullscreen`, a captionless,
  menuless window at the origin covering the mode; the live style, since
  Pinball drops its caption with SetWindowLong). Once a mode is taken,
  `GetWindowRect(GetDesktopWindow())` is the mode (as SM_CXSCREEN), and a
  full-screen window still sized to the old desktop is resized to the mode
  when the WAT applies it (`fitDisplayMode`: Pinball sizes itself from the
  desktop rect before it asks for the mode, and at boot the WAT resizes its
  1x1 helper, `$main_hwnd`, instead). Before: an 821x1153 window on the
  iPad, the table small in its middle, desktop zoom, taskbar and pad zones
  over the whole desktop. `winetest` `pinballfs` checks enter, boot, leave
  and re-enter. On a phone the guest screen is narrower than 640, so the
  score panel's right edge is cut (as windowed).
- A full-screen game has a close chip, the web's
  `#page-fullscreen-exit`: a 40 pt translucent circle with an x in the top
  right (16 pt down, 18 pt in; 8/8 in landscape; inside the safe area),
  tap target 56 pt. It closes the program the taskbar Close way. A plain
  tap on the taskbar button stays minimise / restore (Win98); Close is in
  its hold menu.
- Phone-sized screens (under 640x520 logical) follow the web single-app
  rule: the program alone, fitted to the width under a Back header with
  `Pad` / `Right` / `Kbd` actions.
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
- Touch is the mouse by the web's rules (`apps/tools/wine@full/_mouse.js`,
  from wine-assembly `lib/browser-input.js` and `lib/touch-cursor.js`), in
  one of two modes, picked per touch:
  - **trackpad**: a drag moves the cursor by the finger's travel from where
    the cursor is (screen px / view scale: one picture pixel per screen
    pixel, no acceleration, fractions carried; the cursor stays on the
    picture), a tap clicks where the cursor is, a tap then a drag within
    400 ms drags with the left button held, a still finger for 550 ms
    (10 pt slop) right-clicks at the cursor. Over a fitted game the whole
    screen around the picture is the pad, as the web's canvas is.
  - **direct**: the finger is the cursor: a tap clicks under it, a drag
    holds the button from where it started, two quick taps double-click,
    the 550 ms long press right-clicks under it. A tap whose finger wobbled
    past the tap slop arrives as a drag and is still a click where it
    started (the close box used to miss those). While a finger holds the
    button the view does not refit.
  Which: the catalog's `mouse.mode` (the web's `mobileTouch`), else the
  web's `auto`: trackpad only while a DirectDraw-exclusive game wants
  relative motion (`mouse.relative`, or the guest's
  `get_mouse_capture_hint`). A modal dialog always gets direct taps;
  `mouse.aimOnly` (Quake) is always a trackpad, drags times `mouse.aim`,
  taps never click. `?mouse=trackpad|direct` overrides it. The long press
  is timed off the live finger each frame (no host reports a still finger
  to onInput), so it fires while the finger is down, as on the web.
- **Two fingers** on the game (`Mouse.observe`, from `env.touches()`:
  Android, iOS; wine reads it every frame, so a second finger is never a
  pinch) are one gesture until the last lifts, and take the first finger's
  press with it (a held button is let go; its tap and long press never
  fire), as the web's page gesture:

  ```
  gesture                          old            now
  one-finger tap                   left click     left click
  one-finger drag                  left drag      left drag
  long press (550 ms, still)       right click    right click (web parity)
  two-finger tap (< 350 ms, still) pinch/nothing  right click: first finger
                                                  (direct) / cursor (trackpad)
  two-finger parallel drag         pinch/nothing  wheel, 1 notch / 24 px (web)
  two-finger spread / pinch        pinch/nothing  nothing (web: Fit/Fill)
  ```

  The wheel is the web's `handleWheel`: WM_MOUSEWHEEL sent to the focus
  window (not yet DirectInput's wheel). A host without `env.touches()`
  (Kindle, the Mac runner) has no second finger: long press and `R` only.
  `mouse.edgeInset` is also ours for Heroes II (16): a tap on the screen's
  edge left the cursor there and the adventure map scrolled until the next
  touch.
- **Scrolling at the sides.** A game with `mouse.edgeInset` scrolls while the
  cursor is on the last pixel of a side, which a fingertip does not hit. While
  it is full screen and direct, as on the web:

  ```
   black bar |side zone 24 px|      picture      |side zone| black bar
   hover at once, never clicks       as usual      still 300 ms = hover
                (a short tap there still clicks, a moving finger drags)
  ```

  Hover = the cursor sits on that side (a corner is two) and follows the
  finger; lifting, or a second finger, leaves it `edgeInset` inside and the
  map stops. The bars are the zone `wine_edge`. Tests: winetest `edge` (rules)
  and `caesar` (the real game, reading its camera).
- The cursor is drawn on a touch screen (one guest pixel per art pixel) at
  the guest's cursor and stays where it was left. It is the guest's own
  cursor, as the web's `lib/touch-cursor.js` paints `canvas.style.cursor`:
  `set_cursor` / `set_cursor_image` (lib/_wine.js `cursorImage()`) give a
  cursor the guest built (CreateIconIndirect: Heroes II's gauntlet), one of
  its exe's RT_GROUP_CURSOR resources (handle `0x680000 | id`), or a system
  IDC_* drawn as the web's pixel art (`_cursors.js`: arrow, I-beam,
  hourglass, resize arrows, ...). Before, both imports were no-ops and every
  program got the web's arrow. Hidden when the program hides its pointer
  (ShowCursor count < 0, SetCursor(NULL)) or paints its own
  (`mouse.hideCursor`: Moorhuhn, Diablo), and with the game pad up shown
  only while a finger is on the game.
  Hardware keys and the soft keyboard (`kbd:` keys) go to the guest as
  WM_KEYDOWN / WM_CHAR (F1-F12, arrows, Enter, Backspace, Tab included).
- Game controls (below) for screens with no keys.
- Deep link: `berrry://app.wine@full?app=sol&stats=1` opens a catalog
  program (downloading it first if needed), `exe=SOL.EXE` a staged one
  (`link-params` lists `app`, `exe` and `stats`; params are opt-in per app).


### The retained screen: one layer per window

Where the host has the layer engine (`uiTreeMode`), `wine@full` builds its
screen as a layer tree in `layout()` (`wineTree`), as wine-assembly's web
renderer keeps a back canvas per window; `layers=0` (and any host without
layers) keeps the painted path, everything flattened by `compose()`.

- `lib/_wine.js` keeps a version per top-level window (`gen`): a dirty site
  that names an hwnd (invalidate, paint_end, a surface upload, show,
  create, destroy, set_menu, a Glide present) bumps that window's top-level
  ancestor; one that does not (pointer, wheel, menu hover, capture move)
  bumps them all (`allGen`). The desktop and overlay surfaces have their own.
  Requests made while a picture is being built (the menu bar and dropdown
  paint call back into `paint_end`/`gdi_surface_upload`) are dropped, as
  `compose()` always did.
- `guest.layers()` returns the visible top-level windows in z order, each
  with a picture of its own size (its surface, DirectDraw surface at the
  client offset, GPU-stream frames and Glide read back into it), rebuilt
  only when its inputs changed; `pic.n` moves only then. Also the open
  dropdown (one picture over its rects), GPU frames no window claims, and
  the guest's desktop for a fitted view. `guest.frame` still works (a
  shot or `status`): it recomposes on demand.
- Layers, by z: our desktop/header (one canvas, its icon zones above it),
  the guest's desktop behind a fitted view, `win:<hwnd>` per window (deps
  = `pic.n`, the cut and the scale; hit `wine_win`), unclaimed GPU frames,
  the dropdown, the cursor (its own small card: moving the pointer moves a
  card), the pad (`lightAt` reads the window pictures under each key, since
  a layer has nothing under it), the chips/Start/task menus, the taskbar,
  dialogs. All cut, no transitions.
- A window drag changes its card's position only. On INK the dragged
  window stays where it was until the finger lifts (one refresh for the
  move); on VSYNC it follows the finger.
- A/B (`hosts/kindle/retained-diff.sh apps/tools/wine@full` with
  `BERRRY_RUNNER=hosts/kindle/artifacts/berrry-js-runner-host-wine --color
  --data-root build/wine/data --params '{"exe":"NOTEPAD.EXE","bootMs":"2500"}'`):
  0 px at 1640x2360 and 1084x2412 on both clocks, idle, with the File menu
  open, and after a window drag. At 600x800 the fitted view's scale is
  fractional and nearest-neighbour sampling from a window's own picture
  picks a different texel on a few columns or rows than sampling the whole
  frame (Notepad 74 px idle, 205 with a menu open; Minesweeper with the pad
  up at 1084x2412 ~2900 px, whole rows one texel off; no visible change).
  The pad's antialiased edges differ by at most 2 levels (drawn on a
  transparent layer, then blended). A translucent edge
  of the Start menu differs by 1 in one channel (21 px).
- Cost per frame outside the guest slice, Mac host runner, 1640x2360
  (painted -> layers): idle Notepad 6.6 -> 1.1 ms, dragging Notepad 7.2 ->
  2.3 ms (its picture is never rebuilt during the drag), SkiFree running
  beside the idle desktop 9.4 -> 6.1 ms, DDEX1 7.6 -> 3.9 ms. One window
  filling a 600x800 phone gains nothing (9.6 -> 10.2 ms): the window is the
  screen.

## Game controls

A touch screen with no hardware keyboard (the iPad, a touch-only phone)
cannot play Rodent's Revenge with taps alone, so the app draws the web
shell's on-screen controls (`lib/touch-controls.js`), with its look and
placement: translucent keys that float over the game in the screen corners,
the pad bottom-left and the buttons bottom-right unless the program says
otherwise.

```
+--------------------------------------------------+
|  icons      +----------------+                    |
|             | program window |                    |  new windows open
|             +----------------+                    |  above the controls
|                                                   |
|      (^)                                          |
|   (<)   (>)                         ( New game )  |  game shows through;
|      (v)                                          |  a held key washes
+--------------------------------------------------+  white and sinks
| Start | Rodent's Revenge     |  kbd R + | 12:00  |
+--------------------------------------------------+
```

- **Look** (the web's CSS, in CSS px times `env.scale`): keys
  `rgba(18,20,26,.30)` with a `rgba(220,220,215,.16)` hairline and
  `rgba(220,220,215,.72)` text with a dark 1 px shadow; arrows 56 px with
  radius 14 in a 168 px cross (glyphs ▲ ◀ ▶ ▼, 20 px); buttons 58 px pills,
  18 px side padding, 15 px semibold; Blobby's two arrows
  72 px; the edge pad (`dpad.edge`) four 50 px arrows on a 150 px plate,
  brighter because it lies on the map. Held: `rgba(255,255,255,.30)` with a `.55` edge, scaled to
  92 % (arrows) / 94 % (buttons). Drawn with
  `ctx.setAlpha` and antialiased round rects; no blur (the web's
  backdrop-filter).
- **Placement**: four corner clusters inset 18 px (16 at the top), 12 px
  apart; `pos` picks the corner, `row` stacks inward. They float: the view
  is not shrunk for them. On a portrait screen the bottom corners are the
  margin below the picture (a 640x480 game fitted on the iPad leaves ~670 px
  there). On a landscape screen a bottom cluster moves into the gutter
  beside the picture (the fitted view, or on the desktop the program's main
  window), centred when it fits and against the bezel when it does not, as
  the web's `_centerCornersInGutters` does. On the desktop
  `placeWindows(left, bottom)` opens a new window above the controls when
  there is room.
- **On a tablet** (short side 600 CSS px or more) the bottom corners are out
  of reach of the thumbs that hold it, so the bottom clusters of a game
  played on the pad (a direction control, or buttons in both bottom corners)
  are 1.2 times bigger, 28 px from the edge and centred at 60 % of the height
  in landscape, 72 % in portrait, there never over a picture that fits the
  full width. A mouse game's spare keys (Diablo's Map / Items) and the
  in-place buttons stay where they are. Native only so far: the web still
  uses the phone's places. Tests: winetest `padplace`.
- **Keys get arrows, not a joystick.** A game that reads keys sees all or
  nothing, so a round stick only pretended to be analog (dropped 2026-12-18);
  the disc is left to `stick`, which moves the mouse at a speed. The finger
  slides from arrow to arrow; with 8 ways it holds two only between them, level
  with an arrow is that arrow alone. `ways: 2` is a big left and a big right
  arrow (Blobby). The web's `dpadKeys` is the same. Tests: winetest `arrows`.
- **Esc** is a 40 px chip at the top left in every game, in line with the
  close / keyboard chips, whatever corner the catalog names.
- **The edge pad** (`dpad.edge`, the web's `style: 'edge'`) sends no keys: it
  holds the guest's cursor on that side of the picture, and puts it back when
  the finger lifts. Caesar III has no scroll keys, so its map moves only that
  way. The pinned site data (v779) still says plain arrows; `LOCAL` in
  `_controls.js` corrects it until the next pin.
- **What a program gets** comes from the web's per-app `touchControls`
  (site `lib/apps.js`), carried into the catalog as `controls` by
  `gen-catalog.js`: `dpad` `{ways: 2|4|8, repeat?, edge?, pos?, row?,
  up/down/left/right?: [vk]}`, `buttons` `[{label, vk: [vk], char?, tap?,
  mouse?, command?, pos?, lpos?, row?, w?, h?, size?, icon?, chip?, board?,
  fit?}]`,
  `stick` `{pos?, maxSpeed, exp}`, `zones` `[{rect, vk | mouse, label?,
  caption?, captionX?}]`, `crop` and `swipes`. Kept: the arrow pad (cross =
  4-way and repeating unless `hold: true`; any other style = held
  arrows, 8-way unless `ways` says), key buttons (several vks are held together,
  `char` also sends that WM_CHAR, `hold: false` or `char` makes a one-shot),
  mouse buttons (`mouseButton` 0/2 -> `mouse` 1/2, held at the guest's
  cursor), command buttons (`command: id`: each press posts one WM_COMMAND,
  wParam = id, lParam 0, to the topmost visible top-level window, the web's
  `_command`, through `guest.command`; no v701 app has one: Funtris' New
  game became F2), the `mouseJoystick` (DX-Ball, Ricochet, Jardinains: tilt =
  cursor speed, the web's curve), button `width`/`height`, round `size`
  buttons, `icon` glyphs (← → ↻), 40 px `chip`s, `landscapePos`, and:
  - **zones**: invisible regions of the picture (fractions of it, or of the
    `mobileCrop` table with `zonesOnCrop`) under the corner controls, a
    later zone on top: Pinball's flippers are its two halves with the
    plunger over the corner, Moorhuhn's Reload is the shells' strip (right
    button). A hairline shows them, a wash while held; a mouse zone carries
    its faint word; a `caption` names one from the margin below the picture
    (portrait only, when there is room).
  - **board buttons** (`pos: board-tl|tr`): on the picture's own corner at
    the web's measured circle `fit` (Pinball's nudges on the table).
  - **swipes** (Snake, Rodent's Revenge, Rattler Race, Chip's Challenge):
    the whole picture is a swipe field; a finger that travels 30 px sends
    one arrow keystroke for the long axis, a shorter touch is a click there.

  Not done: `command` buttons (the web's zoom toggle) and the view toggle.
  On a white margin a held key darkens instead of washing white.
- **Several fingers at once**, as on the web: the pad reads `env.touches()`
  (Android, iOS) and each finger belongs to the control it landed on, so a
  game can steer and fire together; keys and mouse buttons are counted, so
  the guest hears one come up only when the last finger holding it lets go.
  While a widget reads `env.touches()` the host keeps two fingers as two
  fingers instead of a pinch. A host without it (Kindle, the Mac runner)
  falls back to the kernel's one finger. Test: `tools/android/touch.mjs two`
  holds a second finger while the first stays down. 15
  programs have controls in site v701: Snake, Rodent's Revenge, Funtris (pad
  + New game), SkiFree (Fast, New game), Pinball (flippers, plunger, nudges,
  New game), Blobby Volley (pad on A/D/arrows + Jump), StarCraft, Diablo, RCT,
  SimCity 2000, the Quake / Half-Life / NFS demos, Moorhuhn.
- **When it shows**: on by default where `env.capabilities.touch` is not
  false and `env.system.hardwareKeyboard` is not true, for a program with
  controls. The Pad toggle (taskbar cross; `Pad` on a phone) hides or shows
  it and is remembered per program (`env.state.pad`); a program without
  controls gets a plain pad (arrows + Enter / Esc / Space) when turned on.
  `controls=0` hides it, `controls=1` shows it where it would not be by
  default (both in `link-params`).
- **Keys** go through `guest.key()`, the hardware keys' path, so both
  WM_KEYDOWN/UP and GetAsyncKeyState see them. As on the web: a repeating
  arrow sends a keystroke at once, again after 300 ms, then every 150 ms; a
  held control keeps its keys down until the finger lifts or slides to
  another direction (a diagonal holds two); every key stays down at least
  100 ms (a game that polls key state misses a shorter one).
- **Touch**: onInput hears about a finger only when it moves or lifts, so
  a finger held still on an arrow is read each frame from `fingerDown(env)`
  (stdlib), backed by the input kernel's `__runtime.finger()` (the zone the
  finger landed on, where it is now, its gesture id). onInput settles the
  end of the gesture (tap, dragend, swipe, cancel) and a tap shorter than a
  frame, which is still one keystroke, and keeps pad gestures from the
  guest's mouse. Each arrow is its own zone (`wine_pad_up` ... and
  `wine_pad_dpad` for the corners), buttons
  are `wine_pad_b<i>`.
  The guest's mouse takes a second finger too (two-finger tap / wheel,
  above).

## Catalog

`lib/_wine_catalog.js` is generated by `tools/wine/gen-catalog.js` from the
pinned site version (`WINE_SITE_VERSION` in `tools/wine/wine-assembly.lock`,
the one source of truth): the web desktop's `DESKTOP_APPS` from that
version's `lib/apps.js`, with each program's files, sizes and DLLs, and a
`why` for those that cannot run here. It lists only files the site answered
200 for, with their true sizes (the site gzips on the wire, so a HEAD's
content-length is not the size; the generator takes the site's
`lib/app-file-sizes.generated.js`, else counts a GET). Notes the generator
cannot derive go in `tools/wine/catalog-notes.json`. The web's touch settings come
along as `controls` (game controls, above) and `mouse` (`mode` from
`mobileTouch`, `relative`, `hideCursor`, `aimOnly`/`aim`, `tapHoldMs`,
`edgeInset`, `joystick`; read by `_mouse.js`): Moorhuhn and Marbles are
trackpads, Blobby, Diablo and DX-Ball direct, StarCraft and RCT keep the
cursor 8 px off the edge after a touch so the map stops scrolling. For an NE exe the
generator reads the module-reference table, marks the entry `win16: true`,
lists the referenced modules the site ships next to the exe (`NAME.DLL`,
`.VBX` or `.EXE`, by HEAD; system and emulated modules skipped) as
`win16Modules`, and adds them to `files`.

**Drift.** The catalog is a copy; nothing else notices when the web
changes. `node tools/wine/gen-catalog.js --check` writes nothing: it
regenerates in memory from the pinned site and lists the apps whose entries
differ from the committed file (`funtris: controls`), then compares the web
repo's committed `lib/apps.js` (`../wine-assembly` HEAD, or
`$WINE_ASSEMBLY_DIR`; its uncommitted work is ignored) with the pinned
site's, per app: desktop added/removed, `label`, `files`, `controls`,
`mouse`, `persistFiles`, `icons`, setup fields. Exit 1 on either drift, 0 in
sync or when the web repo or the site is not there (said so).
`test-events.sh` runs it last and prints a `WARNING` (not a failure).
Resync: catalog stale vs the pin -> `node tools/wine/gen-catalog.js` and
commit `lib/_wine_catalog.js`; web ahead of the pin -> once that web commit
is deployed to berrry.app, move `WINE_SITE_VERSION` (and the wasm URL and
sha256, "Pinned guest") in `tools/wine/wine-assembly.lock` to that version,
rerun the generator, and rerun the programs.

Fonts: the eight bitmap `.FON` strikes plus the open TrueType faces the web
mounts under Win98 names (`fonts/substitutions.json`: `TIMESBD.TTF` is
Liberation Serif Bold), taken from `fonts/subset/`, the CP1252 subsets the
browser loads (the full `fonts/liberation/` files are not published). A
missing face does not fail: the guest measures another font, and a dialog
sized in its base units comes out the wrong size. Diablo's menu dialog did
(576x507 instead of 640x480), and its fire logo, blitted at the art's own
pitch into a narrower window, turned into horizontal streaks.

`lib/_wine_apps.js` fetches a program on first open, one file at a time with
`env.http(..., {binary: true})`, checks each size and sha256 (see "Windows
content" below), joins files the site split
into `.partNNN` pieces, and writes `wine/apps/<id>/.installed` (`<site
version> sha256`) last; fonts land in `wine/fonts/`, icons in `wine/icons/`. Offline,
the error box says so (`netErrorText`); a cached program runs offline. The
guest's file reads go through `WineApps.fileReader`: full guest path, then
the name alone, then the fonts. DLLs a program brings load at boot as the
web does; `LoadLibrary` (yield 5) maps a cached DLL and its dependencies at
run time, and `FreeLibrary` is answered in place.

`tools/wine/fetch-apps.js` fills a data root the same way (default
`build/wine/data`, programs under `--max-mb 30`) for host tests.

### Windows content: what Berrry OS ships

None of it. The berrry-os repo and every published build (the APK, the
widget payload `scripts/release.sh` makes, the iOS app, the Kindle
extension zip, a bare-metal image built without `--wine`) carry no Windows
program, DLL, help file or Microsoft font. The berrry.wine site
(`wine-assembly-v<N>.dev.berrry.app`) hosts them, and app.wine fetches what
the catalog lists, on first open, into `data/wine/` on the device. What the
site publishes is the berrry-wine repo's decision (its
`tools/deploy-berrry.js`); where each program comes from (vendor demo,
shareware, archive.org item, torrent hash) is in its
[`sources.md`](https://github.com/vgrichina/berrry-wine/blob/main/sources.md),
which the download dialog names. Checked 2026-12-01: no `.exe`, `.dll`,
`.fon`, `.cpl`, `.scr` path and no blob starting with `MZ` (or a zip) in any
commit of this repo; `scripts/release.sh` refuses a payload with a PE file
or one of those extensions in it.

**Fonts.** The 36 font entries (28 files, 750,532 bytes) are all free:
the eight `.FON` strikes are generated from Wine's bitmap fonts (LGPL-2.1+;
Terminal from ANAKRON, OFL 1.1), `TAHOMA.TTF`, `TAHOMABD.TTF`,
`MARLETT.TTF`, `SYMBOL.TTF`, `WINGDING.TTF`, `WEBDINGS.TTF` are Wine's own
faces (LGPL-2.1+), the rest are Liberation and Comic Relief (OFL 1.1) under
Win98 file names. Each one's sha256 in the catalog equals the hash the
berrry-wine repo records in `fonts/README.md`, so no Microsoft font byte is
involved. They stay fetched like the programs rather than bundled: the same
bytes either way (no metric change), and app.wine needs the network for
its first program anyway.

**Integrity.** `gen-catalog.js` records the sha256 of every file it lists
(`h` on fonts and program files, `ih` on icons; a split file's is the
joined file's), read once from the site at generation time (streamed, cached
in `build/wine/cache/site-v<N>/sha256.json`; a regeneration at the same
version reuses the committed hashes, so `--check` downloads nothing).
`lib/_wine_apps.js` hashes each download before writing it (a split file:
part by part as they land, checked at the join) and refuses a mismatch:
the file is not kept, a split file's parts are deleted, and the download
stops with "Checksum mismatch for <file> (not kept)". An `.html` file
carries no hash: the site splices its own Open Graph tags into it. An
install from before the check (`.installed` holds the bare version) is
rehashed on its next open, 4 MB at a time, and marked; a file that fails is
deleted and fetched again (fonts are always rehashed once per session, 0.75
MB). Icons (`ih`) and the exe fetched only for its icon (`h`) are checked the
same way in `apps/tools/wine@full`; `tools/wine/fetch-apps.js` checks with
node's crypto and fails the run. QuickJS hashes about 3 MB/s on a Mac, so a
50 MB program adds a few seconds there and more on a phone.
`node tools/wine/test-catalog-hash.js` checks the download, refusal and
recheck paths against a fake catalog.

**Bare-metal images with `--wine`** (`tools/baremetal/mk-image.sh`) copy
the fetched programs onto the image's data partition: such an image holds
third-party Windows programs and is for local testing only. The script
prints a warning; never publish one (`docs/baremetal-berrry-os.md`).

**Your own copy (not built).** An import that takes a file the user owns
(Files, `/sdcard`, USB), hashes it, and stores it under `data/wine/apps/<id>/`
only when it matches a catalog entry's `h` would let a program run without
the site. It needs a file picker app.wine does not have (a `env.fs` browse
dialog in the Win98 desktop, about 150 lines) and is left until the site
stops serving a program.

### Store catalog

A store build (App Store / TestFlight) offers only programs whose licence
lets anyone redistribute them. `lib/_wine_licenses.js` classifies every
catalog id by hand (`license`, rights holder, where the terms were read);
`lib/_wine_apps.js` copies `license` onto each entry and, in store mode,
keeps only those that are `freeware` / `open-source` / `public-domain` with
`redistributable: true`. The rest are not on the desktop or in the Start
menu, `WineApps.app(id)` answers null for them (a `?app=sol` link, a route
restore or the remote opens nothing) and `download` refuses them before any
request. An id the table does not know is `unknown` and out, so a
regenerated catalog cannot put a new program in a store build by itself.

Staged programs (any `*.exe` in `data/wine/`, the user's own files) are
not catalog entries and stay in the Start menu and openable by `?exe=` in
both modes.

The mode, first of: `env.params.catalog` (dev: `vibe-testbed
'app.wine@full()' --params '{"catalog":"store"}'`), `env.system.wineCatalog`
(Apple hosts: `BERRRY_WINE_CATALOG=full|store` in the environment, else
`wineCatalog` in the app's `berrry-app.json`, from the manifest's
`features.wineCatalog`), else `full`. `release/apps/wine.json` says
`"wineCatalog": "store"`, so `scripts/build-app.sh wine ...` and
`scripts/release-ios-testflight.sh wine` build the store catalog; a DIY
build with everything: `BERRRY_WINE_CATALOG=full scripts/build-app.sh wine
mac|ios` (the variable overrides the manifest in `app-manifest.mjs`). The
full OS (app.wine inside Berrry OS) stays `full`.
`node tools/wine/test-catalog-licenses.js` lists the counts, fails on an
unclassified id and checks the mode switch, list, `app(id)` and refused
download.

Site v701, 47 programs: kept 1, excluded 46 (reviewed 2026-12-14: every
shipped readme/licence/about box read, plus the authors' archived pages).
Each entry in `lib/_wine_licenses.js` also carries `cat` (the class below),
`store` (keep / archive / ask / exclude) and, where found, `contact`.

| Class | n | Programs | Terms | Store |
| --- | --- | --- | --- | --- |
| (a) freeware, redistribution granted | 1 | EmPipe | `EMPIPEE.TXT` (Yutaka Emura, EmSoft): freeware since 1.20, "You can freely distribute EmPipe." | keep |
| (a) freeware, no explicit grant | 1 | CWordZap | Michael Crick's PAD file (wordzap.com, 2005): Freeware, "May be played without charge but not modified."; given away to recruit WordZap Deluxe players | ask (mica@crick.com) |
| (c) unmodified archive only | 1 | Blobby Volley | `Instructions.txt`: freeware; "blobby.zip is only allowed to be copied in unmodified state" (no commercial clause) | archive: only if the store app fetched the authors' blobby.zip, not loose files |
| (c) unmodified archive, no commercial products | 1 | DX-Ball | `readme.txt`: "Only the unmodified zipped file may be distributed"; no fee, no donations, not "in commercial products" | ask (Michael P. Welch; readme address dead, try Longbow Games) |
| (c) free copies, non-commercial | 3 | Heroes II demo, Quake II demo, Quake III Arena demo | 3DO: give copies "to your friends, as long as you don't sell it"; id (Q3 EULA): copies "free of charge for non-commercial purposes", EULA with each copy | exclude (rights now Ubisoft / ZeniMax-Microsoft) |
| (c) time-limited shareware | 4 | Funtris, Peaks, Pyramid, FourStones | Funpack Software, $35 via BMT Micro; the exes expire ("Your license has expired"); funpack.net allowed copying the installer, the site serves loose files | exclude |
| (d) personal use only | 1 | Blackjack (QuickBlackjack) | about box: "offered to you for personal use only" (Wesley Steiner) | ask (mail@wesleysteiner.com) |
| (d) commercial | 10 | Winamp, StarCraft demo, Diablo shareware, RollerCoaster Tycoon demo, Half-Life: Uplink, NFS II SE demo, NFS III demo, SimCity 2000 demo, Moorhuhn (1.0 retail), Hexen II demo | Blizzard, Hasbro ("not intended for duplication, mass distribution"), EA ("may not distribute copies"), Activision: no redistribution without consent; Winamp freeware with no grant | exclude |
| (e) Microsoft | 24 | Notepad, Calculator, Paint, WordPad, RegEdit, Task Manager, Sound Recorder, FreeCell, Solitaire, Cruel, Golf, Pegged, Rattler (snake), Rodent's Revenge, JezzBall, Taipei, TicTactics, Reversi, Minesweeper, SkiFree, Pinball, Spider, Marbles, Screen Savers (Plus!) | Microsoft programs. SkiFree's `ski32.exe` is Chris Pirih's own 1.04 build from ski.ihoc.net (licensed to Microsoft, no terms on his page) | exclude; SkiFree: ask Chris Pirih |
| (f) free, no terms | 1 | Bricks | `bricks.exe`: "This game is free, but donations are welcome." No copying terms on bricks-game.de | ask (webmaster@bricks-game.de) |

The `wep32-community` programs (EmPipe, Bricks, the Funpack four,
CWordZap, QuickBlackjack) come from one archive.org upload (`wep-32bit`),
not from their authors, so a grant has to be the author's own words
(EmPipe's readme is).

To move a program in, record the grant (`license`, `redistributable: true`,
`src`) in `lib/_wine_licenses.js` and add a row here.

#### Store games

Six free games from releases outside the wine-assembly site are listed in
`lib/_wine_extras.js`. The generator `tools/wine/gen-extras.js` stages the
projects' original release archives (URL + sha256 pinned in the script).
Entries use the catalog format plus `v` (changes with a program's files; the
`.installed` mark) and `loadable` (extra DLLs the guest may load). They are
offered in both modes, but only once the list has a `base` URL. **The base is
still empty**: nothing is uploaded, so a build shows 1 program in store mode
and 47 in full mode. With a base, it shows 8 in store mode and 54 in full mode.

| Game | Package | Terms (read in the files served) | Download | Runs (Mac, 2026-12-15) |
| --- | --- | --- | --- | --- |
| LMarbles 1.0.8 | its Windows zip with libsdl.org's SDL 1.2.15 and SDL_mixer 1.2.12 | GPL 2 or later, SDL LGPL 2.1, SDL_mixer zlib licence | 2,744,458 B | keyboard starts the tutorial puzzle. The cursor patch is in the pinned guest |
| Flight of the Amazon Queen | floppy data + ScummVM 0.11.1 | freeware with redistribution allowed with the readme intact and no fee for the game itself, ScummVM GPL 2 | 32,986,340 B | named journal saves and 7-minute autosaves |
| Beneath a Steel Sky | floppy data 1.3 + ScummVM 0.11.1 | same | 19,151,099 B | named saves and 1-minute autosaves |
| Lure of the Temptress | lure 1.1 + ScummVM 0.11.1 | same | 17,518,374 B | F5 saves by name during gameplay. F7 lists the named save |
| Tile World 1.3.2 | the Windows CCLPs archive with CCLP1, CCLP2, CCLP3 and the intro set | Tile World GPL 2, SDL LGPL 2.1, CCLP notices permit redistribution with contents intact | 7,192,847 B | keyboard selects a set and plays. Verified Key Pyramid, the first CCLP1-Lynx puzzle |
| NetHack 3.4.3 | official Windows zip, GUI launcher | NetHack General Public License; the matching full source accompanies the binary | 4,894,931 B | dungeon, inventory and command help on the Mac host runner |
| Liquid War 5.6.2 | official Windows zip with Allegro 4.1.12 | GPL 2 or later; Allegro giftware | 5,532,611 B | local match with mouse steering |

SDL's DirectX driver ignores Win32 key messages and reads buffered
DirectInput events. The host's `di_keyboard_buffer` now keeps transitions
until the guest reads them. File enumeration preserves the spelling of
new filenames, including the lowercase `.s` prefix that Amazon Queen
requires to recognize a named save. The two autosaving games start with
`-x`, which resumes the autosave and plays the intro when there is none.
Amazon Queen saves every 7 minutes because a save during its intro resumes
in the wrong place. Sound was measured in the three adventures and LMarbles
with `BERRRY_PCM_CAPTURE`.

Tile World uses SDL's windowed driver. The guest already updates
`WS_VISIBLE` and queues paint for `SetWindowPos`. The host now mirrors the
show and hide flags so the compositor can draw the window. The free level
sets are the only level data in the package. The generator excludes
`CHIPS.DAT`.

Tried and held back (`hold` in `gen-extras.js`, `--held` builds them for
another try; do not commit that list). Their licences are fine:

| Game | What happens |
| --- | --- |
| WinBoard 4.2.7 + GNU Chess 4 | The local guest patch implements `_ftime`. WinBoard then creates its anonymous pipes and fails when the Berrry host cannot start GNU Chess through `process_spawn`. |

**Licence duties.** The readme and licence files of each package are
installed with it, plus the notices of the libraries linked into ScummVM
(`C:\licences\`). The source archives are staged next to the binaries
(`src/`, listed in `source.html`): GPL 2 section 3 accepts source offered from
the same place as the binary, so upload both and keep both up. ScummVM's exe
has libmad 0.15.1b and libmpeg2 0.4.1 (both GPL) linked in; how the versions
were found is in the script. For NetHack, keep the complete matching
3.4.3 source archive alongside its binary package under section 3(a) of
the NetHack General Public License. The download box shows the credit and
the address of `source.html` with a Source button. A long press on the icon
opens the same information later.

```bash
node tools/wine/gen-extras.js            # stage build/wine-games/site/, write the list (--check: compare)
python3 -m http.server -b 127.0.0.1 -d build/wine-games/site 8101   # local test:
echo http://127.0.0.1:8101/ > <data>/wine/extras-base.txt           # overrides the base; hashes still checked
node tools/wine/gen-extras.js --base https://HOST/PATH/   # after the upload: checks every hosted file, records the base
```

The archives and the staged site stay under `build/`, which git ignores.

**Site data v779 (2026-12-18), 53 programs**; the guest wasm was not moved.
New: Heroes III, Caesar III, Age of Empires, Red Alert, Elasto Mania, GTA 2.
On the Mac host runner the first five open and reach a title screen or menu
(play, sound and saving not tried); GTA 2 exited with code 8 while
`d3ddll.dll` loaded, fixed the same day (next paragraphs). The
older programs were not rerun against the v779 data. Two generator rules came
with it: a name with spaces may be published with underscores
(`gta2_manager.exe`), and `vfsPaths` lists one file under several guest
paths (Heroes III's LODs, stored once per path). The six have no licence
review yet, so a store build leaves them out.

**Fixes after trying programs on the iPad (2026-12-18).** Guest patches
(`tools/wine/patches/`, lock tag `-p3`; the same fixes are in
wine-assembly): a dialog's first show exposes its whole client area
(SimCity 2000's newspaper was cut off), lines draw on 8 bpp surfaces (the X
on close buttons), a child window's frame is clipped to its parent (the
maximized city's title covered the menu bar). Host:

- **GTA 2 starts and plays**: a `Sleep` inside `DllMain` takes its time
  (`wine.sleep`, `callGuest`); `d3ddll.dll` waits for a thread that way.
- **Heroes III has music**: `SuspendThread` / `ResumeThread` work on the
  main thread. Miles' 5 ms timer thread suspends it around each mix and
  skips the mix when that fails, so every Miles game was silent.
- **Hexen II's walls**: GL frames are stored opaque; their alpha let the
  desktop colour through.
- **Winamp's About has its tabs**: a dialog takes size, place and style from
  its template, and `GetWindowRect` answers for controls too.
- **SimCity 2000's windows and cursor**: owned windows stay above their
  owner (`raiseGroup`), a hover sends `WM_NCHITTEST` and `WM_SETCURSOR`,
  Escape and the arrow keys work an open menu, and `wine.settle` asks
  thread 0 to stop before its next batch instead of hoping to catch it there.
- **The desktop is 1180x790 on an iPad in landscape** (2x), not 786x517
  (3x): `layout` takes the largest whole zoom that leaves 1024x768, never
  under the screen's own scale.
- **Pad arrows keep one colour**: they no longer follow the pixel under them.

Site v701: 47 programs. On the host runner (`test-events.sh`, catalog
scenario):

| Result | Programs |
| --- | --- |
| run and close cleanly | Notepad, Calculator, Paint, Regedit, Sound Recorder, FreeCell, Solitaire, Cruel, Golf, Pegged, Snake, Taipei, TicTactics, Reversi, Minesweeper, SkiFree, Spider, Pipe Dream, Crossword |
| run, close only by the 5 s end | Pinball, Marbles, Blackjack, Blobby Volley, Moorhuhn, SimCity 2000 demo, Winamp, Funtris, Peaks, Pyramid, Four Stones (About box first), Bricks, DX-Ball, NFS2 SE (needs DirectX 5 box) |
| fail | Task Manager (trap) |
| start their threads, then stop | NFS2 SE (missing Glide backend), NFS3 (files the demo lacks); see "Guest threads" |
| reach their menus on the GPU stream (GL owned by the guest, `gpu` scenario) | Quake 3 demo, Hexen II demo |
| blocked, with the reason in a box | screensavers (need the web's WAT module) |
| Win16, in the `games` scenario | Rodent's Revenge (board, F2 new game, arrow keys push blocks); JezzBall is in the catalog (`WEP4UTIL`, `CARDS`) but not driven by a test |
| not fetched by the test (> 30 MB or asked first) | StarCraft, Diablo, Heroes 2, RollerCoaster Tycoon, Quake 2 demo, Half-Life Uplink |

The catalog blocks a program only when a file it could load is missing:
shortcuts, docs and DOS batch files the site leaves out (Hexen II's
`H2 Ded DM.bat`, Quake 3's `extras/*.url`) are dropped
(`tools/wine/gen-catalog.js`). Paths fold a run of `\` into one, as
Windows does: Quake 3 lists `C:\\demoq3\*.pk3` and found nothing before.

The event test (`tools/wine/test-events.sh [WxH] [scenarios]`, runner
`dev/winetest@full`) drives Solitaire drags, Minesweeper click and flag,
Notepad typing / menu / close, SkiFree keys, launch-and-close of every
staged exe, the catalog pass above and a `games` pass (Blobby Volley
paints, Moorhuhn's title fills the view, Rodent's Revenge lays out its board
and moves on arrow keys after F2, Diablo shareware reaches its main menu;
each skipped as a pass when not fetched). Three passes run only when named:
`nfsaudio` (see Audio, "NFS sound"),
`diablosave` (about 3 min) makes a Warrior from an empty save dir, checks
Tristram is reached (shot: `wine/review-diablo-town.ppm` under the data
root), `saved/c/spawn_0.sv` is written, and a relaunch opens Select Hero
with him listed; `fsimports` calls the `lib/_wine_fs.js` imports directly
against a running Notepad. On a phone-sized screen it closes
with Alt+F4 and then Back (no taskbar). A `pad` pass drives the game
controls with a held finger (`_fakeFinger`, what `fingerDown()` reports on
a device): Rodent's New game is one F2, a held right arrow repeats (one
keystroke at once, 4-8 in a second, up after) and pushes the blocks, a quick
tap is one key, sliding from Up to Left follows the finger, the Pad toggle
hides and shows; Blobby's pad holds D (one key down for 1 s, no arrow keys)
and Jump holds W and Enter together. A `mouse` pass: Minesweeper with
`?mouse=trackpad` -- a drag of (5,-3) guest px moves the cursor (5,-3)
from wherever the finger starts, a measured drag puts it on cell 7,7, a
hold on cell 0,0 flags cell 7,7, a still finger (`_fakeFinger`) does
nothing at 300 ms and right-clicks at the cursor by 800 ms and adds nothing
on release, a tap on cell 0,0 opens the cell under the cursor, a tap then a
drag holds the left button; without the override it is direct (the cursor
goes under the finger); Moorhuhn picks the catalog's trackpad, its 640x480
picture is 1640x1230 centred in portrait (2075x1556 in landscape) and a
drag of (40,20) moves the cursor (40,20). Last runs at 1640x2360: threaded
`audio,games,pad,close` 50 pass / 0 fail with Heroes II music and the winmm timer thread; before it 48 pass / 1 fail with MIDI (the Pinball music threshold, since lowered; `audio` alone then 18 / 0); 132 pass / 0 fail with the audio pass (6 checks); before it 121 / 1 (Task Manager) with the mouse pass; before it 109 / 1;
before the pad 98 / 1; before them threaded
93 / 1, `WINE_SERIAL=1` 93 / 1 (the same). Before guest threads: 90 / 4
(WordPad, Task Manager, NFS3, `BELLHOP.EXE`).

## Audio

`lib/_wine_audio.js` ports the web's `host-audio.js` waveOut and its
DirectSound buffers/mixer. It is created by `_wine.js` and its imports
(`wave_out_*`, `voice_*`) replace the stubs. Every voice is mixed in JS into
one output stream: 44.1 kHz mono s16, 20 ms blocks (882 frames), written
through `_tone.js` (`Tone.stream`, `env.pcm` on iOS). Mono was chosen so the
PCMPlayer is unchanged; pan is stored, not heard. 3D properties are stored and
read back, nothing more. The mixer runs on the JS thread, with the guest
(`guest.audio.pump()` from the app's frame, the threaded serve loop and
`runSlice`; while a voice is live a serve turn is capped at 8 ms so the
mixer is never starved).

- **Clock**: `env.pcm.status().frames` (frames the player has played) is the
  clock. It is sampled at most every 4 ms and extrapolated on the wall clock
  in between, clamped to the frames written and never backwards. The mixer
  keeps the output's own `lead` (AAudio's buffer on Android: ~200 ms on the
  A142; 0 elsewhere) plus a margin ahead: at least 3 blocks (60 ms), or the
  longest recent gap between pumps plus 20 ms (`leadFrames`: the gap
  envelope decays 1 ms a second and is capped at 200 ms). On an underrun
  the write position jumps to the play position. Measured lead (written
  minus played): 69 ms on the host and the iPad, 320-330 ms on the A142.
- **waveOut**: open, write, close, reset, pause, restart, getPosition,
  setVolume. A written buffer is decoded (8/16-bit, 1/2 channels, any rate)
  to mono float when it is written and resampled linearly when mixed.
  `WOM_DONE` fires when the clock passes the buffer's end. It sets
  `WHDR_DONE`, clears `WHDR_INQUEUE`, then signals by the callback type: an
  event (`CALLBACK_EVENT`), `MM_WOM_DONE` posted to a window, or a function
  (`CALLBACK_FUNCTION`). A function callback is queued in C and called by
  guest thread 0 at its batch boundary (`env.wine.threads.waveCallback`), or
  before the next inline run (`fireWaveCallbacks`). The position follows the
  clock (per-voice anchors: which source frame was mixed at which output
  frame).
- **DirectSound**: a one-shot buffer is copied at Play; its play cursor
  follows the clock. A looping buffer is a ring read live from guest memory,
  as in the web's worklet: an Unlock just refreshes it. Its play cursor is
  the mixer's read position (`ringCursor`), as the web's is the worklet's,
  not the heard clock, and the write cursor is play plus 15 ms (the WAT's
  rule). Volume (dB) and frequency apply. Notification positions fire the
  web's way (`notifyPump` crossings, `0xFFFFFFFF` on stop), on the same
  cursor.
- **Off**: `?audio=0` leaves the stubs in place. A host without `env.pcm`
  (Android has `_tone` on AudioTrack, but not this stream yet; Kindle has
  nothing) mixes against a silent clock, so positions and callbacks still
  advance.
- **Stats**: with `stats=1` the perf line adds `audio=pcm voices=live/total
  lead-ms mix-ms/block max underruns frames stale late pump-gap-max`. A 1x1
  zone `wine_stat:...` carries the same numbers for XCUITests, with `sl=`
  (stale ring blocks in the window) and `T=u/s/g/w/l`: the program's totals
  of underruns / stale ring blocks / pump gaps over 70 ms / refused PCM
  writes / late ring rewrites. `guest.audio.totals` holds them in JS.
- **Output queue**: `env.pcm.write` keeps up to 64 writes in flight on
  Android (`pcm_android.c` `MAX_PENDING`) and on iOS (`PCMPlayer.m`). It
  was 8: the lead is ~7.5 blocks on the A142, so every few writes one was
  refused (`PCM queue is full`) and a 20 ms block was lost.

Measured (mix ms per 20 ms block, 1 ms clock, averaged):

| Program | Where | What plays | mix ms/block | lead | underruns | fps audio=0 / with sound |
| --- | --- | --- | --- | --- | --- | --- |
| Winamp 2 (`out_wave.dll`, `C:\DEMO.MP3`) | host | waveOut 22050 Hz stereo 16-bit, event callback; WOM_DONE 13/s, position +90.6 KB/s (88.2 nominal); PCM rms 1953 | 0.23 | 69 ms | 0 | - |
| Moorhuhn (DirectSound) | host | 11 plays, 2 of 9 voices live; PCM rms 7097 | 0.39 | 69.6 ms | 0 | - |
| Moorhuhn (menu) | iPad | 11 plays, 2-3 of 9 live; frames +88.4k per 2 s | 0.16-0.41 (max 1) | 68.6-69.8 ms | 2 in 20 s | 16-19 / 28-30 |
| Diablo shareware (menu) | iPad | 2-3 plays, 1 live | 0-0.10 | 68.6-69.5 ms | 1 in 30 s | 13-15 / 13-21 |

On the iPad, `env.pcm` frames advance at 44.1 kHz in both games. Moorhuhn
runs faster with sound because the 8 ms serve cap gives the guest more and
shorter turns. That is a scheduling effect, not a cost of the mixer.

### NFS sound: the ring cursor and the output queue

The Need for Speed II SE and III Glide demos stream their whole mix through
looping DirectSound rings (NFS2SE: one 22050 Hz stereo ring of 163840 bytes;
NFS3: 35264 B stereo plus 33748 B mono, and a third on the A142). They
glitched on every target. Two causes, both measured with winetest
`nfsaudio` and the iPad's `testNfsAudioLong`; GL busy, SYNC wait (0%
throughout) and presents/s did not track either.

1. **Ring cursor on the heard clock (all hosts).** The mixer reads a ring
   from guest memory when it mixes, a lead ahead of what is heard (69 ms on
   the host and iPad, ~280 ms on the A142), but GetCurrentPosition reported
   the heard position. The game refilled from play + 15 ms on, i.e. into
   bytes already mixed, so the output played the previous lap there:
   15662 `late` rewrites in 5 min on the host (NFS2SE) and 8000-10000 on
   the A142 (the byte counts in the table count a byte again each time it
   is rewritten, so they exceed the 5.3 MB/min stream). The web's cursor
   is the worklet's read position; ours now is the mixer's (`ringCursor`).
   On the host the mix's clicks dropped from 754 to 83 (NFS2SE, 268 s).
2. **Output queue cap (Android).** `env.pcm.write` refused a 9th write in
   flight (`PCM queue is full`). The mixer keeps AAudio's lead plus a block,
   ~7.5 blocks on the A142, so every few writes one 20 ms block was dropped
   and AAudio ran dry: 9-11 underruns a minute. The cap is 64 now (iOS
   too, though the iPad's 69 ms lead never reached 8). With only that
   change (`audiolegacy=1` on the new .so) AAudio underruns went to 0 and
   the late rewrites stayed.

The lead also grows with the recent pump gaps (`leadFrames`), which the
iPad's occasional 80-100 ms JS-thread gaps need; the cost is latency only
(A142 lead 280 -> 350 ms).

Measured, 5 min held gas per demo (legacy = the old rules, `audiolegacy=1`
or, on the A142, the old .so too). Underruns: the mixer's on host and iPad,
AAudio's on the A142 (from VibePCM, excluding the stream's teardown).

| Target | Demo | legacy: underruns/min, refused, late rewrites, stale blocks | fixed |
| --- | --- | --- | --- |
| host 1640x2360 | NFS2SE | 0.4, 0, 15662 (18.5 MB), 471 | 0, 0, 0, 0 |
| host 1640x2360 | NFS3 | 60* , 0, 281 (257 KB), 41 | 1.0*, 0, 2 (6 KB), 44 |
| A142 | NFS2SE | 11.2, 20, 8182 (80.7 MB), 0 | 0, 0, 4 (2.9 KB), 7 |
| A142 | NFS3 | 8.8, 14, 10096 (106.7 MB), 0 | 0, 0, 1 (0.9 KB), 2 |
| iPad portrait | NFS2SE | 1.7, 0, 4960 (3.1-min run), 651 | 0.8, 0, 292 (see below), 1 |
| iPad portrait | NFS3 | 2.3, 0, 3698 (3.1-min run), 857 | 0.6, 0, 0, 2 |

\* host runner stalls (pump gaps of 0.4-1.4 s in sync mode, a loaded Mac),
not the mixer. The iPad's 292 late rewrites in NFS2SE all came after its
frame rate fell from 22 to 9 fps (t = 144 s): with the cursor on the mix,
a rewrite is late only when the mixer moved on between the game's
GetCurrentPosition and its write, which slow frames make likelier (the
A142, at 2-5 fps, had 1-4 a run, under 3 KB). The iPad stat zone has no
byte count, so their size there is not measured.

The executor is not a cause: it is what lets the demos race at all (with
`BERRRY_GPS=0`, or the v701 guest, Glide does not start), and GPU stream
presents/s did not move with the underruns.

Run: `WINE_PARAMS='"nfssec":"300","pcm":"1"' tools/wine/test-events.sh
1640x2360 nfsaudio` on the host; on a phone
`berrry://app.winetest@full?run=nfsaudio&nfssec=300&pcm=1` (params
`nfsapps`, `nfsmenu`, `nfsmaxur`, `dscursor`, `audiolegacy`); on the iPad
`-only-testing:BerrryUITests/WineControlsTests/testNfsAudioLong` with
`TEST_RUNNER_NFS_SECONDS`, `TEST_RUNNER_NFS_EXTRA=&audiolegacy=1` for A/B.
The check fails on late rewrites over 4 KB a minute, stale blocks over 1%,
any refused write, or underruns over `nfsmaxur` (6) a minute.

### The native mixer (`engine/wine/wine_audio.c`, default; `audiomix=js` for the old one)

The JS mixer runs on the JS thread, so any JS-thread gap is a gap in the
mix. Measured with `jsprof=1` (`apps/tools/wine@full/_jsprof.js`): on the
A142 the pump gaps over 70 ms were 71-88 ms (chrome 10-35, controls 7-16,
host present/timer 18-45, guest slice 1-6 ms, no GC); on the iPad 10-11
gaps over 70 ms per 3 min, worst 111-115 ms, 0.6-1.0 underruns a minute.

`engine/wine/wine_audio.c` is the same mixer in C (voices, waveOut headers,
looping rings read live from guest memory, notifications, WOM_DONE,
resampling, volume, MIDI through `engine/midi.c` into the same mix) on its
own thread (5 ms wakes, 882-frame blocks, host `pcm_*` hooks in
`berrry_host.h`: AAudio stream in `pcm_android.c`, AVAudioSourceNode in
`PCMPlayer.m`, a clock on the host runner). Its thread is boosted
(`pcm_thread_begin`: nice -16 on Android, QoS USER_INTERACTIVE on Apple).
The `voice_*`/`wave_out_*` imports are answered in C on whichever guest
thread calls them (`tools/wine/gen-bind.py` `native_audio`); events and
wave callbacks fire after the mixer lock is dropped; the t0 lock is never
taken. JS keeps control only (`env.wine.audio`: start/stop/stats/capture/
midi feed). `lib/_wine_midi.js` feeds MIDI events 0.4 s ahead.

Two more changes came with it:

- **File reads in C** (`engine/wine/wine_fs.c`, `env.wine.fs`): NFS II SE's
  sound thread reads its music between GetCurrentPosition and the ring
  write, 320-480 ReadFile RPCs per 10 s, each waiting 3.6-4.5 ms (max
  30-64 ms) for the JS thread. `lib/_wine.js` now attaches every open
  non-lazy file's bytes to C; ReadFile/SetFilePointer/GetFileSize on a
  guest thread never wait for JS.
- **Cursor ahead after a late rewrite** (`ring_cursor`, `dsahead=0` turns
  it off): the same thread also mixes the music itself and some blocks
  take ~75 ms of its CPU on the A142 (thread CPU time = wall time, guest
  EIP spread over its own code), longer than the 15 ms the write cursor
  gives it. A late rewrite moves the looping ring's reported cursor ahead
  of the read by the lag seen + 20 ms (max 150 ms): one late rewrite per
  run instead of 100-170 a minute.

- **Interpolated cursor** (`ring_cursor`, `dsab=gplerp:0` turns it off).
  A looping ring's play cursor is the mixer's read position, which moves a
  block (20 ms) at a time. Reported as is, it sent NFS II SE's sound thread
  into ever longer mixing runs on the A142: its CPU climbed from 25% to
  100% over 90 s of held gas, ending in 1.5 s runs between two cursor reads,
  all inside a critical section that the render thread then spun on
  (EnterCriticalSection, yield 9 at the import thunk, 45% of its time).
  Presents fell from 12/s to 1-3/s. The JS mixer hid this because its slow
  round trip (about 7 ms per GetCurrentPosition) paced the thread; native
  answered at once. So the cursor now advances with the clock between
  steps, never past one block and never backwards. Measured over 2 min:

  | A142, NFS II SE, presents/s at t=10 / 50 / 90 / 110 s | sound thread CPU |
  | --- | --- |
  | JS mixer: 6.4 / 7.2 / 8.7 / 5.3 | 25% (+52% waiting on JS) |
  | native, stepped cursor: 12.6 / 9.8 / 2.8 / 2.5 | 26% rising to 84% |
  | stepped + 7 ms sleep per read (`gpdelay`, removed) | 1.3 at the end | 80-90% |
  | stepped + 1 ms sleep when unchanged (`gpyield`, removed) | 1.2 at the end | 92% |
  | native, interpolated: 9.8 / 9.7 / 9.7 / 9.8 | 35%, flat |

  No lock is held across the native call (wine_threads.c takes the t0 lock
  only on thread 0's runner), so the drop-the-lock idea did not apply.

`env.wine.threads.profile(true|false)` samples every guest thread every
2 ms: its state (run, wait on handle, sleep, rpc, idle, t0 lock, yield,
send, audio) and its guest EIP. `status(true).prof` reports and resets the
tallies; winetest prints them with `nfsprof=1`.

Measured, 5 min held gas per demo (underruns/min, late rewrites, stale
blocks, lead):

| Target | Demo | JS mixer | native |
| --- | --- | --- | --- |
| host | NFS2SE | 0.2, 0, 2, 69 ms | 0.4, 2, 5, 180 ms (ahead 110) |
| host | NFS3 | 0.4, 1, 8, 70 ms | 0.4, 2, 3, 70 ms |
| host, jsstall=300/5 | NFS2SE | 14.6, 3, 23 | 0.6, 0, 0 |
| host, jsstall=300/5 | NFS3 | 11.8, 1, 1 | 1.2, 7, 729 |
| A142 | NFS2SE | 0, 2, 0, 342 ms | 0, 1, 82, 317 ms (ahead 125) |
| A142 | NFS3 | 0, 1, 0, 330 ms | 0, 0, 0, 306 ms |
| A142, interpolated cursor | NFS2SE | | 0, 0, 0, 317 ms; 9.0-12.6 presents/s |
| A142, interpolated cursor | NFS3 | | 0, 0, 0, 309 ms; 4.8-6.7 presents/s |

Host underruns in both columns come with whole-runner stalls of 120-230 ms
(pump gaps on the mixer thread too). Params: `audiomix=js|native`,
`audiolead=MS`, `dsahead=0`, `dsab=k:v,...` (native start() knobs),
`nfsprof=1`, `jsprof=1`, `jsstall=MS/EVERY_S` (winetest
copies them), `nfstrace=1` (winetest dumps `env.wine.audio.trace()` after
a late rewrite; `nfstrace=2` dumps it every 10 s).

### The MIDI synth (`env.midi`)

The synth is engine C (`engine/midi.c`), so every host has it
(`capabilities.midiSynth`). It runs on vendored TinySoundFont and
TinyMidiLoader (`engine/vendor/tinysoundfont/`, see NOTICE.md). It has no
clock or thread of its own: the JS mixer sends each message when it is due
and pulls samples into its block accumulator.

| Call | What it does |
| --- | --- |
| `load(absPath) -> id` | Opens a synth on an `.sf2`. Returns an id > 0, or 0 with `error()` set. Output is 44.1 kHz mono. |
| `send(id, status, d1, d2)` | Applies one channel message immediately: note on/off, CC (7/10/11/64/120/121/123, bank select, RPN bend range), program change, pitch bend. Channel pressure and poly aftertouch are ignored. Channel 10 (index 9) uses the drum bank. |
| `sysex(id, bytes) -> 1/0` | Handles GM on (1/2), GS reset and XG reset (all channels back to the GM power-on state, drums on 9 again) and GM master volume. Anything else returns 0. |
| `reset(id)` | `midiOutReset`: all sound off, controllers reset. Programs are kept. |
| `render(id, out, offset, frames) -> voices` | Adds `frames` floats into the `Float32Array` from `offset`, clipped to its length. Does not allocate. |
| `gain(id, g)` | Output multiplier, applied at mix time, so it also changes notes that are already sounding. |
| `close(id)` | Frees the synth. |
| `parseFile(bytes)` | Takes an SMF (format 0/1) or RIFF RMID and returns `{ms: Float64Array, msg: Uint32Array, lengthMs}`: channel messages only, `status \| d1<<8 \| d2<<16`, time in whole ms with the tempo map applied. Returns null for anything else. |
| `voices(out, voices, startFrame, gain) -> live` | Not the SoundFont synth: mixes wavetable voices (`{start, end, phase, step, env, envMul, attack, table: Int16Array, amp}`, Q16 phase with linear interpolation, decaying envelope) into the `Int16Array` `out` (its frame 0 = `startFrame`), saturating, and writes `phase`/`env` back. Returns how many voices still sound after `out`. `app.chords` uses it so its synth keeps up on bare x86 under TCG. |

- **Level**: `gain` 1.0 puts a dense GM arrangement (7 parts plus kit, CC7
  100, velocity 96, TimGM6mb) at -17.5 dBFS RMS with peaks at -5.5 dBFS.
  That is just under typical game sound effects and leaves headroom before
  the mixer's clip.
- **Cost**: each synth has 64 preallocated voices. When they are all in use,
  a new note takes the voice that is furthest into its release. Measured on
  the Mac (M-series, -O2): 0.145 ms per 882-frame block with 18 voices, and
  0.48 ms with all 64.
- **Memory**: a bank is decoded once per path and cached for the process
  (about 2x the `.sf2`). Each synth is a `tsf_copy` of it, so a JS reload
  that skips `close()` leaks only voices and channels, not samples.
- **Test**: `bash scripts/test-midi.sh` (`engine/tests/midi_test.{c,js}`)
  runs the binding without a host. It fetches TimGM6mb.sf2 into
  `build/midi-test/` once.

### MIDI (`lib/_wine_midi.js`)

With `env.midi` the guest gets one MIDI device (`midiOutGetNumDevs` 1;
without it 0, as before). It ports the web's MCI sequencer / MIDI bridge in
`host-audio.js`: `midiOut*` (open with a window, function or event callback,
short and long (SysEx) messages, reset, volume), `midiStream*` (open,
`MIDIPROP_TIMEDIV` / `MIDIPROP_TEMPO`, `MIDIEVENT` buffers in ticks with
`MEVT_SHORTMSG`, `MEVT_TEMPO`, `MEVT_NOP`, `MEVT_LONGMSG`, restart, pause,
stop, close) and the MCI sequencer (`.mid` / `.midi` / `.rmi`, a
`sequencer!file` element or type `sequencer`: open, play from/to, stop,
pause, resume, seek, set time format milliseconds, status length / position
/ mode / time format, close). Each device has its own synth.

- **Timing**: the messages are placed on the mixer's output clock (the one
  waveOut positions use), and `render()` is split at each message's frame, so
  timing is sample accurate. A message sent now plays at what is heard now
  plus the mixer's lead (about 60 ms). Stream and song events are placed from
  their own tempo and division the same way.
- **Callbacks**: `MOM_OPEN` and `MOM_CLOSE`; `MOM_DONE` when a buffer's last
  event is heard (not when it is queued or mixed); `MOM_POSITIONCB` (with
  `MIDIHDR.dwOffset`) when an `MEVT_F_CALLBACK` event is heard;
  `MM_MCINOTIFY` SUCCESSFUL at the end of a song, SUPERSEDED when a new play
  replaces a pending notify, ABORTED on stop, seek or close. The web has
  none of the last two; it posts `MM_MCINOTIFY` only for cdaudio.
- **SoundFont**: GeneralUser GS v2.0.3 (32.3 MB, NOTICE.md), fetched once
  into `data/wine/midi/` from its project's GitHub at a pinned commit, in
  2 MB HTTP ranges (`env.http` holds at most 8 MB on some hosts), hashed a
  part at a time as they land (QuickJS does about 3 MB/s on a Mac), joined,
  and checked for size and sha256 before it is kept. It is part of the download
  of a catalog program known to play MIDI (`MIDI_APPS` in `_wine_apps.js`,
  with the usual size question). Any other program that opens a MIDI device
  starts the fetch in the background. Until the file is there (or offline)
  every device runs silent with the same timing and callbacks. Each device
  keeps its channels' programs and controllers and replays them to the synth
  when it comes, so a song that is already playing comes in with its
  instruments. `params.soundfont` uses another `.sf2` by host path (the
  tests).
- **Measured** (host runner, 1640x2360, GeneralUser GS; `audio` pass):

| Program | What plays | Music heard (MIDI alone) |
| --- | --- | --- |
| 3D Pinball | MCI sequencer, `PINBALL.MID` with notify, after Options > Music (off by default) | 6.2 s of 8, rms 4971; F2 aborts the notify (2 `MM_MCINOTIFY`) |
| SimCity 2000 demo | MCI sequencer, `SOUNDS\10001.MID` with notify, at start | 10.3 s of 10, rms 7947 |
| DX-Ball | `midiStream`, CALLBACK_FUNCTION, 25 buffers of 341 events at its title | rms 1876; 25 `MOM_DONE` when it closes the stream |
| Heroes II demo | Miles (`MSS32.DLL`): `midiOut` (no callback), 240 setup messages, then the menu's XMI song from its 5 ms `timeSetEvent` service | 11.7 s (launch plus 10 s at the menu), rms 1336; 469 short messages |

- **Heroes II and its saved Music Volume**: Heroes writes `Music Volume` 0
  to its registry key (`HKLM\SOFTWARE\New World Computing\Heroes of Might
  and Magic 2 Demo\1.0`) when it finds no MIDI device, and on later runs it
  never starts a song, device or not. Every run before `env.midi`
  (`midiOutGetNumDevs` 0) saved that 0 into `registry.json`, so with MIDI in
  place Heroes still opened the port, sent Miles' channel setup and nothing
  else, while its timer ran (`dbg_mm_timer`: the 5 ms slot's last tick moved
  about 2 s every 2 s). With the value gone it writes its default (1) and
  plays. The app now marks each saved registry `@host: {midi: 1}` when
  `env.midi` exists; a file without the mark loses the values in
  `WineApps.midiOff` (`MIDI_OFF` in `_wine_apps.js`, only Heroes' so far)
  when it loads on a host with a device, so the program detects again. A
  user's own 0 saved with a device stays. `audio.midi.heroes` starts from
  such an old registry.
- **winmm timer thread**: `loadExe` calls `set_mm_timer_thread_mode(1)`, as
  the web's browser and `test/run.js` do: the first `timeSetEvent` starts a
  winmm timer guest thread that runs the callbacks, instead of the main
  thread's pump. Heroes plays either way (11.3 s with the old mode, 12.3 s
  with the thread, same 10 s run); `opts.mmTimerThread === false` keeps the
  old mode for A/B.

Not here yet:

- A CALLBACK_FUNCTION from a MIDI device on a threaded guest (the default
  on 64-bit hosts). Thread 0 must run it at a batch boundary, like
  waveOut's (`env.wine.threads.waveCallback`), and that queue only knows
  `WOM_DONE`. The JS side calls `env.wine.threads.midiCallback(handle, hdr,
  cb, instance, msg)` when the host has it. Until then such callbacks are
  dropped (logged once and counted); inline mode (`WINE_T0_THREAD=0`) runs
  them between slices. DX-Ball plays anyway.
- `mciSendString` "notify": the guest keeps the hwnd for MCIAVI and does
  not pass it to the host, so the string form posts no `MM_MCINOTIFY`.
- `midiStreamPosition` (no import in the guest), SMPTE time division,
  `MCI_WAIT` (play returns at once), and time formats other than
  milliseconds.
- `env.midi.load` opens its path as given. On Android that is the real
  `/sdcard/berry-os/vibe/data/...` path. Hosts that map the data directory
  elsewhere (iOS, the host runner's `--data-root`, Kindle) need the engine
  to resolve the path the way `env.fs` does (`fs_resolve`); until then they
  play silent unless `params.soundfont` names the file.

Not done:

- MCI CD audio.
- waveIn (recording).
- `PlaySound`/`sndPlaySound` and `beep_*`.
- The mixer volume API (`mixer*`, `auxSetVolume`).
- Audible pan and 3D: output is mono.
- Android output: `env.pcm` streaming is not wired there yet, so it runs a
  silent clock.
- The iPad Winamp run: its first-run "User information" dialog does not
  close from a tap on its close box or from Escape in the XCUITest. On the
  host the test closes it by posting `IDCANCEL`.

## Remote control (`vibe-data wine`)

A Mac-side agent can see and drive the running program without a human:
`providers/wine/index.js` behind the `claude_bridge` (`scripts/vibe-data`;
`--ios` over afcclient for the iPad, `--adb` for an Android phone, plain on the
phone itself; `--host <ip>` over Wi-Fi through the network bridge,
`engine/bridge_net.c`, ~20 ms a call instead of seconds; transport, how to
enable it and its security posture in `docs/ios-berrry-os.md`, "Remote
control"). It
`require`s the wine app's own module, so it acts on the guest the screen runs,
through the same calls `dev/winetest@full` uses (`guest.key`, `typeChar`,
`pointerDown/Move/Up`, `wheel`). Coordinates are guest pixels.

```sh
vibe-data --ios wine open   --app quake3_demo --stats 1  # push app.wine@full with those params
vibe-data --ios wine status   # id, alive/exited/fatal, title, windows, screen, view,
                              # mouse, fps, stat (wine_stat:... gps=), gps (gl=gpu/sw), perf line
vibe-data --ios wine key    --key Down                 # tap (down, up 100 ms later; --holdMs)
vibe-data --ios wine key    --key Enter --action down  # down | up; --vk 0x0D; --alt true
vibe-data --ios wine key    --text "idkfa"             # one tapped key per character
vibe-data --ios wine mouse  --x 320 --y 240 --action click   # move|click|down|up|wheel; --button right
vibe-data --ios wine mouse  --dx 40 --dy 0             # relative move from the guest's cursor
vibe-data --ios wine shot   --pull /tmp/shots          # PNG of what the app shows (--area view);
                              # --area screen|window, --format ppm, --path wine/shots/x.png
vibe-data --host 192.168.1.20 --ios wine status       # the same over Wi-Fi (token via USB once)
vibe-data --host 192.168.1.20 wine shot --pull /tmp/s # --inline: the PNG rides in the reply
```

The Mac host runner serves the bridge too: `--interactive` without evdev runs
a headless loop (timers, http, layer frames, bridge queries) until
`--duration-ms` or Ctrl-C, so a widget (a wine program) can be driven the same
way with no device:

```sh
BERRRY_BRIDGE_PORT=8765 BERRRY_BRIDGE_BIND=local BERRRY_JS_MEMORY_MB=256 \
  hosts/kindle/artifacts/berrry-js-runner-host-wine \
  --stdlib os/lib/_stdlib.js \
  --module-root os --w 1640 --h 2360 --color \
  --data-root build/wine/data --params '{"exe":"SKI32.EXE"}' --interactive \
  os/apps/tools/wine@full/index.js &
node scripts/vibe-data --host 127.0.0.1 --token-file build/wine/data/bridge.json wine status
```

(The host runner is the Kindle host, an e-ink panel: the guest runs 250 ms
slices there, so a call waits up to one slice; ~5-9 ms when it lands between
them.)

With no program running every method answers `{"running": false, ...}` (the
last boot error and note included). A tap's release and each typed
character after the first go through the app's `_test.later` queue, run from
its render: they land only while the wine screen is drawing. `shot` copies
the last composed frame (`guest.frame`, GPU stream and Glide frames included)
into a stored-deflate PNG (no zlib in the engine) under the data dir, and
`--pull DIR` copies it to the Mac. `--inline` (added by vibe-data for
`--host --pull`) returns the PNG in the reply instead (`data: {$bytes}`, named
by `name`; nothing is written unless `--path` is given too).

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
- **Glide speed**: `lib/_wine_glide.js` ports the web's software Glide path
  (`glide-backend` + `glide-software`, pixels drawn by the guest's own
  `d3d_software_*` rasteriser, compiled pixel programs cached per combiner
  state). NFS II SE and NFS III reach their races, but 3D runs about 2 fps on
  the Mac host (~90% in `d3d_software_step`); a native or GPU raster is next.
  Not ported: the worker/async render path, `d3d_software_samples`.
- **Stubs Moorhuhn calls**: `process_ctl(11)`.
- **One program at a time**: no overlapping programs from two exes.
- **Catalog extras the web applies at boot**: `startupIni` seeding and
  `workingDirectory` beyond resolving relative paths are not applied yet
  (`args`, `environment`, `colorDepth`, registry seeds are).
- **iOS tap tests**: the game pad and the trackpad mouse have XCUITests
  (`hosts/ios/Tests/WineControlsTests.swift`, both passed on the iPad: New game,
  then a still 1.5 s hold on the right arrow pushes Rodent's blocks, the
  board stays put after the finger lifts, the Pad toggle hides and shows;
  Minesweeper with `mouse=trackpad`: drags move the drawn cursor, a long
  press flags a cell at the cursor and a tap opens a cell at the cursor,
  never under the finger; Moorhuhn: no keyboard at launch, the toggle shows and hides
  it, the close chip brings the desktop back, no keyboard on relaunch); other desktop taps, menus and keys were tested on the Mac host runner and in
  the V8 reference host. The run needs Settings > Developer > Enable UI
  Automation and someone at the iPad for its Touch ID prompt.
- **Game controls**: no `command` buttons, swipes, icons, view toggles or
  in-picture zones from the web's `touchControls` yet; one finger at a time
  on hosts without `env.touches()` (Kindle).
- **GL/Glide/D3D9 replay** (above). D3DIM offload to the GPU.
- **Writes** last only for the session (in memory), except the registry
  and the catalog's `persistFiles`; `.ini` reads give defaults. Change
  notifications never fire. MCI plays MIDI only (no AVI, no CD audio).
- **Audio**: waveOut, DirectSound and MIDI play (see Audio); MCI CD, waveIn,
  `PlaySound` and beeps are stubs.
- **Guest threads**: done (above). Not yet: thread priorities as scheduling
  hints; `SuspendThread` of a running thread takes effect at its next run
  slice boundary, not mid-slice.
- **Device runs**: the iPad runs (above). Android and Kindle builds link but
  have not been run on hardware (see "Targets" for what to check first).
- **Hot reload**: a JS reload drops `_wine.js` state but the native instance
  lives on; the app re-instantiates (destroying the old one) on next boot. A
  guest does not survive a reload.
- **One guest per process** (wasm2c globals). Fine for one app on screen.
- **Input**: no hover without a pressed finger in direct mode; keys only
  through the VK map in the app. Not ported from the web's touch input:
  pinch zoom of the view, `trackpadTapHoldMs` is read but no catalog game
  sets it, `mouseJoystick` (DX-Ball presses at touch-down there), the
  cursor's shape (always the arrow: the host's `set_cursor` is a no-op, so
  no hourglass or I-beam), and a native push button under a trackpad finger
  taking a direct press (`touchWantsImmediatePress`).
- **WAMR** was not built: comparing an interpreter/fast-JIT for the Kindle,
  where AOT C at 30 MB may be too big, is still open.

## Build and run

```sh
# once: the QuickJS tree the glue compiles against
sh hosts/kindle/build-berrry-js-runner.sh host
# runner with the guest -> hosts/kindle/artifacts/berrry-js-runner-host-wine
BERRRY_WINE=1 sh hosts/kindle/build-berrry-js-runner.sh host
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
BERRRY_WINE=1 hosts/kindle/build-berrry-js-runner.sh kindle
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

### iPad UI tests, portrait and landscape

`hosts/ios/Tests/WineControlsTests.swift` turns the iPad before every test:
`TEST_RUNNER_ORIENTATION=portrait|landscape` (default portrait; landscape is
the device's `landscapeLeft`). Attachment names end with `[portrait]` or
`[landscape]`. The tests read geometry from the zones' frames, never from
fixed points; pixel crops go through `toPanel` because `XCUIScreen`
screenshots are the panel's portrait buffer whatever the orientation, and the
two-finger tap is synthesized at exact cells (`multiTap`, XCTest's own
`XCPointerEventPath`): `twoFingerTap()` spreads its fingers across the
element, which put the first finger on Minesweeper's title bar in
landscape. `testRotationWhileRunning` turns the iPad under Rodent's Revenge
and back (window and pad stay on screen and apart, the pad still walks the
mouse, no key stays held). The programs must already be fetched on the
device (Rodent, Pinball, DX-Ball, Moorhuhn, Heroes, SimCity, Diablo,
Minesweeper).

```sh
rsync -a --delete os/ build/ios-resources/widgets/
T=BerrryUITests/WineControlsTests
for o in portrait landscape; do
  TEST_RUNNER_ORIENTATION=$o xcodebuild test -project hosts/ios/Berrry.xcodeproj -scheme Berrry \
    -destination platform=iOS,id=<ipad> -derivedDataPath build/ios -allowProvisioningUpdates \
    "BERRRY_WINE_LDFLAGS=-force_load $PWD/build/wine/ios-iphoneos/libberrry_wine.a" \
    -only-testing:$T -skip-testing:$T/testSweepEveryCatalogApp -skip-testing:$T/testWinetestOnDevice \
    -resultBundlePath build/ios/R-$o-$(date +%s)
done
xcrun xcresulttool export attachments --path build/ios/R-<...> --output-path <dir>
```

The tests leave the iPad in the last orientation they set. The Mac host
runner's landscape is the geometry swapped:
`tools/wine/test-events.sh 2360x1640 games,pad,mouse,pinballfs,desktop`.

### Pinned guest

Every target compiles the same module, named in `tools/wine/wine-assembly.lock`:
a berrry.app version URL (`wine-assembly-v<N>.dev.berrry.app`, which serves
version N's files after later deploys too; berrry-server
`src/subdomain-handler.js`) and its sha256. `build-wine.sh` downloads it once
into `build/wine/cache/<sha256>.wasm`, refuses a file whose sha256 differs, and
rebuilds `wa.c` whenever the guest's sha256 changes (`build/wine/wa.c.sha256`),
not only when it is newer. Now: wine-assembly `3fdef0cc2` (2026-12-13,
was `e8e4bd206`; see "Pin 3fdef0cc2" above), newer than any deployed
site, so the lock's URL is `file://` and
`WINE_ASSEMBLY_REV` names the commit: `tools/wine/build-guest-wasm.sh`
clones wine-assembly into `build/wa-<rev>`, runs its `tools/build.sh` and
checks the compat wasm against the lock's sha256 (reproduced bit for bit
on 2026-12-13); `build-wine.sh` runs it when the file is missing.
`WINE_ASSEMBLY_REPO=/path/to/wine-assembly` clones a local checkout
instead of GitHub. Once a berrry.app version >= 3fdef0cc2 is deployed, point
the URL there and keep the sha256 if it matches. Site data (catalog,
compat, registry seed) stayed v701 (build `05dcbecfa+`, 2026-11-14) until 2026-12-18, then v779.
To move, put another version's URL and sha256 in the lock
(`curl -sI <url>` shows it as the etag), rebuild and rerun the programs.
`WINE_WASM=/path/to/x.compat.wasm` builds a local wine-assembly build instead;
the wine-assembly checkout is still where `stage-data.py` gets fonts, icons
and programs. `build-wine.sh` writes `wa.c`/`wa.h` atomically, and the glue
objects depend on `wa.h`, because `sizeof(w2c_wa)` changes with the module.

The local cursor fix in `tools/wine/patches/wine-assembly-cursor-planes.patch`
applies to `3fdef0cc2`. In this revision CreateCursor stacks the XOR plane
first even though CreateBitmap stores rows top-down. The guest interprets
the transparent padding of SDL's cursor as opaque white.

**Patches on the pin.** The lock's `WINE_ASSEMBLY_PATCHES` (files in
`tools/wine/patches/`, applied in order) and `WINE_ASSEMBLY_TAG` (its own
`build/wa-<rev><tag>` directory) put our fixes on top of the pinned revision;
`build-guest-wasm.sh` applies them, regenerates the API tables, runs only the
compile step, and checks the sha256. Since 2026-12-15 the pin carries four:
cursor planes, `FillConsoleOutputCharacterA`, CRT find attributes, `_ftime`.
Drop them once wine-assembly has them.

Pin-bump checklist (from the e8e4bd206 move, where a changed meaning of an
existing import, not a new one, broke Minesweeper):

1. Guest: set `WINE_ASSEMBLY_REV` in the lock, run
   `tools/wine/build-guest-wasm.sh` (it prints the sha256 mismatch), put
   the new sha256 in the lock, and the berrry.app URL instead of `file://`
   once a deployed version holds that commit. Then
   `node tools/wine/gen-gps-header.js` (reads `build/wa-<rev>/lib/`):
   it rewrites `gps_layout.h` and `os/lib/_wine_regions.js` (the guest
   region bases `_wine.js` writes; they move with every region size
   change), and `build-wine.sh` refuses to build until both name the pin.
2. Binding: `tools/wine/build-wine.sh` regenerates `wa.c` and
   `build/wine/wine_bind.c`. Diff `wine_import_names` and the export list
   against the old binding: every export `_wine.js` calls must still exist.
3. New imports: `node tools/wine/stub-census.js`; implement each from
   wine-assembly's `host.js` / `lib/host-*.js` (their answer for a host
   without the feature, when that is what this host is), or leave it to
   the logging stub only if 0 is that answer.
4. Changed imports: `git -C <wine-assembly> diff OLD NEW -- src/01-header.wat`
   and the `$host_*` call sites of every import whose comment or arguments
   changed (`ini_read_result` kinds, `ini_write_string` modes,
   `find_window`'s -1). A renamed or re-purposed argument compiles fine
   and fails at run time.
5. Run: `tools/wine/render-wine.sh` with `WINE_DATA=<data root>` on
   WINMINE (colour), SOL, TUNNEL (menus), DONUT (GL); grep the logs for
   `stub ` and `JS exception`. On the Mac, the driver: Minesweeper,
   Blobby Volley (letterbox, clicks), DX-Ball with `BERRRY_PCM_CAPTURE`
   (0 underruns), Diablo / Half-Life / SimCity 2000 menus.
6. Builds: `scripts/build-mac.sh` with and without `BERRRY_WINE=1`,
   `scripts/build-ios.sh iphonesimulator CODE_SIGN_IDENTITY=-`,
   `make ndk BERRRY_WINE=1`, `BERRRY_WINE=1
   hosts/kindle/build-berrry-js-runner.sh kindle` and `host`.
7. Catalog: if the site version moves too, `node tools/wine/gen-catalog.js`
   and the drift check (above).
8. Record the pin, the import diff and what was left stubbed here and on
   the board.

Variant knobs for `tools/wine/build-wine.sh`: `WINE_OPT` (-O2), `WINE_CFLAGS`
(e.g. `-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1`), `WINE_OBJ_DIR` (keeps variant
objects apart), `BERRRY_WINE_SUFFIX` (runner name suffix);
`render-wine.sh` takes `WINE_RUNNER`, `WINE_TAG`, `WINE_DATA`.

Tools needed: cmake + ninja (wabt), python3, clang; per target the NDK, Xcode +
xcodegen, zig (Kindle). Nothing is installed
globally; wabt and SIMDe are cloned into `build/third_party/`.

#### Local game patches

The pinned guest runs the NetHack GUI. Child dialogs such as inventory
and command help draw into the main window's surface, which the host
composites as a single layer.

Liquid War's Allegro 4.1.12 calls CRT `_findfirst` before opening
`data\lw.dat`. The guest used to pass through Win32's
`FILE_ATTRIBUTE_NORMAL` bit, which Allegro excludes. The
`crt-finddata-normal` patch converts that bit to CRT `_A_NORMAL` (zero),
so the original datafile opens. Its catalog configuration uses mouse
directions for the default human team; it was written before the buffered
DirectInput keyboard worked, and the keyboard has not been tried since.

These patches are applied to the pin ("Patches on the pin" above). The console
patch shares the existing wide character fill, using the same byte
representation as the ANSI console writer. The WinBoard patch writes the
legacy 32-bit `_timeb` record from one wall-clock sample. It infers the
standard timezone offset from the host's January and July offsets.
