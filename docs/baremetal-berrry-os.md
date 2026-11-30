# Berrry OS on bare x86

A proof of concept: Berrry OS boots on a PC with no OS underneath. A
multiboot1 loader (Limine) drops a 32-bit kernel into protected mode, and
that kernel holds everything else. It has its own drivers, a libc, a
read-only ramfs holding the widget tree, and a `BerrryHost` that runs the
shared engine (`engine/*.c` + QuickJS). The home launcher comes up on an
800x600 framebuffer. The PS/2 mouse is the touch screen and the PS/2
keyboard types.

Everything new is Zig (0.17.0, `x86-freestanding-none`, i386,
`-mcpu pentiumpro`: x87 only, no SSE). The only C is the shared engine and
QuickJS, compiled from the tree by `build.zig`. There is no
`host_baremetal.c`, and no `.S` files: the small amount of assembly is Zig
global/inline asm.

```
QEMU / DOSBox-X / a PC BIOS
  MBR -> Limine (BIOS) -> multiboot1: berrry.elf + root.tar module, VBE 800x600x32
    kmain (main.zig)
      arch.zig    GDT, IDT + ISR stubs, 8259 PIC remap, PIT 1 kHz, x87 init, CMOS RTC
      serial.zig  COM1 115200 (all logs, panics with stack traces)
      fb.zig      linear framebuffer present + mouse cursor
      kbd.zig     PS/2 keyboard IRQ1, scancode set 1 -> key names + Android keycodes
      mouse.zig   PS/2 mouse IRQ12, 3-byte packets
      heap.zig    malloc/free/realloc (size classes + large list) + std.mem.Allocator
      vfs.zig     ramfs: ustar module mounted at /, writes kept in RAM
      fmt.zig     printf/scanf engines over C varargs
      libc.zig    the libc the C engine links against (musl ABI)
      host.zig    BerrryHost table + main loop (touch, keys, timers, nav, layers)
    engine/*.c + QuickJS (C, ReleaseSmall static lib)
```

## Build and run

Needs: Zig 0.17.0 (pinned by `tools/baremetal/zig.sh`: `BAREMETAL_ZIG`, else `tools/kindle/artifacts/zig-<platform>-0.17.0/`, else downloaded and sha256-checked), qemu (`qemu-system-i386`), mtools (`mformat`/`mcopy`),
curl and cc. DOSBox-X is optional.

```bash
sh tools/baremetal/mk-image.sh                       # -> build/baremetal/disk.img
sh tools/baremetal/mk-image.sh --demo                # M0/M1 driver screen, no engine
sh tools/baremetal/mk-image.sh --boot 'app.clock@full()'  # boot straight into an app

sh tools/baremetal/run-qemu.sh                       # build + boot in a window
sh tools/baremetal/run-qemu.sh --bg --headless       # detached; serial -> build/baremetal/serial.log
sh tools/baremetal/run-qemu.sh --shot out.png --after 15   # boot, wait, screendump, quit
sh tools/baremetal/qmon.sh "mouse_move 350 -267" "mouse_button 1" "mouse_button 0"
sh tools/baremetal/qmon.sh "sendkey shift-h" "sendkey esc" "screendump $PWD/x.png -f png"

sh tools/baremetal/run-dosbox.sh [--no-build] [--time-limit SEC]
```

The first `mk-image.sh` fetches Limine's v8.x binary release into
`build/baremetal/limine/` and builds its `limine` host tool. Nothing fetched
is committed (see NOTICE.md). The ramfs is
`vibe/android/eink/minimal_phone/` (the widget tree), plus fonts from
`testbed/fonts/` staged into `/vibe/fonts`. The disk is a 64 MiB MBR image
with one FAT partition.

`qmon.sh` talks to the QEMU monitor socket (`/tmp/berrry-qemu-$UID.sock`).
`mouse_move` is relative. The kernel starts the pointer at the screen
center (400,300).

## Drivers and the pieces under the engine

- **Boot.** Multiboot1 header: video mode 800x600x32; modules are
  page-aligned. `_start` sets an 8 MiB stack and calls `kmain`. `boot.zig`
  copies out the modules, framebuffer and memory map. The heap is the
  largest usable RAM range, minus the kernel and modules (about 494 MiB
  with `-m 512`).
