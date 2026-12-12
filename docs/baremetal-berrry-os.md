# Berrry OS on bare x86

A proof of concept: Berrry OS boots on a PC with no OS underneath. The
same tree also builds for x86_64 and for aarch64 (QEMU `virt`, Raspberry
Pi 3/4): see "Three architectures" below; the rest of this document
describes the i386 PC kernel unless it says otherwise. A
multiboot1 loader (Limine) drops a 32-bit kernel into protected mode, and
that kernel holds everything else. It has its own drivers, a libc, a
read-only ramfs holding the widget tree, and a `BerrryHost` that runs the
shared engine (`engine/*.c` + QuickJS). The home launcher comes up on an
800x600 framebuffer. The PS/2 mouse is the touch screen and the PS/2
keyboard types.

Everything new is Zig (0.17.0, `x86-freestanding-none`, i386,
`-mcpu pentium`: i586, x87 only, no CMOV/SSE; see DOSBox-X below). The
only C is the shared engine, QuickJS, the vendored lwIP TCP/IP stack
(`vendor/lwip/`) and one glue file (`src/http_js.c`, which builds the
`env.http` reply objects: QuickJS's value refcounting is static inline,
so Zig cannot call it), compiled from the tree by `build.zig`. There is no
`host_baremetal.c`, and no `.S` files: the small amount of assembly is Zig
global/inline asm.

```
QEMU / DOSBox-X / a PC BIOS
  MBR -> Limine (BIOS) -> multiboot1: berrry.elf + root.tar module, VBE 800x600x32
    kmain (main.zig)
      arch/x86/cpu.zig  GDT, IDT + ISR stubs, 8259 PIC remap, PIT 1 kHz, x87 init, CMOS RTC
      serial.zig  COM1 115200 (all logs, panics with stack traces)
      fb.zig      linear framebuffer present + mouse cursor
      virtio_gpu.zig  virtio-gpu 2D (1af4:1050) as the panel, when present
      kbd.zig     PS/2 keyboard IRQ1, scancode set 1 -> key names + Android keycodes
      mouse.zig   PS/2 mouse IRQ12, 3-byte packets
      sb16.zig    Sound Blaster 16 (and DSP 2/3): ISA DMA, IRQ-fed double buffer
      ac97.zig    Intel ICH AC'97 (PCI 8086:2415), when there is no SB16
      hda.zig     Intel High Definition Audio (PCI class 04:03), when neither answers
      audio.zig   mixer: N mono 44.1 kHz sources summed into the DMA block
      pcm_js.zig  env.pcm (the iOS/Android PCM stream contract) on the mixer
      heap.zig    malloc/free/realloc (size classes + large list) + std.mem.Allocator
      vfs.zig     ramfs: ustar module mounted at /, writes kept in RAM
      fmt.zig     printf/scanf engines over C varargs
      libc.zig    the libc the C engine links against (musl ABI)
      pci.zig     PCI config mechanism #1, bus scan
      ne2k.zig    NE2000 (ISA + PCI 10ec:8029): remote DMA, RX ring
      e1000.zig   Intel 8254x e1000 (PCI 8086:100e ...): descriptor rings, polled
      ata.zig     disk: IDE bus-master DMA, else PIO; ahci.zig SATA when present
      vm.zig      paging (arch/x86/paging.zig): guard pages, demand-paged heap + swap
      net.zig     lwIP glue: netif, DHCP, sys_now, rand
      http.zig    HTTP/1.1 client on lwIP raw TCP (env.http)
      host.zig    BerrryHost table + main loop (touch, keys, timers, nav, layers)
    engine/*.c + QuickJS (C, ReleaseSmall static lib)
    lwIP 2.2.1 (C, ReleaseSmall static lib, NO_SYS=1)
```

## Build and run

Needs: Zig 0.17.0 (pinned by `tools/baremetal/zig.sh`: `BAREMETAL_ZIG`, else `hosts/kindle/artifacts/zig-<platform>-0.17.0/`, else downloaded and sha256-checked), qemu (`qemu-system-i386`), mtools (`mformat`/`mcopy`),
curl and cc. DOSBox-X is optional.

```bash
sh tools/baremetal/mk-image.sh                       # -> build/baremetal/disk.img
sh tools/baremetal/mk-image.sh --demo                # M0/M1 driver screen, no engine
sh tools/baremetal/mk-image.sh --boot 'app.clock@full()'  # boot straight into an app
sh tools/baremetal/mk-image.sh --extra-ca test-ca.pem  # TEST IMAGES ONLY: trust one more root

sh tools/baremetal/run-qemu.sh                       # build + boot in a window
sh tools/baremetal/run-qemu.sh --bg --headless       # detached; serial -> build/baremetal/serial.log
sh tools/baremetal/run-qemu.sh --shot out.png --after 15   # boot, wait, screendump, quit
sh tools/baremetal/run-qemu.sh --net ne2k-isa        # NIC: ne2k-pci (default), ne2k-isa, e1000, e1000e, none
sh tools/baremetal/run-qemu.sh --net-dump net.pcap   # also write every frame to a pcap
sh tools/baremetal/run-qemu.sh --disk ahci           # disk: ide (default, bus-master DMA), ahci (-device ahci), q35
sh tools/baremetal/mk-swap.sh --mb 256               # ::/swap.bin on the data partition (vm.zig swap; --off removes)
sh tools/baremetal/run-qemu.sh --gpu virtio-vga      # display: std (default), virtio-vga, virtio (virtio-gpu-pci, no VGA)
QEMU=build/qemu-gl/v/bin/qemu-system-i386 QEMU_LIB=build/qemu-gl/v/lib \
  sh tools/baremetal/run-qemu.sh --gpu virtio-vga-gl  # virgl: capsets + 3D self-test on serial (virgl.zig)
sh tools/baremetal/qmon.sh "mouse_move 350 -267" "mouse_button 1" "mouse_button 0"
sh tools/baremetal/qmon.sh "sendkey shift-h" "sendkey esc" "screendump $PWD/x.png -f png"

sh tools/baremetal/run-dosbox.sh [--no-build] [--core dynamic|full|normal|simple] [--fbdump SEC]
sh tools/baremetal/run-dosbox.sh --voodoo software --voodoo-mem 12 --cycles 300000 --cputype pentium_mmx --memsize 1024
sh tools/baremetal/gps-bench.sh qemu|dosbox TAG [LIMIT_SEC] [-- run-*.sh args]   # wine GPU stream benchmark
sh tools/baremetal/run-dosbox.sh --audiotest 'tone 440 1000' --audio-out x.raw   # SB16, record (raw s16le 2ch 44.1k)

sh tools/baremetal/mk-image.sh --audiotest 'tone 440 1000'   # or 'js 440 1000', 'stream 440 10000'
sh tools/baremetal/run-qemu.sh --no-build --headless --audio out.wav      # SB16 -> wav; --ac97 for AC'97, --hda for HDA
sh tools/baremetal/run-dosbox.sh [--no-build] [--core dynamic|full|normal|simple] [--fbdump SEC] [--net slirp|none]
sh tools/baremetal/vendor-lwip.sh                    # check vendor/lwip against the signed release
sh tools/baremetal/vendor-cacert.sh                  # check the embedded Mozilla CA bundle (--update after changing DATE/SHA)
python3 -I tools/baremetal/e9-frame.py DOSBOX_OUTPUT.log frame.png   # stdout of run-dosbox.sh
sh tools/baremetal/run-jsdos.sh [--no-build] [--time-limit SEC]   # js-dos (wasm DOSBox-X) under Node -> build/baremetal/jsdos*.png
```

The image gets `build/baremetal/zig-out/bin/berrry-boot.elf`: the kernel with only its
ELF header and `PT_LOAD` segments (`tools/elf_load_only.zig`, run by
`build.zig`; `zig objcopy --strip-debug` is unimplemented for this
ELF). That is 2.5 MB instead of 50 MB with DWARF (46.8 MB of it
`.debug_loc`); `berrry.elf` next to it keeps the symbols for addr2line.

`mk-image.sh` options:

| Option | Effect |
| --- | --- |
| `--boot SPEC` | boot straight into SPEC (`/vibe/boot`) |
| `--extra-ca CA.pem` | trust one more root (`/vibe/ca-extra.pem`) next to the Mozilla roots; test images only, logged as WARNING |
| `--overlay-keyboard` | show the on-screen keyboard (default off: a PC has a keyboard) |
| `--tz +HHMM` | display timezone in `/vibe/clock.conf` (default: the build host's `date +%z`) |
| `--rtc-local` | the RTC keeps local time (DOSBox-X, a PC that dual-boots Windows); default UTC (QEMU) |
| `--cpu pentium\|pentiumpro` | i586 (default) or i686 kernel |
| `--tiny` | fonts-only ramfs (1.1 MiB instead of 7 MiB), for slow int13 loaders |
| `--fresh-data` | start the data partition empty (by default it is copied over from the previous `disk.img`) |
| `--project` / `--no-project` / `--refresh-project` | copy the widget tree to `::/data/berry-os/os` as Claude Code's project folder (default on; an existing copy is kept, `--refresh-project` replaces it). `persist.zig` loads it at boot with the rest of `/data`: 509 files in 16.6 s guest in QEMU |
| `--data-mb N` | data partition size in MiB (default 512). A bigger size than the old image's grows its volume in place (`fat32-grow.py`: same clusters, bigger FAT, no file leaves the volume); a smaller one copies the files with mtools |
| `--no-accel` | pointer 1:1 (`/vibe/mouse.conf` `gain=1,1`), for monitor-driven QEMU scripts |
| `--perf` | `/vibe/perf.conf`: one `perf:` serial line per frame (render/composite/present us), and once the main loop starts, the boot marks (`bootmark:` kmain-relative TSC per step and per file opened; under QEMU TCG on an Apple host the TSC counts ns, the PIT loses ~25% of its ticks) plus `bcprobe:` (QuickJS compile vs bytecode-load time for the stdlib, kernel and launcher) |
| `--fbdump SEC` | SEC seconds after boot, dump the panel (400x300) to port 0xE9 once |
| `--audiotest 'MODE HZ MS'` | at boot play a sine at half scale (`/vibe/audiotest`): `tone` from the kernel into the mixer, `js` through `env.pcm` in 4 chunks, `stream` through `env.pcm` in 50 ms chunks, 4 in flight |
| `--blaster 'A220 I5 D1 H5'` | `/vibe/sb16.conf`: a BLASTER string for the SB16 driver, plus `bits=8` (8-bit DMA on an SB16) and `rate=22050` |
| `--net-test URL` | repeatable; writes `/vibe/nettest`, the URL list `app.nettest@full` fetches (a line `POST URL BODY` posts) |
| `--net-conf LINE` | writes `/vibe/net.conf`: `off`, `e1000=off` (use the NE2000 behind it), or `ne2k=0x300,9` to skip the probe |
| `--disk-conf LINE` | writes `/vibe/disk.conf`: `pio` (IDE on PIO, no DMA, no AHCI: the A/B baseline), `swap=on` / `swap=off` (force the demand-paged heap on or off), `vm=off` (paging off: no guard pages either), `wp=off` (kernel code writable, no NX), `swapfree=off` (swap slots never freed: the old log), `memstress=ROUNDS[,LIVE_MB]` (heap stress at boot), `faulttest=fiber\|null\|heap\|wtext\|xheap` (crash on purpose at boot to check the fault reports). See "Disk" and "Virtual memory" |
| `--gpu-size WxH\|off` | `/vibe/gpu.conf`: on virtio-gpu (`run-qemu.sh --gpu virtio-vga`) the panel is WxH (e.g. 600x800, 1236x1648) instead of the VBE size; `off` stays on VBE. See "Display: virtio-gpu" |
| `--wine` | link the Windows guest in and put the `--wine-apps` programs plus the Win98 fonts on the data partition; prints a WARNING: the image then holds third-party Windows programs and is for local testing only, never published (`docs/berrry-wine.md`, "Windows content") |
| `--gps null\|cpu\|off\|auto` | `/vibe/gps.conf`: the executor of wine's GPU stream (Glide, D3DIM, OpenGL), what `getenv("BERRRY_GPS")` answers (`src/gps_bm.zig`). `null` counts and draws nothing (the guest alone), `cpu` is the software executor `engine/wine/gps/gps_soft.c`, `off` none (Glide then stops at `grSstWinOpen`), `auto` (default) = `cpu`. Results: `docs/berrry-wine.md`, "Glide on bare metal" |

The first `mk-image.sh` fetches Limine's v8.x binary release into
`build/baremetal/limine/` and builds its `limine` host tool. Nothing fetched
is committed (see NOTICE.md). The ramfs is
`os/` (the widget tree: in a checkout only the
files the VCS would track, so none of the ignored runtime data under its
`data/` such as the wine programs a host run fetched, screenshots or notes),
plus fonts from `testbed/fonts/` staged into `/vibe/fonts`, and `LICENSE`,
`NOTICE.md` (`/vibe/`) and the font licenses (`/vibe/fonts/licenses/`). The disk is a 576 MiB MBR
image: partition 1 (63 MiB FAT32) boots and holds the kernel and ramfs;
partition 2 (`--data-mb`, default 512 MiB FAT32, type 0x0C, 520,184
clusters of 1 KiB) holds `/state`, `/data` and `/claude`.

`qmon.sh` talks to the QEMU monitor socket (`/tmp/berrry-qemu-$UID.sock`).
`mouse_move` is relative and arrives as one packet, so build the image
with `--no-accel` for scripted clicks. The kernel starts the pointer at
the screen center (400,300).

## Three architectures: the arch layer

The same tree builds three kernels; `-Darch=` picks one (`build.zig`),
i386 stays the default and builds what it did before:

| `-Darch=` | Boot | CPU layer | Board |
| --- | --- | --- | --- |
| `x86` (default) | Limine (BIOS) -> multiboot1, 32-bit protected mode, no paging | `src/arch/x86/cpu.zig` + `multiboot.zig` | PC: port I/O drivers (PS/2, SB16, NE2000, ATA, ...) |
| `x86_64` | Limine's own protocol (BIOS or UEFI) -> long mode, kernel at `0xffffffff80000000` | `src/arch/x86/cpu.zig` (64-bit branches) + `limine64.zig` | PC, the same drivers |
| `aarch64` | `-kernel` ELF (QEMU `virt`) or `kernel8.img` (Pi firmware) at EL1 | `src/arch/aarch64/{start,cpu}.zig` | `-Dboard=virt\|raspi3\|raspi4`: `board_virt.zig`, `board_pi.zig` |

`src/arch.zig` is the only file the rest of the kernel imports for CPU
work (`arch.millis`, `irqSave`, `halt`, `physAddr`, `mark`, ...). Port I/O
exists only on x86 (`arch.has_port_io`); host.zig brings up the PC
drivers behind it and the board's drivers (virtio-mmio, ramfb, mailbox)
otherwise. `src/mmio.zig` is plain `ldr`/`str` MMIO (QEMU's hvf cannot
decode the writeback forms LLVM picks). On the 64-bit targets the C
varargs functions (`printf`, `snprintf`, `sscanf`, `open`, `fcntl`, ...)
are C (`src/libc_va.c`, calling the Zig engines), musl's 64-bit `stat` /
`timespec` layouts apply, and QuickJS's `JSValue` is a struct (pcm_js.zig).
Fibers switch with one asm function per arch (`fiber.zig`): aarch64 saves
x18-x30 and d8-d15 (LLVM freestanding allocates x18, which std's
`contextSwitch` does not preserve), x86_64 rbx/rbp/r12-r15 plus MXCSR and
the x87 control word.

## aarch64 / Raspberry Pi

```bash
sh tools/baremetal/mk-image.sh --arch aarch64 [--board virt|raspi3|raspi4] [--boot SPEC] [--net-test URL]
sh tools/baremetal/run-qemu-aarch64.sh                    # build + boot QEMU virt (hvf on an Apple Silicon Mac)
sh tools/baremetal/run-qemu-aarch64.sh --tcg              # the same under TCG (cortex-a72)
sh tools/baremetal/run-qemu-aarch64.sh --net user         # + virtio-net-device on QEMU's user network
sh tools/baremetal/run-qemu-aarch64.sh --mouse            # virtio-mouse (relative) instead of the tablet: for qmon.sh mouse_move
sh tools/baremetal/run-qemu-aarch64.sh --audio out.wav    # + virtio-sound-device -> out.wav (none, coreaudio: to the speakers)
sh tools/baremetal/run-qemu-aarch64.sh --board raspi4 --no-build --shot pi4.png --after 30
sh tools/baremetal/run-qemu-aarch64.sh --board raspi3 --net user   # sd.img + USB hub, usb-kbd, usb-tablet, usb-net
sh tools/baremetal/mk-image.sh --arch aarch64 --board raspi4 --pi-firmware   # sd.img that boots a real Pi
QEMU_SOCK=/tmp/berrry-qemu-a64-$UID.sock sh tools/baremetal/qmon.sh "sendkey 4" "screendump $PWD/x.png -f png"
```

The kernel embeds the ramfs (`-Droot_tar=`, the same `root.tar` the PC
image carries): `build/baremetal-aarch64-<board>/zig-out/bin/berrry.elf`
(virt, loaded by QEMU's `-kernel`) or `kernel8.img` (a Pi, a flat binary
linked at `0x80000`, about 10 MB). On `virt`, `mk-image.sh` also makes
`disk.img` next to it: the PC layout with partition 1 left unformatted
(nothing boots from it) and the same FAT32 data partition 2 (`/state`,
`/data`, `/claude`; `--data-mb`, `--project`, the soundfont and the
carry-over across rebuilds all apply). `run-qemu-aarch64.sh` attaches it
as a `virtio-blk-device` (`--no-disk` leaves it off) and
`claude/install.sh --arch aarch64` writes to it. `virtio_blk.zig` is
the disk behind `ata.zig`'s API (`ata.backend`), polled, one request at
a time (header, data, status descriptors; up to 4 MiB per request), with
`VIRTIO_BLK_F_FLUSH` after every write; `board_virt.initStorage()` finds
it before `persist.init`, so persist.zig and fat32.zig run unchanged.
Under hvf: 480 files of `/state` + `/data` load in 2.0 s, `cli.qbc` +
the JS layer (108,595 KB) in 3.9-4.3 s (25-28 MB/s). `--wine` works on
`virt` (the programs go on the same data partition; "Bare metal" in
docs/berrry-wine.md): `mk-image.sh --arch aarch64 --wine --wine-apps 'sol
notepad' --boot 'app.wine@full()' --boot-params '{"app":"sol"}'`, then
`run-qemu-aarch64.sh --no-build --mem 2048` (`--audio out.wav` for wine
sound). Notepad, Moorhuhn and Pinball run too; numbers against i386 in
docs/berrry-wine.md. The Pi boards take `--wine` as well (QEMU raspi3b:
Solitaire deals on a tap, ~0.3 s per frame under TCG, no sound).

QEMU `virt` (`board_virt.zig`): RAM at `0x40000000`, the DTB that QEMU
passes in x0 gives the RAM size; PL011 at `0x09000000`; GICv2 (`--gic 3`
selects GICv3 in QEMU, the kernel only drives v2 today); the generic timer
at 1 kHz (CNTFRQ is 24 MHz under hvf, 62.5 MHz under TCG); PL031 RTC for the
clock; the display is `ramfb` (set up through fw_cfg DMA, 800x600 XRGB8888);
virtio-mmio slots at `0x0a000000` (`virtio_mmio.zig`, modern only:
`-global virtio-mmio.force-legacy=false`) carry virtio-keyboard,
virtio-tablet or virtio-mouse (`virtio_input.zig`: EV_KEY to key names,
EV_ABS/EV_REL to the pointer = touch) and virtio-net (`virtio_net.zig`
under the same lwIP + TLS as the PC). The MMU is on: an identity map of
the low 4 GiB, RAM normal cacheable, everything else device memory.

Raspberry Pi (`board_pi.zig`, `-Dboard=raspi3` BCM2837 / `raspi4`
BCM2711): the firmware loads `kernel8.img` at `0x80000` on all cores; core
0 runs, the others park in `wfe`. RAM size and the framebuffer come from
the VideoCore mailbox (property channel 8: 800x600x32, the pixel-order tag
decides where red goes), UART0 is the PL011 on GPIO 14/15 (set to ALT0 by
the kernel), the clock is the generic timer, interrupts are the Pi 4's
GIC-400 at `0xff841000` or the Pi 3's BCM2836 per-core controller at
`0x40000000` (the virtual timer IRQ). No RTC: the clock starts at epoch 0
until network time sets it (`sntp.zig`, "Network time" below). No audio
on the Pi (no PWM/HDMI audio driver; QEMU's raspi machines have no sound
device either); `virt` has virtio-sound ("Audio").
The serial port types too (`serial.getc` in the main loop: printable
bytes, Enter, Backspace, Escape, Tab; `run-qemu-aarch64.sh --bg` exposes
it as a unix socket for scripts).

SD card (`sdhci.zig`, `board_pi.blockInit`): an SDHCI 3.0 driver, PIO,
polled, 32-bit register accesses only (the Arasan block drops narrower
writes): reset, 400 kHz, CMD0/8, ACMD41 until ready, CID/RCA/CSD (size),
select, 4-bit bus, 25 MHz; SDSC (byte addresses) and SDHC/SDXC (block
numbers); CMD17/18/24/25 with auto-CMD12. The base clock comes from the
mailbox (GET_CLOCK_RATE). Pi 4: EMMC2 (`0xfe340000`, the real Pi 4 slot)
when its card-detect says a card is there, else the Arasan EMMC; Pi 3: the
Arasan EMMC with GPIO 48-53 switched to ALT3 (off the firmware's SDHOST).
It sits behind `ata.zig`'s backend (`ata.init` calls the board's
`blockInit`), so `persist.zig` and `fat32.zig` keep `/vibe/state` and
`/vibe/data` on partition 2 exactly as on the PC. `mk-image.sh --board
raspi3|raspi4` writes `sd.img`: partition 1 the Pi boot volume
(`kernel8.img`, `config.txt`; the firmware with `--pi-firmware`),
partition 2 the data partition (carried over across rebuilds, like the
PC's), the whole card a power of two (QEMU's `-drive if=sd` insists;
default 512 MiB). The soundfont stays off a Pi card (no audio driver).

USB (`usb_dwc2.zig`): host mode on the Synopsys DWC2 (the Pi 3's only
USB controller, the Pi 4's USB-C port), internal DMA, polled. Core reset,
root port power/reset/speed, control transfers on channel 0, enumeration
(address, descriptors, SET_CONFIGURATION), hubs (ports powered, reset and
enumerated once at boot: no hot plug, 5 levels deep), and one channel per
class pipe: a non-blocking IN (interrupt or bulk) and a blocking bulk OUT.
The USB host block is powered through the mailbox (SET_POWER_STATE 3).
Split transactions (a full/low-speed device behind a high-speed hub: every
keyboard on a real Pi 3B, behind its LAN9514) are written from the
databook, but QEMU's hub is full speed and never exercises them. Class
drivers register a probe hook: `usb_hid.zig` (boot keyboard reports
turned into PC set-1 scancodes for `kbd.zig`, the path virtio-input
takes; mice, tablets and touch screens from their report descriptor:
relative motion from the screen centre, absolute X/Y scaled to the
framebuffer, button 1 or the tip switch = the finger) and `usb_net.zig` (CDC-ECM:
the comm interface's Ethernet descriptor gives the MAC, the data
interface's alternate setting 1 gives bulk IN/OUT, one frame per bulk
transfer, under net.zig's lwIP + TLS + SNTP like virtio-net). QEMU's
hcd-dwc2 retries bulk NAKs by itself and leaves `HCINT.NAK` latched, so a
transfer with `XFERCOMPL` set counts as done whatever else is set (until
that was fixed, usb-net stopped after the DHCP reply).

### On a real Pi 3 / Pi 4 (untested on hardware)

Nothing below has run on a physical Pi; it is the standard bare-metal
recipe the kernel is written for:

1. Build the card image with the firmware on it:
   ```bash
   sh tools/baremetal/mk-image.sh --arch aarch64 --board raspi4 --pi-firmware   # or raspi3
   ```
   `--pi-firmware` downloads the Raspberry Pi boot firmware once
   (raspberrypi/firmware tag `1.20250430`: `bootcode.bin`, `start*.elf`,
   `fixup*.dat`, the Pi 3/3+/4 DTBs, the `disable-bt` and `dwc2` overlays,
   `LICENCE.broadcom`) into `build/baremetal/pi-firmware/` and puts it on
   partition 1 next to `kernel8.img` and this `config.txt`:
   ```
   arm_64bit=1
   kernel=kernel8.img
   enable_uart=1
   dtoverlay=disable-bt
   core_freq_min=500
   framebuffer_width=800
   framebuffer_height=600
   dtoverlay=dwc2,dr_mode=host     # Pi 4 only: the USB-C port as a host
   ```
   (`disable-bt` puts the PL011 on GPIO 14/15; `core_freq_min` keeps the
   UART clock steady.)
2. Write it to a card (all of the card is overwritten; check the disk
   number with `diskutil list` first):
   ```bash
   diskutil unmountDisk /dev/diskN
   sudo dd if=build/baremetal-aarch64-raspi4/sd.img of=/dev/rdiskN bs=4m
   ```
   The image is 512 MiB; the data partition does not grow to fill a
   bigger card (`--data-mb` makes a bigger image).
3. Optional: a 3.3 V USB-serial adapter on GPIO 14 (TX, pin 8), 15 (RX,
   pin 10), GND (pin 6), 115200 8N1: the boot log (and a keyboard).
4. Input and network: a Pi 3B/3B+ USB keyboard and mouse/touch screen in
   its USB-A ports should work (DWC2 behind the on-board hub, with split
   transactions: untested). On a Pi 4 the USB-A ports are behind the VL805
   xHCI on PCIe, which is not written: use the USB-C port (`dwc2` overlay)
   through a hub, which also needs power from somewhere other than that
   port. A USB Ethernet adapter must speak CDC-ECM (many do, as do phones
   tethering in ECM mode); RNDIS and the vendor protocols (ASIX, Realtek
   in vendor mode, the Pi 3B's own LAN9514/LAN7515 = smsc95xx/lan78xx)
   are not written, so the Pi 3B's Ethernet jack does not work yet.

Expected gaps on hardware: the firmware may refuse or ignore the
pixel-order tag (colours would swap: flip `bgr` in `board_pi.zig`); the
Pi 4's firmware starts the kernel at EL2 (handled: `start.zig` drops to
EL1) with the GIC already configured for non-secure use, which QEMU does
not model exactly; caches/DMA coherency with the VideoCore (the
framebuffer is mapped non-cacheable). A Pi 5 is a different machine: its
UART, GPIO and USB sit behind the RP1 chip on PCIe, and its firmware
passes a different memory map, so it needs its own board file (not
started).

What QEMU 10.2.2's `raspi4b` cannot test (checked with `info qtree`): it
models the DWC2 and two SDHCI blocks, but puts the `-drive if=sd` card on
the Arasan EMMC and leaves EMMC2 empty, so the EMMC2 path (the real Pi 4
slot) has never run; there is no PCIe root complex, no VL805 xHCI and no
GENET. Plan for a Pi 4 with hardware: (1) EMMC2 first (same `sdhci.zig`;
likely needs the 1.8/3.3 V regulator left alone and the EMMC2 clock from
the mailbox, id 12, both already in `board_pi.zig`); (2) GENET v5
(`0xfd580000`, the on-board Ethernet: a DMA ring driver plus the BCM54213
PHY over MDIO, about 600 lines like `virtio_net.zig` + an MDIO helper);
(3) the PCIe bridge (`0xfd500000`) + the VL805's xHCI (firmware loaded by
the VideoCore via mailbox tag `0x00030058` NOTIFY_XHCI_RESET), then an
xHCI driver that hands devices to the same `usb_hid.zig`/`usb_net.zig`
probes. None of that can be checked in QEMU, so none of it is written.

### Verified (QEMU 10.2.2 on an M1 Mac, December 2026)

| Run | Result |
| --- | --- |
| virt, hvf | boot to the launcher; calculator typing over virtio-keyboard (`42 × 2 = 84`); tablet and virtio-mouse taps; fiber selftests; DHCP, DNS, `https://example.com/` 200 over TLS 1.3 |
| virt, TCG | boot to the launcher |
| raspi4b, raspi3b (TCG) | boot to the launcher through the `kernel8.img` path, mailbox framebuffer, PL011, GIC-400 / local intc; raspi3b: calculator typing over the serial port (`36 + 6 = 42`) |
| raspi3b (TCG), `sd.img` + `-device usb-hub` with usb-kbd, usb-tablet, usb-net | SD: `SDHCI v3, SDSC card, 1048576 sectors (512 MiB)`, 484 files of `/vibe/state` + `/vibe/data` in 2.6 s; calculator history back after a reboot. USB: hub + 3 devices enumerated in 0.5 s; calculator typing over usb-kbd (`42 + 7 = 49`) and taps with usb-tablet via QMP `input-send-event` (`9 × 9 = 81`). usb-net (CDC-ECM): DHCP in 21 ms, DNS, `http://httpbin.org/delay/3` 200, SNTP sets the clock, then `https://example.com/` 200 over TLS 1.3 (AES_128_GCM_SHA256, handshake 250 ms) |
| raspi4b (TCG), the same devices | SD (on the Arasan EMMC, see below), USB hub + kbd + tablet + usb-net enumerated, DHCP, `http://example.com/` 200 |

Boot numbers (QEMU on an M1; "wall" = from starting QEMU to the `first
frame` serial line; "JS bench" = the selftest's 1M double compares in
QuickJS; frames = `frame_timing total_ms`, first / steady):

| Config | Wall to first frame | App loaded | Frames (ms) | JS bench |
| --- | --- | --- | --- | --- |
| aarch64 virt, hvf | 1.4 s | 56 ms | 22 / 3 | 72 ms |
| aarch64 virt, TCG | 1.8 s | 249 ms | 107 / 20 | 924 ms |
| aarch64 raspi4b, TCG | 4.2 s | 596 ms | 297 / 52 | 2461 ms |
| aarch64 raspi3b, TCG | 3.7 s | 667 ms | 268 / 57 | 1990 ms |
| x86_64, TCG, UEFI (OVMF) | 20.8 s | 291 ms | 60 / 13 | 1056 ms |
| x86_64, TCG, BIOS | 7.6 s | 252 ms | 62 / 14 | 642 ms |
| i386 (default), TCG, BIOS | 18.2 s | 327 ms | 137 / 21 | 2001 ms |

The PC rows include the firmware, Limine and loading the data partition
(i386 here read 467 files in 13.7 s; x86_64 473 in 1.0 s), so their wall
time is mostly not the kernel. The raspi machines are single-threaded TCG
with no `-cpu` choice, hence slower than TCG `virt`.

## x86_64

```bash
sh tools/baremetal/mk-image.sh --arch x86_64              # -> build/baremetal-x86_64/disk.img
sh tools/baremetal/run-qemu.sh --arch x86_64              # qemu-system-x86_64, SeaBIOS
sh tools/baremetal/run-qemu.sh --arch x86_64 --uefi       # QEMU's edk2 (OVMF) firmware
```

The disk layout is the PC one (boot + data partitions); the boot
partition also carries `/EFI/BOOT/BOOTX64.EFI` (Limine's UEFI loader), and
`limine.conf` says `protocol: limine`. `limine64.zig` holds the Limine
requests (framebuffer, memory map, module, HHDM, executable address), sets
up SSE, and replaces Limine's page tables with its own: the kernel's
higher half copied over, plus an identity map of the low 4 GiB in 2 MiB
pages, so drivers keep using physical addresses as pointers. The heap is
the largest usable range below 4 GiB. DMA addresses of kernel statics go
through `arch.physAddr` (the image runs at `0xffffffff80000000`); SB16
checks that its buffer is below 16 MB and disables itself otherwise (it
is, under QEMU: the image lands near 500 MB). The kernel is built with the
`kernel` code model and no red zone (C too). `-cpu qemu64` (x86-64
baseline: SSE2 doubles). Verified in QEMU (TCG): UEFI and BIOS boot to
the launcher, calculator typing over PS/2 (`42 × 2 = 84`), DHCP on the
NE2000. Sound: SB16, AC'97 and HDA all play (see Audio, "Recordings";
the SB16's ISA DMA buffer is the first 8 KiB of the heap, below 16 MiB,
since the image itself sits near the top of RAM). Not tried: a real PC.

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
  is read once at boot (until two reads agree, century from register
  0x32), and CLOCK_REALTIME is that epoch plus millis. `/vibe/clock.conf`
  holds `tz=+HHMM` (the offset `localtime` applies, so
  `env.system.time` renders local) and `rtc=utc|local`; with `local` the
  boot epoch is shifted by the offset. Serial logs
  `clock: rtc=utc tz_offset=-28800s epoch=...`.
- **Entropy (entropy.zig).** No RDRAND on a pentium3 or in DOSBox-X, so
  the pool is timing. At boot: CMOS RTC registers, the TSC, the heap
  bounds, and 4096 TSC deltas around a PIT latch + port 0x61 read. That
  boot sample is credited by a most-common-value min-entropy estimate,
  divided by 4: in QEMU TCG the most common low byte appears 2829-2894
  times out of 4096 (0.50-0.53 bits/sample), so 513-546 bits are
  credited. After boot every IRQ XORs the TSC and IRQ number into a
  64-word ring (no hashing in IRQ context), and the keyboard and mouse
  also mix in their data bytes. Keyboard, mouse and disk IRQs credit 1
  bit each; the 1 kHz timer credits none. The main thread folds the ring
  into a BLAKE2s-256 pool. Output is ChaCha (`std.Random.DefaultCsprng`)
  keyed from the pool, and every secure request first re-keys from fresh
  pool input. `randomSecure` fails with `EntropyUnavailable` until 128
  bits are credited; `random` never fails. libc exports `getrandom`
  (`GRND_RANDOM` means the secure path, which returns `EAGAIN` until it
  is seeded), `getentropy`, `arc4random` and `arc4random_buf`. Boot logs
  16 secure bytes (different on every boot) and a chi-square over 64 KiB
  of output (195 and 253 on two QEMU boots; 255 expected).
- **BerrryIo (io.zig).** The kernel's `std.Io`. Its vtable is a copy of
  `std.Io.failing` (every slot unsupported) with overrides for the slots
  our drivers back: `now` (real = RTC + PIT, monotonic = PIT), `random`,
  `randomSecure`, and the fiber slots below. The std code that takes an `Io`
  (`std.crypto.tls`, `std.http`) will run on it.
- **Fibers (fiber.zig).** Cooperative tasks behind BerrryIo's `async`,
  `concurrent`, `await`, `cancel`, `group*`, `sleep`, `futex*`,
  `checkCancel`, `recancel` and `swapCancelProtection`. The context switch
  is std's x86_64 one in i386 registers: esp, ebp and eip are saved and
  every other register is a clobber. std's `fiber.zig` covers only
  aarch64/riscv64/x86_64. Each fiber gets a 64 KiB heap stack. Fibers
  only switch to and from the main context (a star). The kernel main loop
  calls `runReady` every pass; it repeats passes while fibers wake each
  other, up to 64. A blocking Io call made from the main context pumps
  the fibers and halts until the next IRQ. IRQ handlers never touch
  fibers. Boot selftest in QEMU:
  - three concurrent tickers (10/20/30 ms x 3) interleave `aabacbcbc` in
    91 ms, not 180;
  - a futex ping-pong of 2000 handoffs takes 15 ms (about 7.5 us per
    switch under TCG);
  - a fiber sleeping 30 s and canceled after 20 ms returns `Canceled`;
  - a group of 4 sums to 10 and frees itself.

  A heartbeat fiber then ticks once a second for the life of the kernel
  (`alive ... fibers=1 switches=... heartbeat=19` at 20 s), and the
  launcher/Notes drive is unchanged.
- **x87.** `arch/x86/cpu.zig` loads control word 0x027f (double precision, all
  exceptions masked). Limine leaves extended precision on, which made
  JS doubles round differently from every other host (the launcher grid
  drifted). `host.zig` logs a C and a JS math selftest at boot
  (`selftest JS: ... 0.30000000000000004 ...`) whose output must match
  the other hosts.
- **Pointer.** The mouse runs at 8 counts/mm and 200 samples/s (PS/2
  defaults are 4 and 100). The host accelerates per packet on
  max(|dx|, |dy|): 1:1 up to 3 counts, x2 above 3, x3 above 8, so small
  aiming moves stay exact. `/vibe/mouse.conf` overrides the thresholds
  (`accel=3,8`) and gains (`gain=2,3`). Checked in QEMU: ten +2 packets
  move 20 px, one +5 packet 10 px, one +20 packet 60 px.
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
- **Display: virtio-gpu (virtio_gpu.zig).** When PCI has a 1af4:1050
  (QEMU `-device virtio-vga` or `virtio-gpu-pci`; `run-qemu.sh --gpu
  virtio-vga|virtio`, default `std`), the host switches the panel to it
  before the engine opens the display. virtio-vga is also a VGA with VBE,
  so Limine boots in its VBE mode exactly as with std VGA and the screen
  shows that until SET_SCANOUT. The driver is virtio 1.0 "modern" PCI:
  vendor capabilities (common, notify, device config in BAR4), VERSION_1
  only, a 16-entry control queue and cursor queue, no IRQ (the used ring
  is polled, every wait gives up after 1 s). It creates one B8G8R8X8
  resource (the byte layout fb.zig's fast path already writes), attaches
  a heap buffer as its backing and scans it out; `fb.addr` then points
  at that buffer, so `presentDiff` and the cursor write cached RAM
  instead of trapped VRAM. Every write grows a damage rect and
  `fb.flush()` at the end of a present sends one TRANSFER_TO_HOST_2D +
  RESOURCE_FLUSH pair for its bounding box, nothing when no pixel changed.
  The pointer is a 64x64 hardware cursor (UPDATE_CURSOR once, MOVE_CURSOR
  per move), so it never touches the panel; QEMU's `screendump` does not
  show it. Size: the VBE size Limine set, or `mk-image.sh --gpu-size WxH`
  (`/vibe/gpu.conf` `size=WxH`, e.g. 600x800 or 1236x1648: the resource
  and scanout are that size and QEMU resizes its window); with no VBE at
  all (`--gpu virtio`), the display info's size. `/vibe/gpu.conf` also
  takes `cursor=sw` (fb.zig's software arrow) and `off` (stay on VBE).
  Serial: `gpu: virtio-gpu 800x600 scanout 0 (display 1280x800, 2
  queues, hardware cursor)`, or `gpu: none (vbe)`. No device, or any
  failure before SET_SCANOUT (the device is reset, which puts virtio-vga
  back on VGA), leaves the VBE path as it was; DOSBox-X, js-dos and real
  hardware never see a difference.
  After the switch, a device that stops answering (a control-queue
  timeout, DEVICE_NEEDS_RESET in its status, 3 error responses in a row,
  a stuck cursor queue) is reset and the panel falls back at runtime:
  fb.zig gets the VBE mode saved at init and the software cursor again,
  and the host re-allocates the raster at the VBE size (`raster_alloc`
  + screen metrics + `update_env_geometry`, the iOS host's resize path),
  so a `--gpu-size 600x800` panel re-lays out at 800x600 instead of
  being cropped. The new shadow is inverted, so the next present writes
  every pixel to VRAM. One line: `gpu: virtio-gpu no answer on the
  control queue after N flushes; back to vbe 800x600`. With no VBE mode
  at boot (`--gpu virtio`), the line ends `no vbe mode to go back to,
  display off`: `fb.ok` goes false, presents do nothing, and the kernel
  keeps running. `mk-image.sh --gpu-conf fail_after=N` fakes the death
  after N flushes; checked in QEMU for virtio-vga at 800x600 and at
  600x800 (the launcher comes back at 800x600 on VGA, software cursor
  drawn) and for virtio-gpu-pci (display off, `alive` lines continue).
  Measured in QEMU TCG on a loaded Mac, launcher with a scripted walk
  through the welcome pages (same image, fresh data): present_us median
  3560 (std VGA) vs 3779 (virtio-vga) on frames that changed pixels,
  2822 vs 3182 on frames that changed none, so the difference is noise:
  in QEMU the std VGA framebuffer is plain RAM, and the time is the
  full-screen shadow compare either way. Screenshots match apart from
  the clock and the (hardware) cursor. `--gpu virtio` boots too: Limine
  falls back to text mode, `fb` starts not ok, and virtio-gpu supplies
  the panel.
- **Heap.** About 30 size classes from 16 B to 64 KiB, each with its own
  free list, plus a page-rounded first-fit list for large blocks. Every
  block has an 8-byte header, so `free` and `malloc_usable_size` need no
  lookup. A bad free panics. Two instances: `main` for everything, and
  `pinned` (`heap.allocPinned`) for what must stay resident at a fixed
  physical address: fiber stacks, the virtio-gpu backing, audio rings.
  Without the demand-paged heap both are one region.
- **Virtual memory (vm.zig, arch/x86/paging.zig).** x86 only (i386 and
  x86_64; aarch64 keeps its own map and none of this). i386 turns paging
  on with an identity map of 4 GiB in 4 MiB PSE pages (a CPU without PSE
  keeps paging off), split into 4 KiB tables where needed; x86_64 reuses
  limine64's identity map. Guard pages (unmapped): page 0 (null
  pointers), the boot stack's lowest page, one below every fiber stack,
  the end of each heap region. A page fault prints the address, what it
  is and which fiber's stack holds esp; a stack overflow faults again
  pushing the frame, so the double fault runs on its own stack (i386: a
  task gate to a second TSS, x86_64: IST1) and reports the same:

  ```
  *** DOUBLE FAULT eip=262bda esp=16cb000 ebp=16cb004 cr2=16caffc
      fiber #1 of 2 (running): stack 16cb000-16cf000 (16 KiB), entry 262bc0, STACK OVERFLOW into its guard page
  *** CPU EXCEPTION 14 (page fault) err=2 ... cr2=10
      10: null page
      in the main context (sp c0ca0c)
  ```

  (`mk-image.sh --disk-conf faulttest=fiber|null|heap|wtext|xheap`.)

  Kernel code and rodata are read-only once paging is on: `linker.ld` /
  `linker-x86_64.ld` mark `ro_start`..`ro_end` (i386: after the multiboot
  header and the ISA DMA buffer, which stay writable), vm.zig clears W on
  those 4 KiB entries (the i386 identity map's 4 MiB pages around the
  kernel are split for it) and sets CR0.WP, without which ring 0 ignores
  read-only pages. On x86_64 with NX (CPUID 0x80000001 EDX bit 20; EFER.NXE
  set) rodata, data and bss are no-execute, so is every 2 MiB page of the
  low identity map (heap, MMIO, framebuffer: nothing runs from it; the
  kernel runs from its higher-half map) and every heap window page. The
  i386 kernel uses non-PAE tables, which have no NX bit. Boot log and the
  two fault tests:

  ```
  vm: kernel ffffffff80000000-ffffffff8029c000 read-only (668 pages: code 2116 KiB, rodata 556 KiB), NX on: rodata/data/bss 2651 pages, identity map 2048 x 2 MiB, heap window
  vm: faulttest: write to kernel code at ffffffff800e7020 (faultTest)
  *** CPU EXCEPTION 14 (page fault) err=3 cs=8 eip=ffffffff800e71a5 eflags=10282
      cr2=ffffffff800e7020: protection violation, write (read-only page)
      ffffffff800e7020: kernel code (read-only: a write to code)
  vm: faulttest: call into the heap at 100048040
  *** CPU EXCEPTION 14 (page fault) err=11 cs=8 eip=100048040 eflags=10282
      cr2=100048040: protection violation, instruction fetch (no-execute page)
      100048040: heap window
  ```

  i386: `vm: kernel 104000-40e000 read-only (778 pages: code 2596 KiB,
  rodata 516 KiB), NX n/a (i386 non-PAE)`, and `faulttest=wtext` reports
  the same way. `/vibe/disk.conf` `wp=off` leaves it all writable and
  executable (the A/B). Frame cost, `app.canvas` paged with 24 arrow keys
  under `--perf`, median `render_us` of the 24 render frames (QEMU TCG on
  a Mac at load average 50-160 from other jobs, so a 2x spread between
  identical runs): i386 15.3 / 17.9 ms protected vs 17.0 / 18.7 ms with
  `wp=off`; x86_64 14.1 ms vs 14.6 ms. No difference above the noise. The
  physical alias of the kernel in the identity map stays writable.

  With less than
  1536 MiB of RAM (or `swap=on`) `main` becomes a demand-paged virtual
  window bigger than RAM (i386: from just above RAM to 2 GiB; x86_64:
  4-8 GiB) and `pinned` is the first 40-64 MiB of RAM. A page is
  zero-filled on first touch from the frame pool; when the pool is empty
  a clock (second chance on the accessed bit) evicts a page to the swap
  file, `/swap.bin` on the data partition (`tools/baremetal/mk-swap.sh
  --mb N`; the kernel uses the file's longest contiguous cluster run),
  and leaves the slot number in the not-present entry. A slot belongs to
  its page until the page is freed: a page read back keeps it as a clean
  copy (dropped unchanged on the next eviction, rewritten in place if
  dirty), and when heap.zig frees a large block of the window,
  `vm.discard` gives its whole pages back (resident ones' frames to the
  pool, swapped ones' slots to a bitmap; the next touch zero-fills). So
  the file holds the live heap that does not fit in RAM, not every page
  the heap ever touched. Swap I/O is DMA
  straight to the frame (AHCI or IDE bus master), so it needs no paged
  memory. Checked in QEMU, i386 `-m 320` on AHCI with a 256 MiB swap
  file: Claude Code (peak 331 MiB heap) runs `--version` and exits 0;
  `vm: faults 88329 (zero 86848, in 1481 108 ms, out 22293 2878 ms),
  frames 66122/66122 used, swap 22293/65536 slots`. Frame cost of
  paging, `app.canvas` paged with the arrow keys under `--perf` (i386,
  `-m 512`, so the window is on): median frame 16.8 ms with paging, 21.3
  ms with `vm=off`, i.e. within the noise of a loaded Mac.

  Slot reuse under pressure: `--disk-conf memstress=400,340` (vm.zig, at
  boot once swap is attached: 96 heap blocks of 256 KiB-7 MiB, 340 MiB
  live, one block freed and a new one allocated per round, every page
  tagged and checked before its free), i386 `-m 320`, AHCI, 256 MiB swap:

  | | slots in use | peak | end |
  | --- | --- | --- | --- |
  | slots freed (default) | 20983 / 18706 / 19137 at rounds 100 / 200 / 350 | 24154 | 400 rounds, 1681 MiB written, 0 page errors, 648 slots in use after the frees; `vm: faults 498899 (zero 431351, in 67548 4115 ms, out 83439 6989 ms, discards 430319)` |
  | `swapfree=off` (the old log) | 13680 / 50293 at rounds 0 / 50 | 65536 | `vm: swap full`, out of memory before round 100 |

  Limits: no swap before the data partition is mounted; small blocks
  (64 KiB and under) stay in their class lists and keep their pages; the
  large-block list does not coalesce, so the window's bump pointer still
  climbs (867 MiB of the 1520 MiB i386 window after those 400 rounds,
  though only 340 MiB is live): a long enough run of mismatched sizes
  ends with the window, not the swap file, full.
- **ramfs.** The tar module is served in place: no copy, read-only bytes.
  A write copies the file into the heap. `mkdir`, `rename` (for the
  engine's atomic state writes), `unlink` and `opendir`/`readdir` work.
- **Disk (ata.zig, ahci.zig, fat32.zig, persist.zig).** Polled (no disk
  IRQ), FLUSH CACHE after every write. Three paths, picked at boot and
  logged (`ata: ... ide_dma, lba48` or `ahci: 8086:2922 abar ... polled
  DMA`):
  - AHCI (PCI class 01:06:01: QEMU `-device ahci`, q35's ICH9, any PC
    since ~2008): the first port with an ATA signature, one command slot,
    READ/WRITE DMA EXT, a 512 KiB static bounce buffer per command.
    `ahci.zig` plugs into `ata.zig` as its `backend`, so fat32/persist
    do not know which controller they talk to.
  - IDE bus-master DMA (PIIX/ICH BAR4, i440FX in QEMU): PRD table + a
    512 KiB static bounce, 48-bit LBA when the drive has it, the fastest
    UDMA mode the drive offers set first.
  - PIO with READ MULTIPLE: no PCI IDE function (DOSBox-X, ISA), or
    `/vibe/disk.conf` `pio`.

  Claude Code's 80,447 KB load (QEMU TCG, loaded Mac; `claude-term:
  loaded ... from FAT32 in`), and persist's boot load of 478 files:

  | | PIO | IDE DMA | AHCI |
  | --- | --- | --- | --- |
  | i386, Claude | 9807 ms, 8.2 MB/s | 1547 ms, 52 MB/s | 1219 ms, 66 MB/s |
  | i386, persist load | 8274 ms | 3210 ms | 2819 ms |
  | x86_64, Claude | 9819 ms, 8.2 MB/s | 1389 ms, 58 MB/s | 1500 ms, 54 MB/s |
  | x86_64, persist load | 10105 ms | 3341 ms | 1540 ms |

  (The older PIO baseline, one `inw` per word, was 13-18 s.) Not tried: a
  real SATA disk, NCQ, more than one command in flight. FAT32 with long file names: 8.3 aliases with
  `~N` tails, LFN checksums, directories that grow, all FAT copies
  written. The whole FAT is cached (2 MiB for the 512 MiB partition)
  with a dirty bit per FAT sector. `persist.zig` mounts partition 2 of
  the MBR, loads `/state` and `/data` into `/vibe/state` and
  `/vibe/data` at boot (16 files in 11-22 ms in QEMU), then writes
  through: `vfs.zig` reports every create/write/truncate/unlink/rename/
  mkdir, and the main loop flushes at most once a second (one note edit:
  1-2 files, 3-19 ms). A file whose content hash matches what is on disk
  is skipped, and so is a deleted file that never reached the disk (the
  engine's atomic-save tmp files), so an idle system writes nothing.
- **Sound (sb16.zig, ac97.zig, hda.zig, audio.zig, pcm_js.zig).** See "Audio" below.

## Audio

One output stream, 44.1 kHz mono, mixed in the card's IRQ:

```
env.pcm.write(u8) ─┐  source 0  (2^18-frame ring, 5.9 s; promises settle in the main loop)
BerrryHost.pcm_*  ─┤  source 1  (2^16 frames; the native sink a C mixer such as wine's feeds)
/vibe/audiotest   ─┤  source 2  (the boot test tone)
env.audio         ─┘  source 3  (2^16 frames; the file player, player_js.c: WAV + MP3)
        │ IRQ: sum x gain, clamp to s16, into the DMA block that just played
        v
SB16: auto-init DMA over 2 blocks of 1024 frames   AC'97: 32 descriptors over 2 blocks
virtio-sound (aarch64 virt): 2 TX buffers of 1024 frames
HDA: one output stream, 2 BDL entries over 2 blocks
```

- **Why env.pcm.** It is the PCM contract iOS (`PCMPlayer.m`) and Android
  (`pcm_android.c`) already export: `start()`, `write(Uint8Array)` ->
  Promise, `status()` -> `{playing, frames, lead, queued, underruns,
  error}`, `stop()`. `lib/_tone.js` picks it (kind `'pcm'`), so
  `app.chords`, synthwave's `env.midi` music (`midiSynth` is on every host:
  TinySoundFont is in the engine and renders f32 that the app writes to
  `env.pcm`) and `lib/_wine_audio.js` need no change. `BerrryHost.pcm_*` is
  wired to source 1 too, for C mixers. `env.pcm` is installed, and
  `capabilities.audio` is true, only when a card was found.
  `env.pcm.mixes` is true here: a stream plays over the other sources
  instead of pausing them, so `_tone.js` also takes env.pcm for
  `{mix: true}` sounds (grill's sizzle under its alerts); on iOS and
  Android a mixing sound still goes to their native sound pools.
- **env.audio** (`src/player_js.c`, installed with env.pcm). The file
  player `lib/_player.js` drives, with iOS `AudioPlayer.m`'s contract:
  `play(path)`, `queue([{path, stream}], i)`, `pause/resume/stop`,
  `seek(ms)`, `volume(0..1)`, `status()` -> `{handle, queueOwned, index,
  playing, buffering, position, duration, ended, error, volume}`. WAV (PCM
  8/16-bit, mono or stereo, any rate) and MP3 (minimp3, CC0,
  `vendor/minimp3/`), mixed to mono and resampled to 44.1 kHz (linear).
  Opening copies the file and walks the MP3 frame headers (duration, and
  the frame index seek uses). The main loop decodes into the ring, at most
  30 ms per pass. A queue moves on to the next track at the end and wraps.
  An http(s) URL is fetched whole through http.zig first (`buffering`,
  8 MiB cap); a live stream (`stream: true`, the radio) never ends, so it
  reports "Live streams do not play on this host". `_player.scanLibrary`
  lists `.mp3`/`.wav` under `VIBE_DATA/music` (the data partition's
  `/data/music`, copied in with `mcopy`). A track end counts one underrun
  in the `audio:` line.
- **virtio-sound (aarch64 `virt`).** `virtio_snd.zig`, found by
  `board_virt.zig` on virtio-mmio (device id 25, SPI 16 + slot). Control
  queue synchronous at boot: `PCM_INFO`, then the first output stream that
  has S16 at 44.1 kHz (QEMU's: 1-2 channels, so mono), `SET_PARAMS`
  (period 1024 frames, buffer 2 periods), `PREPARE`, two blocks queued,
  `START`. Each used TX buffer (xfer header, PCM, status: three
  descriptors) is mixed again and requeued in the IRQ. `inBlock` comes from
  the time of the last returned buffer. QEMU returns buffers in bursts off
  its audio timer, so the `late` count is high (200-470 per minute, max
  gap ~125 ms) while the recording is clean: its own buffer covers it.
  `run-qemu-aarch64.sh --audio out.wav|none|coreaudio`. The Pi boards have
  no audio driver.
- **SB16.** DSP reset at 0x220, then 0x240 (or `A` from
  `/vibe/sb16.conf`); version via 0xE1. IRQ and DMA channels come from the
  SB16 mixer (0x80, 0x81), else the conf, else 5/1/5; the IRQ is then
  confirmed with a forced DSP interrupt (0xF2) on each candidate (the
  guess, 5, 7, 9, 10; lines with a handler are skipped). DSP 4.x: 16-bit
  signed mono at 44.1 kHz on the 16-bit channel (0x41 rate, 0xB6); `bits=8`
  uses 8-bit unsigned on the 8-bit channel (0xC6). DSP 2.x/3.x: 8-bit at
  22.05 kHz (time constant 211 = 22222 Hz, 0.8% sharp; 0x48 + 0x1C); the
  mixer averages source pairs. The DMA buffer is a static 8 KiB array
  aligned to 4 KiB (4 KiB used at 16-bit) in the `.lowdma` section, which
  `linker.ld` places at the start of the image (0x102000), so it stays
  below 16 MiB however large the kernel grows (the wine kernel is 19 MB).
  Checked below 16 MiB at boot; it cannot cross a 64 KiB page. Aligning it
  to 8 KiB raised `.text`'s alignment and pushed the multiboot header out
  of the ELF's first 8 KiB (Limine: "Invalid magic").
- **AC'97.** Used when no SB16 answers. PCI scan for 8086:2415, BAR0
  (mixer) and BAR1 (bus master), I/O + bus mastering on, cold reset off,
  wait for codec ready, VRA on and the front DAC at 44100 Hz (refused if
  the codec cannot). The controller moves 16-bit stereo, so the mono mix
  goes to both channels. Each IRQ refills the block before CIV and moves
  LVI behind it, so the engine never stops. PCI interrupt line from config
  0x3C (11 in QEMU); the handler checks the status register, but
  `arch.setIrqHandler` holds one handler per line.
- **HDA (hda.zig).** Tried when no SB16 or AC'97 answers: the first PCI
  function of class 04:03 (QEMU `-device intel-hda -device hda-duplex`,
  8086:2668; `ich9-intel-hda` too; every PC since about 2005). BAR0 MMIO,
  memory + bus master on, controller reset (CRST low then high, 2 ms for
  the codecs to show in STATESTS), then CORB/RIRB in static memory (256
  entries each where the controller offers it), one verb at a time, polled.
  RIRBCTL's response-interrupt bit is set although nothing listens: QEMU
  stops reading the CORB after RINTCNT responses until RIRBSTS.RINTFL has
  been raised and cleared, and only raises it with that bit on (CIE stays
  off in INTCTL, so it never reaches the IRQ line). Every codec's audio
  function group is walked: output-capable pins wired to something
  (config default connectivity not "none"; speaker, then headphones, then
  line out, then the rest of the outputs) are routed back to a DAC through
  the connection lists (depth 5: selectors get the index, mixers the input
  amp unmuted, every amp on the way at its 0 dB step, EAPD on where the
  pin has it, HP amp on headphone pins), and every DAC reached gets
  stream tag 1 and format 0x4011 (44.1 kHz, 16-bit, stereo), so line out,
  speaker and headphones play together. The stream is the first output
  descriptor (after GCAP's input ones): a 2-entry BDL over two blocks of
  1024 frames with interrupt on completion; the IRQ (PCI line, shared)
  checks INTSTS, clears the descriptor's status and mixes the block the
  link position (LPIB) is not in, so a merged IRQ cannot swap the halves.
  QEMU: `hda: codec 0 (1af40022) pin 3 (dev 0, cfg 00004010) <- dac 2`.
  Not tried: real hardware (codec quirks, pins that need jack sensing),
  MSI, 48 kHz-only codecs (the format is fixed at 44.1 kHz).
- **Timing.** 1024 frames per block: 23.2 ms, 43.07 IRQs/s at 44.1 kHz
  (46.4 ms and 21.5/s at 22.05 kHz). Two blocks are mixed ahead, so a
  write is heard 23-46 ms after the mixer takes it, and a fresh
  `env.pcm.start()` reports `lead` 2048. Once started, the card keeps
  running (silence when no source is open). The IRQ code is integer only:
  the ISR stubs do not save the x87 state.
- **Counters.** `audio:` on serial every 10 s: blocks, underruns (a started
  source running dry; a stream left open after its last write counts one,
  its end), late IRQs (more than 1.5 block periods after the previous one,
  by the PIT) and the largest IRQ gap.

### Apps that make sound

| App | API | Bare x86 |
| --- | --- | --- |
| `app.chords` | `_tone` -> env.pcm (JS voices, mixed by `env.midi.voices`) | plays (below) |
| `app.grill` | `_tone` with `mix: true` | env.pcm, through `env.pcm.mixes` |
| `app.music` | `_player` -> env.audio | WAV and MP3 from `data/music`; public-domain downloads use Android's DownloadManager |
| radio control | `_player` -> env.audio, `stream: true` | no: live streams never end |
| synthwave, wine MIDI | `env.midi` + env.pcm | plays: mk-image.sh puts GeneralUser GS (32 MB) on the data partition (`data/wine/midi/GeneralUser-GS.sf2`; `--no-soundfont` skips it). QEMU SB16: synthwave's loop starts about 3 s after the tap (SoundFont load included), 0 late blocks |
| wine wave out | `_wine_audio` -> env.pcm / `pcm_*` | yes |
| recorder, tuner | `_mic` (`audioCapture`) | no capture |
| sound settings | `_volume` | Android only |

### Real-time synthesis under TCG

QEMU on an M1 emulates i386 in software, and every x87 instruction is a
softfloat helper. Measured per iteration in QuickJS on bare metal: empty
loop 570 ns, `Math.sin` 4030 ns, `Math.exp` 3230 ns. The musl `sin`/`cos`
that compiler_rt brings are polynomial code on doubles. `libc.zig` now
exports `sin`/`cos` on x87 `fsin`/`fcos` (|x| < 2^62; above that `sinl`/
`cosl` reduce the argument): `Math.sin` 1810 ns, `Math.cos` 1780 ns. An x87
`exp` was only 12% faster and lost digits near 709.7, so it stayed musl.

`app.chords` synthesised every voice in JS, one float sample at a time:
6750 ns per voice-sample, so an 8-second G chord took 8312 ms to render
and the sound came out about 8 s after the tap. `env.midi.voices(out,
voices, startFrame, gain)` (engine/midi.c, every host) mixes the same
voice objects (an Int16 wavetable, Q16 phase with linear interpolation,
Q30 decay envelope, attack ramp) into an Int16Array and writes `phase` and
`env` back; chords uses it when `env.midi.voices` exists and keeps the JS
loop otherwise. The G chord now renders in 78-185 ms and D in 27-29 ms.

### Recordings

Measured with `--audiotest` and `tools/baremetal` runs, the WAV analyzed
in Python (rising zero crossings: frequency, cycle lengths more than 5% off
the median = glitches, runs of 8+ samples under |200| inside the tone =
dropouts):

| Run | Card | Tone in the recording | Glitches / dropouts | Kernel counters |
| --- | --- | --- | --- | --- |
| QEMU `tone 440 1000` | SB16 16-bit, IRQ 5, DMA 5 | 1000.0 ms, 440.00 Hz | 0 / 0 | underruns 0, late 0 |
| QEMU `js 440 1000` (env.pcm, 4 chunks) | SB16 16-bit | 1000.0 ms, 440.00 Hz | 0 / 0 | chunks resolved 0.2 s apart |
| QEMU `stream 440 10000`, boot into the clock | SB16 16-bit | 10000.0 ms, 440.00 Hz | 0 / 0 | underruns 1 (the end), late 0 |
| QEMU `tone`, `bits=8` | SB16 8-bit, DMA 1 | 1000.0 ms, 440.00 Hz | 0 / 0 | underruns 0 |
| QEMU `tone` and `stream ... 10000` | AC'97, IRQ 11 | 1000.0 / 10000.0 ms, 440.00 Hz | 0 / 0 | underruns 0 / 1 (the end) |
| QEMU `tone 440 1000`, i386 | HDA (8086:2668 + hda-duplex), IRQ 11 | 1000.0 ms, 440.01 Hz | 0 / 0 | underruns 0, late 0, max gap 19-21 ms |
| QEMU `tone 440 1000`, x86_64 | HDA | 1000.0 ms, 440.01 Hz | 0 / 0 | underruns 0, late 0 |
| QEMU `tone 440 1000`, x86_64 | AC'97 | 1000.0 ms, 440.01 Hz | 0 / 0 | underruns 0, late 0 |
| QEMU `tone 440 1000`, x86_64 | SB16 16-bit, DMA 5, buffer at 0x100000 | 986 ms, 440.00 Hz | 0 / 1 (host at load 30+) | underruns 0, late 0 |
| DOSBox-X `tone` | SB16 16-bit, IRQ 7 (from the mixer, probed) | 991.6 ms, 443.75 Hz | 31 / 0 | underruns 0, late 0, 43.06 IRQs/s over 130 s |
| DOSBox-X `stream ... 10000`, clock | SB16 16-bit | 9702.4 ms | 211 / 0 | underruns 1 (the end), late 0 |
| QEMU aarch64 virt `tone 440 1000` (hvf) | virtio-sound, 1 ch, virtio-mmio slot 28 (INTID 76) | 1000 ms, 439.0 Hz, peak 16383 | 0 dropouts | underruns 0 |
| DOSBox-X `tone`, `--sbtype sbpro2` | DSP 3.2, 8-bit 22.05 kHz | 975.9 ms, 443.5 Hz (the card plays 22222 Hz) | 0 / 0 | underruns 0 |

App runs, driven by monitor `mouse_move`/`mouse_button`, recorded with
`-audiodev wav` (or `coreaudio` plus the monitor's `wavcapture`):

| Run | Card | In the recording | Kernel counters |
| --- | --- | --- | --- |
| `app.chords`, tap G, then the progression | AC'97 | G 196/248/292 Hz, 2.80 s; the progression 12.2 s with no gap | underruns 2 (the one-shot ends), late 0 |
| `app.chords`, G | AC'97 on coreaudio + `wavcapture` | 196/248/292/392/588 Hz, 2.80 s, RMS 4572 | stderr: only the input voices |
| `app.chords`, G | SB16 (DSP 4.5, IRQ 5, DMA 1/5) | same spectrum, 2.80 s | underruns 1, late 0 |
| `app.chords`, G (inputtest click), i386 | HDA | 196/294 Hz peaks; the same waveform as AC'97 on the same image (decay tail and its five sub-threshold dips at the same offsets), RMS 4205 vs 4233 | underruns 0, late 0 |
| `app.music`, tap the first of 2 tracks (5 s 523 Hz WAV at 22.05 kHz stereo, 6 s 660 Hz MP3 at 128 kb/s) | AC'97 | 523.0 Hz for 5.05 s, then 659.5 Hz for 6.05 s, then the queue wraps; RMS 2045 (the source file: 2047.5) | underruns 0 in the first 10 s |
| same, pause 3 s, resume, seek the MP3 to 76% | AC'97 | 3.05 s of silence, then the rest of the WAV, then the MP3 jumps from 1.9 s to about 4.5 s | underruns 3 (track ends, pause) |
| same | SB16 | identical to AC'97 | underruns 0, late 0 |
| same | AC'97 on coreaudio + `wavcapture` | 523 Hz [0.05-5.10 s], 660 Hz from 5.15 s | stderr: only the input voices |

The player's CPU cost (timed in `bm_player_pump`): the 6.06 s MP3 decoded
and resampled in 1394 ms (23% of real time under TCG), its header walk
1-3 ms for 97 KB; the 5 s WAV in 8-11 ms.

**coreaudio.** With `-audiodev coreaudio` QEMU 10.2.2 opens the output
voice (`ac97.po`, or the SB16's) and the guest is heard on the Mac's
default output. The only messages are `Could not create a backend for voice
ac97.pi` / `ac97.mc`: the AC'97's line-in and mic inputs, which the
coreaudio backend does not do. They are harmless. To record what coreaudio
plays, send `wavcapture <file> snd` to the monitor (deprecated in 10.2, but
it works).

HDA's latency is the other cards': the first sample of the tone lands
46 ms (2048 frames, the two prefilled blocks) after the stream starts.
`stream 440 10000` (env.pcm from JS in 50 ms chunks) on i386 while the
Mac ran other jobs at load average 100: HDA 84 underruns, AC'97 62 on the
same image a minute later, both with 0 late IRQs: the JS producer was
starved, not the card. At load 30, x86_64: HDA 9.9 s of 440.09 Hz with 1
underrun (the first block, before JS had queued), 0 late, max gap 21
ms; SB16 booted through UEFI, 10.0 s of 440.00 Hz, 1 underrun, 0 late.

QEMU's recordings are bit-exact sines: every cycle 100.227 samples, the
first sample of the tone 2048 frames (46 ms, the two prefilled blocks)
after the card starts. DOSBox-X's are short by 0.8-3%: every glitch is a
cycle 6-19 samples short, the glitches come every 21-23 ms, and at mixer
`rate=48000` they move to DOSBox-X's own mixer block (1024 frames = 21.3 ms
there) rather than ours. Those samples are dropped by DOSBox-X's mixer
between the emulated card and SDL's disk driver: the guest counters show
no late IRQ and no underrun, and the card's IRQ rate in DOSBox-X matches
44100/1024 to 4 digits. Under QEMU (TCG) the kernel's PIT clock runs at
0.77x the audio clock (55.7 blocks per PIT second), with or without the
sound card: QEMU drops PIT ticks, so `millis()`-based numbers there are low.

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
  - pthreads (`src/threads.zig`): mutexes, conds (with clock ids and
    timeouts), once, attrs are real, over the fibers. `pthread_create`
    fails for the kernel and engine (callers do the work inline); the wine
    guest's calls are renamed to `berrry_wine_pthread_create`/`_join`,
    which run each thread on a fiber (see `docs/berrry-wine.md`, "Bare
    metal").
  - sockets and `pipe` fail.
  - `poll` sleeps.
  - `getenv` is fixed.

HarfBuzz is C++, so it is not linked. `getenv("BERRRY_SHAPING")` returns
`"0"`, which selects the engine's stb_truetype layout, and the `hb_*`
symbols are inert Zig stubs that keep `shape.c` linkable. Complex scripts
(Arabic shaping, Indic) therefore render unshaped.

### Shared PCI interrupts

QEMU puts AC'97 (00:03.0) and the NE2000 (00:04.0) on IRQ 11. `arch/x86/cpu.zig`
keeps up to 4 handlers per line: `shareIrqHandler` (PCI: AC'97, ne2k-pci)
appends one and switches the line to level-triggered in the ELCR (ports
0x4d0/0x4d1); `setIrqHandler` (ISA: SB16, ne2k-isa) owns the line alone.
Each handler checks its own device's status register first.

Checked 2026-11-30 in QEMU (`--ac97 --net ne2k-pci`, both on IRQ 11): a
5 s `env.pcm` stream while `env.http` fetched 1 MiB twice. The 1 MiB text
body arrived complete (1,048,576 bytes, 9,752 KB/s). The AC'97 recording
was 5000.0 ms at 440.00 Hz with 0 glitches and 0 dropouts. An earlier run
had one 322-sample dropout at 0.62 s (1 underrun).
A binary body read as text comes back shorter (787,146 characters for
1 MiB of random bytes); `binary: true` is still unverified.

## Networking (pci.zig, e1000.zig, ne2k.zig, net.zig, http.zig, tls.zig)

- **PCI.** Configuration mechanism #1 (0xCF8/0xCFC), every bus/slot/
  function, one serial line per device
  (`pci 00:03.0 10ec:8029 class 020000 network bar0=io:c000 irq=11 pin=A`).
  4-7 ms for 5-6 functions in QEMU, 16 ms for 2 in DOSBox-X.
- **NE2000 (DP8390).** PCI 10ec:8029 first (BAR0 I/O, interrupt line from
  config space), else ISA at 0x300/0x280/0x320/0x340/0x360. Reset is
  write-0x1f-read-0x1f, then CR=0x21 must read back (QEMU does not set
  ISR.RST). The MAC comes from the PROM (word mode, so every byte is
  doubled; bytes 28/30 must be 'W'). 16-bit remote DMA; card memory
  pages 0x40-0x45 hold one TX frame, 0x46-0x7f the RX ring. An ISA card's
  IRQ is found by autoprobe: mask the line, trigger a remote-DMA-complete
  and read the PICs' IRR (3, 5, 9, 10, 11 tried; QEMU's 9 and DOSBox-X's
  10 both found). The IRQ handler only acks the card and counts; the
  main loop drains the ring (two-part copy across the wrap, ring reset on
  a bad header, overflow recovery per the datasheet). `/vibe/net.conf`
  `off` disables it, `ne2k=IO,IRQ` pins an ISA card.
- **Intel e1000 (e1000.zig).** Tried first: PCI 8086:100e (82540EM,
  QEMU's `-nic e1000`, VirtualBox and VMware's default) and the other
  8254x ids, plus 82574L (10d3, legacy descriptors). BAR0 MMIO; reset,
  link up (SLU + ASDE), MAC from RAL0/RAH0 (else the EEPROM through
  EERD, both register layouts), 32 RX descriptors of 2 KiB and 8 TX in
  static kernel memory (so never paged), CRC stripped. Polled from the
  main loop like the NE2000; the shared PCI IRQ only reads ICR (acks)
  and wakes `hlt`. `/vibe/net.conf` `e1000=off` skips it. Checked in
  QEMU (`run-qemu.sh --net e1000`, user-mode networking), i386 and
  x86_64:

  | | i386 | x86_64 |
  | --- | --- | --- |
  | NIC up | 6 ms | 4 ms |
  | DHCP bound (10.0.2.15) | 601 ms | 545 ms |
  | `GET https://example.com/` (TLS 1.3, DNS 35-38 ms) | 200, 577 B, 693 ms | 200, 577 B, 185 ms |
  | `GET https://www.google.com/` | 200, 89,978 B, 328 ms | |
  | GET 1 MiB from the Mac (10.0.2.2) | 16,786 KB/s | 19,320 KB/s |

  x86_64 after the run: `net: e1000 rx 749 pkts 1071 KB, tx 384 pkts 22
  KB, tx full 0, irqs 115`. The 82574L (QEMU `-device e1000e`,
  `run-qemu.sh --net e1000e`) needs no other code: it keeps the legacy
  descriptors, QEMU loads its MAC into RAL0/RAH0, and the same driver
  brings it up (x86_64: `e1000: 8086:10d3 mmio feb80000 irq 11 ... link
  up 1000 Mb/s`, DHCP bound in 6 ms, `GET https://example.com/` 200, 577
  B, 259 ms). Not tried: real hardware, the 82574L's extended
  descriptors and MSI-X, interrupt moderation, checksum offload.
- **lwIP 2.2.1**, vendored in `vendor/lwip/` (92 files, 41,731 lines:
  core, IPv4, DHCP, DNS, ARP, Ethernet, headers; unmodified, checked by
  `tools/baremetal/vendor-lwip.sh`). Configuration in
  `src/lwip/lwipopts.h`: `NO_SYS=1` with the raw API only, lwIP's
  `mem_malloc`/`memp` on our heap, TCP MSS 1460 and an 8 x MSS window.
  `sys_now` is `millis()`. `LWIP_RAND` and the TCP initial sequence
  number come from `io.randomSecure` (the entropy pool's ChaCha). The
  main loop calls `net.poll()` every pass: drain the NIC, then
  `sys_check_timeouts`. DHCP starts at boot; serial logs
  `net: dhcp bound in N ms: ip ... gw ... dns ...`.
- **env.http (http.zig + http_js.c).** The `BerrryHost.http` hook.
  `http://` and `https://` (HTTPS below): HTTP/1.1 GET/POST/PUT/DELETE with the widget's
  headers and body, `Connection: close`, a Content-Length, chunked or
  close-delimited body, up to 5 redirects, 8 MiB cap, 30 s timeout, 8
  requests at once. The callback gets `{status, body, json, error}`
  (`json` only when the body looks like JSON; `binary: true` gives
  `bytes`). With no lease the
  error is `network is down (no DHCP lease)`; a refused port gives
  `connection refused or reset`, an unknown name `could not resolve host`.
  Each request logs `http: GET url -> 200 body=N B; dns, connect, first
  byte, total ms, KB/s` (plus `TLS 1.3 CIPHER handshake N ms` for https).
- **Capability.** `network` is false at boot and turns true when DHCP
  binds (the host then repaints, so a widget waiting on it re-renders).
  It does not go through the `io.zig` `net*` slots yet; env.http talks to
  lwIP's raw TCP API directly.
- **Test widget.** `dev/nettest@full` (`app.nettest@full`) waits for
  `network`, fetches the `/vibe/nettest` URLs one after another and shows
  status, bytes, ms and KB/s per URL (serial: `nettest: ...`).

Measured (QEMU 10.2.2 TCG, `-cpu pentium3`, user-mode networking; the
server is `python3 -m http.server` on the Mac's 127.0.0.1, which the
guest reaches as 10.0.2.2):

| | ne2k-pci | ne2k-isa (irq 9) | DOSBox-X ne2000 + slirp (irq 10) |
| --- | --- | --- | --- |
| NIC up | 1 ms | 3 ms | 5 ms |
| DHCP bound (10.0.2.15) | 3-5 ms | 4 ms | 2 ms |
| GET 26 B JSON, total | 14-20 ms | 19 ms | 49 ms |
| GET 1 MiB, total | 49-65 ms | 67 ms | 514 ms |
| 1 MiB throughput | 15,753-20,897 KB/s | 15,283 KB/s | 1,992 KB/s |
| same, seen by the widget (`env.http` call to callback) | 14,629-18,963 KB/s | 14,027 KB/s | 1,775 KB/s |

- DNS: `example.com` resolved through slirp's 10.0.2.3 in 24 ms, then one
  `GET http://example.com/` returned 200, 577 B, 60 ms total.
  `no-such-host.invalid` fails in 26-88 ms.
- Framing against a test server: chunked body, 302 redirect, a
  close-delimited 17,000 B body, 404 with a JSON body, POST with a 22 B
  body and a custom header all come back right.
- `--net none`: `net: no supported network card (NE2000 ISA/PCI)`,
  `network` stays false, the app shows its waiting state.
- 1 MiB: 743 frames in, 380 out, 0 ring overruns.

### Network time (sntp.zig)

Once DHCP binds, on every arch, `net.zig` starts one SNTP query (RFC
4330, lwIP raw UDP, port 123) so the wall clock is right on boards with
no RTC (a Pi starts at epoch 0, and every certificate then fails "not
yet valid"). Up to 3 tries of 3 s, DNS re-resolved per try. A reply
counts only if it echoes our random transmit timestamp, comes from a
synchronized server (LI != 3, mode 4/5, stratum 1-15) and is after
2026-01-01 (`FLOOR`); the time is the server's transmit time plus half
the round trip, and the clock steps once (`libc.epoch_at_boot`, whole
seconds). If all three fail, the fallback is the `Date:` header of a
plain HTTP `HEAD /` (port 80). Neither is authenticated; a wrong clock
makes TLS fail closed, not open. `/vibe/clock.conf`: `ntp=HOST` (default
`pool.ntp.org`), `ntp=off`, `timehttp=HOST` (default `example.com`,
`off`); `mk-image.sh --ntp HOST|off`. `mk-image.sh --rtc-none` (clock.conf
`rtc=none`) ignores the RTC, which is how a Pi is tested on `virt`.

Serial: `sntp: try 1: pool.ntp.org (IP) err 0`, then `sntp: clock set by
sntp to SECONDS (stepped N ms) at boot+N ms` and `sntp: stratum N, rtt N
ms`. Verified on aarch64 `virt` (hvf, `--rtc-none`, QEMU user network,
2026-12-11): clock 0 -> 1797009885 (2026-12-11 17:24:45 UTC, within a
second of the Mac) at boot+17.6 s, 4.1 s after the lease (stratum 1, rtt
1118 ms on a host at load average ~60); then Claude Code's HTTPS to
api.anthropic.com verified the chain (TLS 1.3, `Invalid API key` with
the fake key).

### HTTPS (tls.zig)

`std.crypto.tls.Client` (TLS 1.2 and 1.3) runs over the same lwIP raw TCP
connection http.zig already uses, so HTTP framing, redirects, caps and
timeouts are shared with plain http. Chosen over filling `BerrryIo`'s 13
`net*` slots + `netLookup` and using `std.http.Client` (1,873 lines with
its own framing, connection pool and CA rescan): about 300 new lines in
`tls.zig` plus 150 in `http.zig`, against the 465-line http.zig that was
already tested.

- **Shape.** lwIP calls back on the main loop; `tls.Client` wants
  blocking `std.Io.Reader`/`Writer`. Each connection gets a fiber
  (`fiber.spawn`, 384 KiB stack): its Reader takes bytes queued by
  `tcp_recv` (and acks them with `tcp_recved` as they are consumed) and
  parks on a futex word when empty; its Writer `tcp_write`s and parks when
  `snd_buf` is 0. The main loop wakes it on recv, sent, FIN and error.
  Plaintext goes straight into the request's response buffer. Buffers per
  connection: TLS record in 16.7 KB + 8 KB, out 16.7 KB, plaintext 8 KB +
  2 KB, about 58 KB, freed (and zeroed) when the request ends.
- **Roots.** Mozilla's bundle, curl's `cacert-2026-11-05.pem` (118 roots,
  200,116 B, sha256 `427c0642...8497285`), is embedded with `@embedFile`
  and checked by `tools/baremetal/vendor-cacert.sh` (`--update` fetches the
  dated file named by `DATE`/`SHA` in the script from curl.se).
  Parsed on the first https request into a `Certificate.Bundle`: 118 of
  118 in 7-8 ms, 124 KB. Validation is std's: chain to a root, hostname
  (DNS and IP SANs), validity dates against the RTC (`Io.Clock.real`,
  step 1). There is no switch to skip it.
- **Test roots.** `mk-image.sh --extra-ca CA.pem` copies one PEM to
  `/vibe/ca-extra.pem`, which tls.zig adds next to the Mozilla roots and
  logs with `WARNING`. Only for test images; the default image has none.
- **Entropy.** The 240-byte client random/key-share seed comes from
  `io.randomSecure` (the ChaCha pool, step 3).
- **Errors** reach the callback's `error`: `TLS: certificate is not for
  HOST`, `TLS: certificate expired`, `... not yet valid (clock N)`,
  `... not trusted (no known root)`, `TLS: server alert NAME`, and `TLS
  connection truncated (no close_notify, body not framed)`.

Measured (QEMU 10.2.2 TCG, `-cpu pentium3`, ne2k-pci; a Python `ssl`
server on the Mac with a P-384 test CA passed through `--extra-ca`):

| | result |
| --- | --- |
| first https request (roots parse + TLS 1.3, RSA-2048 leaf) | handshake 171-180 ms |
| later TLS 1.3 handshakes, RSA-2048 leaf | 71-77 ms (205 ms in one run) |
| TLS 1.2, ECDHE-RSA | 71-76 ms |
| TLS 1.3, ECDSA P-256 leaf | 88 ms |
| 1 MiB, TLS 1.3 AES-256-GCM | 3,112 KB/s (329 ms) |
| 1 MiB, TLS 1.2 AES-256-GCM | 3,150 KB/s |
| 1 MiB, TLS 1.3 / 1.2 ChaCha20-Poly1305 | 4,633 / 4,571 KB/s (221 ms) |
| 1 MiB, plain http, same run | 18,962 KB/s |
| fiber stack peak | 257 KB (RSA leaf), 228 KB (EC leaf) of 384 KiB |
| heap peak after one 1 MiB GET, http vs https | 22,550K vs 23,131K (+581 KB) |
| kernel `.text`+`.rodata` | 1,375,499 B -> 2,633,691 B (+1,229 KB, of which 195 KB is the PEM) |

- Real site with only the Mozilla roots (no `--extra-ca`): `GET
  https://example.com/` twice -> 200, 577 B; TLS 1.3
  CHACHA20_POLY1305_SHA256, handshake 178 and 204 ms, total 268 and 303 ms.
- Chunked body (5,014 B), 302 redirect, 1 MiB body: right length every time.
- Wrong hostname -> `TLS: certificate is not for 10.0.2.2`; expired leaf ->
  `TLS: certificate expired`; a close-delimited body without close_notify ->
  `TLS connection truncated`.
- Not covered by std (so not by us): TLS 1.2 with an ECDSA certificate
  (std's 1.2 has only ECDHE-RSA suites; such a server answers
  `handshake_failure`), client certificates, session resumption (every
  request is a full handshake), revocation (no OCSP/CRL).
- DOSBox-X 2026.12.01 (Homebrew, dynamic core, NE2000 ISA + slirp; same
  test CA, 2026-12-06): all 15 requests right. Handshakes are 10-20x
  QEMU's: 1.0-1.3 s against the Mac server (TLS 1.3 RSA/ECDSA, TLS 1.2
  RSA), 1.4-2.0 s for example.com, google.com, api.github.com, httpbin.org;
  roots parse 65 ms. 1 MiB: 308 KB/s AES-256-GCM (1.3 and 1.2), 429 KB/s
  ChaCha20. Chunked, 302 redirect, expired leaf (`certificate expired`) and
  TLS 1.2 + ECDSA leaf (`handshake_failure`) behave as in QEMU. On a
  redirect the logged `dns` time counts from the first request.

## Voodoo Graphics compositor (voodoo.zig, voodoo_layers.zig)

DOSBox-X emulates a 3dfx Voodoo Graphics (SST-1, PCI 121a:0001) next to
the S3. When one is on the bus, the kernel uses it as the layer engine's
GPU compositor: `BerrryHost.layers_present` is set (the same external
presenter contract iOS's Core Animation presenter follows), so the engine
keeps `r->base` free of layers and hands over the scene, and the card draws
base + layers + cursor into its back buffer and swaps. QEMU has no Voodoo;
there, and when the card fails a check, nothing changes (the S3/VBE
framebuffer path below).

`voodoo.zig` (the driver):

- Init finds the card (PCI scan; `net.zig` reuses it), enables memory
  access, writes `initEnable`, resets the FBI and TMUs, and sets an RGB565
  mode that matches the VBE panel: 800x600 (VESA 60 Hz timings) or
  640x480, double buffered (976 KB a buffer at 800x600, of 2 MB).
- Before the card takes the monitor over (fbiInit0 VGA pass-through), it
  checks a fast fill and an LFB write by reading them back, and probes the
  TMU size: a texture at 2 MB that draws the colour stored at 0 means
  2 MB, otherwise 4 MB (`--voodoo-maxmem`).
- One serial line either way:
  `voodoo: SST-1 at d0000000, 800x600 RGB565 double buffered (976 KB per
  buffer), TMU0 2 MB` or `voodoo: ...` with the reason it stopped.
- Fast fill, LFB writes (32-bit, the engine's pixels as they are), LFB
  reads (RGB565, for `--fbdump`), texture download (one LOD per texture,
  at most 256x256, 8:1 aspect), textured alpha-blended quads (two
  triangles, any affine map, bilinear when scaled or rotated) and a swap
  on vertical retrace. Every wait is bounded (`timeouts()` counts them).

`voodoo_layers.zig` (the compositor):

| What | Texture | Why |
| --- | --- | --- |
| base (`r->base`) | 20 RGB565 tiles (256x256, edges cut into power-of-two spans), ~1000 KB | opaque, the panel's own format; base can stay a CPU raster |
| opaque layer tile | RGB565 | no blend, exact up to 565 |
| layer tile with alpha 0/255 only | ARGB1555 | blended, 5 bits a colour |
| layer tile with soft alpha | ARGB4444 | the SST-1's only format with more than 1 bit of alpha and 4+ bits of colour |
| 1x1 opaque item (swipe backdrop) | none: a fast fill | |
| incoming swipe page (points into `r->base`) | none: drawn from the base tiles | |
| mouse cursor | 16x32 ARGB1555 | drawn last |

- Colour in ARGB1555/4444 tiles is ordered-dithered (4x4) toward what
  the RGB565 base shows, so a layer over paper (#F5F0E6) averages to the
  base next to it (green 243.5 against 243 over an 8x8 block, full-size
  dump) instead of a one-step tint band at the tile edge. A half-size
  `--fbdump` samples only the even texels of the pattern and shows a
  tint there that the panel does not have: use `fbdump 1`.
- Base: after a frame that drew into base (a render, or a software layer
  frame), base is compared with `r->shadow` word by word in 16-row bands,
  and only the changed span of each band is downloaded. A layer-only frame
  downloads nothing for base. (The engine's `diff_shadow` uses `memcmp`,
  which is bytewise here: ~60 ms a frame under DOSBox-X.)
- Layers: one texture set per `texture_serial`, downloaded again only when
  `texture_version` changes; per-tile format from the pixels; 48 entries,
  LRU. A layer is cut into 256x256 tiles and, at its right and
  bottom edges, power-of-two spans down to 16 (`spans()`: 172 = 128 + 32 +
  12 padded to 16), not one 256 tile padded around the rest: a 172x152
  launcher icon takes 56 KB instead of 128 KB, and the launcher's 17-layer
  page (13 icons, header, section bar, pager) fits the 1049 KB a 2 MB TMU
  leaves, where it used to fall back to software every frame. An item
  entirely outside the screen or its clip (a prefetched page parked beside
  the visible one) is skipped and costs no texture memory until it moves
  in. Opacity is color0 alpha times texel alpha; the clip rect is done in
  software for axis-aligned items and with the card's clip for rotated
  ones.
- Texture memory after the base: 1049 KB with 2 MB per TMU, 3095 KB with
  `--voodoo-maxmem`. A bump allocator; when a scene does not fit, every
  layer texture is dropped and the scene downloaded once more, and when it
  still does not fit `layers_present` returns 0 and the engine blends that
  frame in software (correct pixels, CPU speed; logged as `voodoo: scene of
  N items does not fit ... software frame (K so far)`).
- `env.capabilities.voodoo` is true and `env.layers.stats().compositor` is
  `"voodoo"` (`BerrryHost.compositor_name`; NULL = `"host"`).
- `--fbdump` reads the card's front buffer (RGB565, widened to 8 bits)
  instead of the VBE framebuffer, in the same E9 format.

Running it: `run-dosbox.sh --voodoo software` (default `off`, which writes
`voodoo_card=false`: DOSBox-X's own default `auto` puts the card in every
run), `--voodoo-maxmem` for 4 MB TMUs. `--voodoo opengl` sets
`output=opengl`, which needs a window: under `SDL_VIDEODRIVER=dummy`
DOSBox-X exits with `VOODOO: opengl init error` the moment the card takes
the display (after the kernel's init lines). Headless runs use `software`.

Numbers (DOSBox-X 2026.12.01, dynamic core, `mk-image.sh --perf --boot
'app.layertest@full()'`, a tap on Step every 2 s from 40 to 90 s, medians
of the `perf:` lines after 39 s):

| | layer frames in the window | layer frame total | its comp / present | render frame total | its present |
| --- | --- | --- | --- | --- | --- |
| CPU (`--voodoo off`) | 136 | 39.0 ms | 19.8 / 19.3 ms | 162.6 ms | 20.9 ms |
| Voodoo (`software`) | 245 | 15.7 ms | 12.9 ms (card draw + swap) / 0.04 ms | 122.2 ms | 49.3 ms (diff + base download) |

The launcher (`--voodoo software` and `off`, `--fbdump`) matches the CPU
frame within 4% per channel (RGB565) everywhere but the clock text; the
layer test differs in 263 of 120000 half-size pixels after 26 steps (the
rotated card's bilinear edges).

## The host (host.zig)

`@cImport("engine.h")` gives the Zig side `Runner`, `Options`,
`BerrryHost`, `GestureTarget` and `BerrryKeyEvent`. The host table:

- `display_open`: framebuffer size.
- `present`: changed pixels plus cursor, or the Voodoo composite.
- `layers_present`: only with a Voodoo (above).
- `frame_end`: re-arms the timer.
- `describe`: capabilities.
- `battery_percent`, `raster_color=1`, `env_layers=1`, VSYNC cadence.

Capabilities:

- Present: `baremetal`, `framebuffer`, `touch`, `hardwareKeyboard`.
- `voodoo` when the Voodoo compositor is on (then also
  `layers_present`, and `env.layers.stats().compositor` is `"voodoo"`).
- `audio` when a card is detected (and `env.pcm`, above).
- `network`: true once DHCP binds (see Networking).
- Off: `overlayKeyboard`, `pty`, `terminal`,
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
3. Runs `netPoll`: NIC drain, lwIP timers, HTTP timeouts, and the
   `env.http` callbacks of finished requests.
4. Renders when `pending_render` is set or the widget timer is due;
   otherwise composes a layer frame or saves state when due.
5. When idle, `sti; hlt` until the next interrupt (the PIT wakes it every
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
| M5 boots into the launcher; DOSBox-X | done | `m5-home.png` (default boot, no `/vibe/boot`); DOSBox-X: `dosbox-frame.png` from `--fbdump`, below |
| M6 state and notes survive a reboot (ATA + FAT32) | done | `persist-sheet.png`: write a note, quit QEMU, boot again; `persist: loaded 16 files`, the nav stack and the note come back; `mtype ::/state/app-notes-full.json` on the host shows it |
| M7 audio: SB16 + AC'97 (+ virtio-sound on aarch64 virt), env.pcm, env.audio | done | "Audio" above: 440 Hz test tones recorded from QEMU (SB16, AC'97, virtio-sound) and DOSBox-X (SB16, SB Pro 2); `app.chords` and `app.music` (WAV + MP3) recorded from QEMU on AC'97, SB16 and coreaudio |
| M7 NE2000 + lwIP DHCP/DNS/TCP, `env.http` (plain HTTP) | done | `app.nettest@full` in QEMU (ne2k-pci, ne2k-isa) and DOSBox-X: numbers under Networking |
| M9 Windows programs: `env.wine` linked in (`mk-image.sh --wine`) | done | Solitaire deals on a click and Notepad takes typing in QEMU; Solitaire deals on a scripted click in DOSBox-X. aarch64 virt (hvf): Solitaire, Notepad (type, save, reopen), Moorhuhn and Pinball with sound on virtio-sound; QEMU raspi3b: Solitaire. Numbers and how to run: `docs/berrry-wine.md`, "Bare metal" |
| M8 HTTPS: `std.crypto.tls.Client`, 118 Mozilla roots | done (QEMU) | `app.nettest@full`: TLS 1.2/1.3 against a test CA, bad host/expired refused, `https://example.com/` 200 on the embedded roots; numbers under HTTPS |
| A1-A3 aarch64 on QEMU virt (`-Darch=aarch64`) | done (QEMU) | launcher, calculator typing, taps, DHCP + HTTPS under hvf and TCG; virtio-blk data disk (state, Claude Code 2.1.337: `--version`, `--help`, TUI to `❯`, docs/baremetal-claude.md "aarch64"); SNTP sets the clock with the RTC ignored; "aarch64 / Raspberry Pi" above. No virtio-gpu (ramfb) |
| A4 Raspberry Pi 3/4 (`kernel8.img`) | QEMU only | raspi3b/raspi4b boot to the launcher, serial keyboard; SD card (`sd.img`, persistent data partition), DWC2 USB with hubs, HID keyboard + tablet/mouse, CDC-ECM USB Ethernet (DHCP, HTTPS 200 on raspi3b); never run on a physical Pi. Pi 4 EMMC2, VL805 xHCI and GENET not written (QEMU lacks them) |
| X1 x86_64 (`-Darch=x86_64`, Limine protocol) | done (QEMU) | UEFI (OVMF) and BIOS boot to the launcher, calculator typing; "x86_64" above |

### DOSBox-X

`run-dosbox.sh` writes a conf and boots a copy of the disk
(`dosbox-disk.img`, so a rebuild can run meanwhile) with
`imgmount 2 dosbox-disk.img -t hdd -fs none` then `boot c:`. The machine
is `svga_s3` with 512 MB, a `pentium_iii` CPU, the dynamic core, and
`bochs debug port e9=true`: the kernel mirrors every serial line to port
0xE9, which DOSBox-X logs immediately as `LOG: Bochs port E9h: ...` (the
paced UART takes minutes). DOSBox-X 2026.01.02 on macOS.

Result: the kernel boots to the home launcher and keeps rendering. One
run (full image, i586 kernel):

- Limine 8.7.0 loads 9.5 MiB of kernel and a 7 MiB ramfs through int13.
- `ramfs: mounted root.tar: 433 files`.
- The C and JS math selftests print the same lines as QEMU.
- `engine: app loaded in 585 ms`, `first frame in 103 ms`; then
  ~2 frames/s (render 37 ms + present 66 ms per frame), heap 20.4 MiB
  live after 180 s, no faults.

The root cause of the earlier failures was **CMOV**. LLVM emits it all
over an i686 (`pentiumpro`) build, and DOSBox-X's cores do not run it:

- `core=normal`/`full` stop with `CPU:LOAD:Unhandled code 0 opcode 34d`
  (DOSBox numbers 0F-prefixed 32-bit opcodes from 0x300; 0x34d is
  0F 4D, CMOVGE), and then `E_Exit: Illegal descriptor type C for int D`
  as the #UD is delivered through a broken IDT.
- `core=dynamic` mis-executes it instead of faulting: the kernel ran
  (memory map and early prints matched QEMU) and then looped forever
  printing `multiboot: flags=`, the first `std.fmt` integer print.

Fix: the kernel is built for `pentium` (i586: no CMOV) by default;
`--cpu pentiumpro` gives the i686 build back. The i586 kernel is 4.6%
larger (.text 1,017,631 B against 973,307 B) and renders the QEMU launcher pages pixel for
pixel apart from the clock. Smaller fixes made on the way: an early
GDT/IDT before the first print (`arch.earlyInit`), so faults report an
eip and 16 code bytes; `cld` at `_start`; both PICs masked at `_start`;
UART detection by scratch register and pacing at the real baud rate.

Proof of a frame: there is no usable window here (SDL/OpenGL and the
surface output both segfault, so runs use `SDL_VIDEODRIVER=dummy`), so
`--fbdump SEC` makes the kernel dump the panel at half size (every 2nd
pixel of every 2nd row) as hex lines
on port 0xE9 and `tools/baremetal/e9-frame.py` turns them into a PNG
(`build/baremetal/dosbox-frame.png`).

Networking: `run-dosbox.sh` enables DOSBox-X's NE2000 (`nicbase=300
nicirq=10`) on its built-in slirp backend (libslirp 4.9.1, the same
10.0.2.x layout as QEMU, host loopback reachable as 10.0.2.2). The ISA
probe finds it, the IRQ autoprobe finds 10, DHCP binds and env.http works
(numbers in the Networking table); `--net none` turns it off.

The emulated machine, one conf line per flag (values checked against
DOSBox-X 2026.12.01's own config strings; a bad value stops the script):

| flag | conf line | default | values |
| --- | --- | --- | --- |
| `--voodoo` | `[voodoo] voodoo_card` | `off` (writes `false`) | `off`, `software`, `opengl`, `auto` (`opengl`/`auto` also set `output=opengl`, which needs a window) |
| `--voodoo-mem` | `[voodoo] voodoo_maxmem` | `4` | `4` (2 MB frame buffer + one 2 MB TMU), `12` (4 MB + two 4 MB TMUs); `--voodoo-maxmem` = `12` |
| `--cycles` | `[cpu] cycles` | `max` | `max`, `auto`, `N` (written `fixed N`: a fixed instruction rate, repeatable on a loaded host) |
| `--core` | `[cpu] core` | `dynamic` | `dynamic`, `normal`, `full`, `simple` |
| `--cputype` | `[cpu] cputype` | `pentium_iii` | `pentium`, `pentium_mmx`, `ppro_slow`, `pentium_ii`, `pentium_iii`, `pentium_4` (the kernel needs i586 + x87) |
| `--mem`, `--memsize` | `[dosbox] memsize` | `512` | MB; a wine image needs 1024 |

`--perf`, `--inputtest FILE` and `--gps NAME` are passed to mk-image.sh;
the Voodoo itself: "Voodoo Graphics compositor".

Options added for the Claude runs: `--mem MB` (default 512; 2048
tested), `--autoexec LINE` (a DOSBox-X command before `boot c:`, e.g.
`autotype -w 30 -p 10 h i enter`, the only keyboard a windowless run
has), and `--fbdump 'SEC EVERY'` (dump a frame every EVERY ms after SEC;
`e9-frame.py LOG 'out-%03d.png'` writes one PNG per dump). Half size
drops pixel columns, so 1-pixel text strokes vanish and title bars and
menus look garbled: for text use `fbdump 1` in an `--inputtest` file
(full size, `SEC fbdump STEP`).

When DOSBox-X exits 139 at SDL/OpenGL init on every try, run it with
`SDL_VIDEODRIVER=dummy` (about 1 start in 3 succeeds on 2026-12-01, against
0 of 18 without it).

DOSBox-X's TSC is cycle-derived, so the boot jitter estimate credits
11-700 bits from run to run (QEMU: ~360). `install.sh --entropy-seed`
writes 32 random bytes to `/vibe/data/entropy.seed`; the kernel mixes
them in at boot, credits 256 bits and rewrites the file with fresh output
so a seed is never reused. Without it Claude Code can stop at
`randomUUID` with `entropy source not ready`.

**x87 NaN compares are wrong in DOSBox-X** (dynamic and normal core,
2026.01.02). The JS selftest ends in `nan:` + nine comparisons against
NaN/undefined that must all be false: QEMU prints `nan:000000000`,
DOSBox-X `nan:111110111` (`NaN < 0`, `NaN > 0`, `NaN <= 0` ... true;
only `==` is right). DOSBox-X flags an unordered `fucom` as "greater"
(C3=C2=C0=0), and clang's `seta`/`setae` after `fnstsw; sahf` read that
as true. Worked around for JS: `build.zig -Dx87_nan_safe` (default on)
compiles QuickJS with `-DCONFIG_X87_NAN_SAFE`, which
`hosts/kindle/quickjs-x87-nan-safe.patch` uses to test a float64
operand's bits for NaN in `js_relational_slow` before the FPU compare;
other hosts build the same source without the define. DOSBox-X then
prints `nan:000000000`. Cost: the boot selftest's `selftest cmp` (1M
double `<`) is 1398-1720 ms without and 1511-2399 ms with it in QEMU
(PIT time on a loaded host, 3+6 runs); `BM_X87_NAN_SAFE=false
mk-image.sh` builds without it. The other ~900 x87 compares in C
(libm, `Math.max`, sort comparators) are not covered. Solitaire's garbled title and menu in a
half-size DOSBox-X dump were the dump's decimation, not this
(`docs/berrry-wine.md`).

Do not plain-`kill` a running DOSBox-X: it opens a "guest system is
running, quit?" dialog and keeps running (and holding the disk), and the
next start then sits at the DOS prompt. Use `kill -9` on its PID.

Wine (`mk-image.sh --wine`) puts third-party Windows programs on the data
partition: keep such a `disk.img` local, never publish or share it (the
script prints a WARNING at the start and after the copy). It needs `--mem 1024` (the guest's 512 MB
linear memory is a heap allocation). Its kernel is 19 MB in memory; the SB16 DMA
buffer sits at 0x102000 regardless (`.lowdma`), and the wine image finds
the SB16 (`sb16: DSP 4.5 at 220, IRQ 5`). Input for scripted runs:
`mk-image.sh --inputtest FILE`.

Still rough: DOSBox-X sometimes segfaults at start (exit 139; rerunning
works; in one session 3 of 4 starts crashed before the kernel
ran, with and without the NE2000, so it is not the NIC; on 2026-12-01
4 of 8 starts with `--mem 2048` exited 139 within 2 s, at `INT10:Set
Video Mode 3`, before Limine), `-time-limit` is not enforced, and the `normal` core has segfaulted
inside Limine (on 2026-12-01 it booted, ~2x slower than dynamic).
Started from a shell with no GL context, DOSBox-X 2026.01 crashes in
`OUTPUT_OPENGL_Select` (`glGetString`) every time;
`SDL_VIDEODRIVER=dummy sh tools/baremetal/run-dosbox.sh ...` runs it
without a window (read the screen with `--fbdump`).

## Limits and next steps

- Every present is a full 800x600 copy. The engine's dirty tracking
  (`diff_shadow`/`dirty_regions`) could narrow it.
- The data partition is the only persistent storage. The rest of the
  ramfs is read-only from the image, and a write outside `/vibe/state`
  and `/vibe/data` is lost at power-off. No fsck: a power cut during a
  flush can leave lost clusters (FSInfo free counts are marked unknown).
- No IPv6, no PTY or threads. HTTPS limits: see HTTPS
  (no TLS 1.2 + ECDSA, no resumption, no revocation).
  Network RX is polled from the main loop; a busy render delays it. Capability-gated apps hide or show
  their unavailable state.
- No HarfBuzz (see above).
- Hot reload doesn't apply here; rebuild the image.
- Paging catches null pointers, stack overflows, heap-end overruns and
  writes to kernel code on x86, and on x86_64 a jump into data (see
  "Virtual memory"), but the rest of the identity map is read-write, so a
  stray write into another live object still corrupts memory silently.
  aarch64 has no guard pages.
- A PS/2 wheel (IntelliMouse) could map to swipes.
- Voodoo: 16-bit colour only (the SST-1 has no 32-bit mode); with 2 MB
  TMUs a full-screen layer scene (the welcome pages, a launcher swipe)
  does not fit next to the base tiles and falls back to software frames;
  only TMU0 is used; `--voodoo opengl` untested (needs a window).

### Plan: std.Io on our drivers

Zig 0.17's `std.Io` is one vtable of 110 function pointers: `dir*`/`file*`
(about 60), `net*` (13), `now`/`sleep`/`clockResolution`,
`random`/`randomSecure`, `async`/`concurrent`/`await`/`cancel`/group
calls, and `futex*`. `BerrryIo` (`io.zig`) is one implementation of it,
backed by our drivers. Any slot we don't back keeps `std.Io.failing`'s
behavior (unsupported, network down, no entropy). Order:

| Step | Slots | Backed by | State |
| --- | --- | --- | --- |
| 1 | `now` | CMOS RTC + PIT; `realtime` also feeds TLS certificate dates | done |
| 2 | (engine fs) | ATA (IDE bus-master DMA, PIO fallback) or AHCI + our FAT32/LFN (`persist.zig`); `dir*`/`file*` adapters next | done for `env.state`/`env.fs` |
| 3 | `random`, `randomSecure` | entropy pool -> ChaCha (above) | done |
| 4 | `async`, `concurrent`, `await`, `cancel` | cooperative fibers driven by the main loop (`fiber.zig`, i386 context switch). We stay i386 because DOSBox-X has no 64-bit CPU. Audio and NIC RX stay IRQ-driven. | done |
| 5 | (audio) | SB16 (DOSBox-X and QEMU) and a mixer fed by `env.midi` (TinySoundFont) and the tone/player libs; AC97 later | done: SB16 + AC'97, `env.pcm` + `BerrryHost.pcm_*`, `env.audio` for WAV + MP3 files (see Audio); no live streams |
| 6 | `net*` | lwIP 2.2.1 (C, BSD-3, `NO_SYS=1`; about 37k lines for core + ipv4 + dhcp + dns + ethernet + api), fetched by a pinned, sha256-checked script; NE2000 first, then e1000 | |
| 4 | `async`, `concurrent`, `await`, `cancel` | cooperative fibers driven by the main loop. `std/Io/fiber.zig` covers only aarch64/riscv64/x86_64, so we need an i386 context switch and reuse the rest of its design. We stay i386 because DOSBox-X has no 64-bit CPU. Audio and NIC RX stay IRQ-driven. | |
| 5 | (audio) | SB16 (DOSBox-X and QEMU) and a mixer fed by `env.midi` (TinySoundFont) and the tone/player libs; AC97 later | |
| 6 | `net*` | lwIP 2.2.1 (C, BSD-3, `NO_SYS=1`), vendored (92 files, 41,731 lines, checked against the signed release by `vendor-lwip.sh`); NE2000 ISA + PCI | done for `env.http` over NE2000 (raw lwIP API); the `net*` slots and e1000 are next |
| 7 | (HTTPS) | `std.crypto.tls.Client` (TLS 1.2 and 1.3) over http.zig's lwIP connection, one fiber per connection, with the 118 Mozilla roots embedded and loaded through `Certificate.Bundle.parseCert`. No BearSSL or mbedTLS. | done (`tls.zig`; `std.http.Client` waits for the `net*` slots) |
| 8 | | e1000, AC97 | done: e1000 (e1000.zig), AC97 (step 5) |

Other std pieces worth using: `std.compress` (flate, zstd), `std.tar` for
`root.tar`, `heap.DebugAllocator` in debug builds, and `std.debug.Dwarf`
for symbolized fault traces.