- **Interrupts.** A flat GDT and 48 IDT stubs generated at comptime as
  global asm. Exceptions print the vector, error code, eip and cr2 on
  serial, then halt. The PIC is remapped to 32-47. The PIT runs at 1 kHz
  and backs `millis()`, which is the engine's monotonic clock. The CMOS RTC
  is read once at boot, and CLOCK_REALTIME is that epoch plus millis.
- **PS/2.** Limine leaves the 8042 with IRQ1 off and translation off, so
  the keyboard sends nothing, or sends set 2 codes. `mouse.zig` rewrites
  the config byte (`|= 0x43`, `&= ~0x30`): both IRQs on, translation on,
  both clocks on. The keyboard decodes set 1 (with E0 prefixes),
  shift/ctrl/alt/caps, and the US layout into engine key names
  (`ArrowUp`, `Escape`, `Enter`, ...) with Android keycodes.
- **Framebuffer.** The engine draws into its RGBA32 raster. `present()`
  copies the whole frame to the panel (bytes RGBA to 0x00RRGGBB) and
  redraws a 12x19 arrow cursor. A cursor move re-presents only the
  cursor's old rect.
- **Heap.** About 30 size classes from 16 B to 64 KiB, each with its own
  free list, plus a page-rounded first-fit list for large blocks. Every
  block has an 8-byte header, so `free` and `malloc_usable_size` need no
  lookup. A bad free panics.
- **ramfs.** The tar module is served in place: no copy, read-only bytes.
  A write copies the file into the heap. `mkdir`, `rename` (for the
  engine's atomic state writes), `unlink` and `opendir`/`readdir` work.
  State lives in `/vibe/state` and is lost at power-off.

## The libc (libc.zig, fmt.zig)

The C side is compiled against Zig's bundled musl headers for
`x86-linux-musl`, as declarations only. `libc.zig` implements exactly the
symbols the engine and QuickJS reference, keeping musl's i386 ABI:

- time64 symbol names: `__clock_gettime64`, `__stat_time64`,
  `__localtime64_r`, ...
- `struct stat` is 144 bytes. A comptime assert checks the offsets.
- `__thread` and `_Thread_local` are defined empty: one thread, no TLS
  segment.

What it covers:

- **Strings and memory:** str*, mem*, ctype, strto*, qsort (heapsort), and
  the like.
- **printf/scanf family:** a printf engine with flags, width, precision,
  `*`, and the length modifiers, covering d i u x X o c s p f e g n. Floats
  go through `std.fmt.formatFloat`.
- **stdio:** FILE over a fd table on the ramfs. stdout and stderr go to
  COM1.
- **math:** whatever `compiler_rt` does not already export, from
  `std.math`.
- **Stubs:**
  - pthread calls are no-ops; `pthread_create` fails, so callers do the
    work inline.
  - sockets and `pipe` fail.
  - `poll` sleeps.
  - `getenv` is fixed.

HarfBuzz is C++, so it is not linked. `getenv("BERRRY_SHAPING")` returns
`"0"`, which selects the engine's stb_truetype layout, and the `hb_*`
symbols are inert Zig stubs that keep `shape.c` linkable. Complex scripts
(Arabic shaping, Indic) therefore render unshaped.

## The host (host.zig)

`@cImport("engine.h")` gives the Zig side `Runner`, `Options`,
`BerrryHost`, `GestureTarget` and `BerrryKeyEvent`. The host table:

- `display_open`: framebuffer size.
- `present`: whole frame plus cursor.
- `frame_end`: re-arms the timer.
- `describe`: capabilities.
- `battery_percent`, `raster_color=1`, `env_layers=1`, VSYNC cadence.

Capabilities:

- Present: `baremetal`, `framebuffer`, `touch`, `hardwareKeyboard`.
- Off: `overlayKeyboard`, `network`, `pty`, `terminal`, `audio`,
  `webview`, `androidJni`.

The boot sequence follows the Android host:

1. `initialize_runner`
2. Boot spec: `/vibe/boot` if present, otherwise the home launcher.
3. `find_index_path_for_spec` and `state_path_for_route`
4. `create_js_context`
5. `load_js_app`
6. `services_start`
7. First frame.

The main loop, on every pass:

1. Polls the keyboard and mouse.
2. Runs `services_tick`, `drain_jobs` and `handle_pending_navigation`.
3. Renders when `pending_render` is set or the widget timer is due;
   otherwise composes a layer frame or saves state when due.
4. When idle, `sti; hlt` until the next interrupt (the PIT wakes it every
   millisecond).

Touch takes the Kindle host's path through the input kernel:

- Left button down: `gesture_target_at`, then `kernel_touch(0)`, then a
  press-feedback frame.
- Move: `kernel_touch(1)`, plus `dispatch_touch_drag` once it is a drag.
- Up: `kernel_touch(2)` classifies the gesture:
  - tap or hold goes to `dispatch_hit_input_kind`, with the target
    re-checked and a cancel sent if it changed;
  - swipe goes to `dispatch_touch_swipe`;
  - drag end goes to `dispatch_touch_drag(ended)`.

Keys take Android's path: a full `BerrryKeyEvent` (`runner_set_key_event`)
and a `kbd:<lowercased name>` hit through `dispatch_hit_input`.

## Status

| Milestone | State | Evidence |
| --- | --- | --- |
| M0 boot, "berrry" on serial, fill fb | done | serial log; `build/baremetal/m1.png` |
| M1 IDT/PIC/PIT, ticking clock, key echo | done | `m1.png`, `m1-input.png`; `tick ... ms=` and `key name=...` on serial |
| M2 heap + libc + ramfs, QuickJS `1+1` | done | serial: `ramfs: mounted root.tar: 433 files`, `quickjs: 1+1 = 2` |
| M3 engine renders `app.clock@full` | done | `m3.png` (first frame ~105 ms in QEMU TCG) |
| M4 mouse as touch, launcher, app, Back | done | `m4-*.png`: welcome, Skip, page to the grid, Notes, type "Hi zig", Enter, Escape, Back button |
| M5 boots into the launcher; DOSBox-X | QEMU done; DOSBox-X partial | `m5-home.png` (default boot, no `/vibe/boot`); DOSBox-X below |

### DOSBox-X (partial)

`run-dosbox.sh` writes a conf and boots the disk with
`imgmount 2 disk.img -t hdd -fs none` then `boot c:`. The `-l` option is
ignored by this DOSBox-X (2026.01.02), so `boot -l c` does nothing. The
machine is `svga_s3` with 512 MB, a `pentium_iii` CPU, and the dynamic
core.

What works:

- The DOSBox BIOS loads Limine from the MBR.
- Limine sets VESA mode 0x115 (800x600x32).
- Limine enters the kernel: `berrry` appears on COM1
  (`build/baremetal/dosbox-serial.log`).

What does not:

- Within a millisecond of kernel entry, DOSBox-X stops with
  `E_Exit: Illegal descriptor type C for int D`. That is a #GP delivered
  through the loader's IDT, because ours is not installed yet.
- Bisecting with `cli; hlt` placed right after the banner gives no fault,
  so the fault comes from the kernel's next instructions, while
  `serial.putc` polls the UART's LSR.
- Masking both PICs at `_start` changes nothing, so it is not a stray
  IRQ.
- The `normal` core segfaults DOSBox-X itself inside Limine.
- Limine reads the 9 MB of kernel and ramfs through BIOS int13. That takes
  minutes under DOSBox, and some runs never got past it within 9 minutes.
- No window is available in this environment: SDL/OpenGL and the surface
  output both segfault, so runs used `SDL_VIDEODRIVER=dummy` and there is
  no screenshot.

Next things to try:

- Install the IDT before the first serial write, so the #GP is reported
  with its eip.
- Turn the UART FIFO off.
- Try `cputype=ppro_slow` or `core=full`.

Two DOSBox fixes went into the kernel along the way:

- **Serial pacing.** The UART is paced at the real baud rate, so
  `serial.putc` waits up to 50M polls rather than 100k. Detection is now
  the UART scratch register.
- **PIC masking.** Both PICs are masked at `_start`.

## Limits and next steps

- Every present is a full 800x600 copy. The engine's dirty tracking
  (`diff_shadow`/`dirty_regions`) could narrow it.
- No persistence: state and notes live in RAM. A FAT writer on the boot
  partition (or a second disk) would keep them.
- No network, audio, PTY or threads. Capability-gated apps hide or show
  their unavailable state.
- No HarfBuzz (see above).
- Hot reload doesn't apply here; rebuild the image.
- Paging is off. A stray pointer write corrupts memory silently rather
  than faulting. Identity paging with guard pages would catch those
  writes.
- A PS/2 wheel (IntelliMouse) could map to swipes.
