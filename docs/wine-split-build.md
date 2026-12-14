# Compiling the wine guest's wasm2c output on several cores

Status: steps 1-2 landed (2026-12-14): the cmp guard and `WINE_SPLIT` (default 8)
are in `tools/wine/build-wine.sh` and every consumer; measured results in
"Landed: steps 1-2" below. Steps 3-5 are open.
The benchmark script is `tools/wine/split-bench.sh`.

Summary: wasm2c 1.0.37 already has `--num-outputs N`. With N = 8 and 8
parallel compiler jobs, the iOS compile of the guest drops from 94.5 s to
16.5-18.0 s on an M1. Total CPU stays about the same (86-90 s against 91-99
s). The four wabt patches work unchanged. The guest runs with identical block
counts and memory hashes. Separately, a `cmp` guard in `tools/wine/build-wine.sh`
would turn the most common rebuild (a reset wabt tree regenerating a
byte-identical `wa.c`) into 0 s on every host.

## Landed: steps 1-2 (2026-12-14, guest 3fdef0cc2)

What changed:

- `build-wine.sh` runs wasm2c into `build/wine/w2c.tmp` and moves a file
  over only when `cmp` says it differs, so a reset wabt tree that writes the
  same bytes keeps every mtime. The stamp is `wa.sha256` (`<guest sha> n=<N>`;
  the old `wa.c.sha256` is gone).
- `WINE_SPLIT` (default 8; 1 = one `wa.c`) passes `--num-outputs N`. The
  parts are `wa_0.c .. wa_<N-1>.c` plus `wa-impl.h` (no include guard, so
  they cannot be concatenated into one TU). They compile with up to
  `WINE_JOBS` (default: core count) clangs through `xargs -P`; each logs to
  `cc-<name>.log`. C and objects left from another N are deleted, never
  globbed into a link. `build/wine/wa.list` names the current files.
- Android.mk reads `wa.list` (ndk-build `-jN` compiles them); the Makefile
  passes `WINE_SPLIT`. iOS and Mac libs add `-fvisibility=hidden` (0 exported
  `w2c_wa_*` symbols in the app; the strong hidden `berrry_wine_install` still
  wins over the weak stub). Kindle wine objects add `-g0`. The host runner,
  harness, iOS project and Mac build take the printed object list unchanged.
- Bare metal: `wine_build.zig` compiles the listed files (`-Dwine-split=N`,
  from `WINE_SPLIT` in `mk-image.sh`) with `-include`
  `../../engine/wine/berrry_wasm_atomics.h` (relative to `hosts/baremetal`: zig
  opens it from the build root); `src/wine_guest.c` is deleted.
  `zig build -Dwine=true` compiles the guest at N = 1 and N = 8 (cold: 448 s
  and 89 s, load 18-54), then the link fails on both with
  `undefined symbol: __getrusage_time64` from `js_cpu` in
  `engine/wine/wine_threads.c` (782f390d1, not this change): open.

Builds, M1, all hosts at N = 1 and N = 8 in one sequential pass each (wall
of the whole build script, then the guest-compile wall: first `cc-*.log` to
last `wa*.o`). Load is the 1-min average before / after. The machine ran
other agents throughout, so walls are noisy; CPU is the steadier column.

| Host | N = 1 build (guest) | load | N = 8 build (guest) | load |
| --- | --- | --- | --- | --- |
| host runner (incl. wasm2c) | 88.5 s (66 s) | 14 / 8 | 93.1 s (37 s) | 21 / 22 |
| Mac app `build-mac.sh` | 122.3 s (108 s) | 8 / 10 | 31.8 s (24 s) | 22 / 18 |
| `make ndk BERRRY_WINE=1` | 289.7 s (~280 s) | 10 / 11 | 49.4 s (48 s) | 18 / 27 |
| iOS `build-ios.sh iphoneos` | 144.6 s (99 s) | 11 / 7 | 64.5 s (24 s) | 27 / 22 |
| Kindle runner (mask, zig cc) | 289.2 s (264 s) | 7 / 24 | see below | |

The host runner row includes wasm2c (the N flip regenerates the C), which
is why its whole-build gain is small. The Kindle N = 8 pass in the table
reused objects; the earlier cold N = 8 Kindle build took 327.6 s with a
221 s guest compile at load 22-36: zig still stalls here (2e), so the
split does not yet pay off on the Kindle build. Before this change, under
load ~100, the old single-file host build took 1307.9 s, 1172 s of it the
one `wa.o`. Object sizes (N = 1 / 8): host 8.2 / 11.6 MB, iOS 10.3 /
16.5 MB, Kindle 9.1 / 10.2 MB (`-g0`). Android `libvibe.so` is 13.3 MB.

Correctness: `bench-run.sh native` at 20000:10:0:300 on the host runner,
N = 1 against N = 8, gives identical block counts and memory hashes (the
values differ from the table above because the guest pin moved):

| App | Blocks | mem hash |
| --- | --- | --- |
| dxball | 2,837,088 | f81cafb299867459 |
| marbles | 5,178,961 | c73129d13f27fde1 |
| ski32 | 124,605 | b63ba41e68aefe1b |

`tools/wine/test-stack-limit.sh` passes and `scripts/test-android-host.sh`
passes on the N = 8 tree.

cmp guard: `rm build/third_party/wabt/.berrry-patches`, then
`build-wine.sh` (host), `build-wine-ios.sh`, `build-wine-mac.sh`, the
Kindle runner and `make ndk BERRRY_WINE=1`. wabt rebuilt and wasm2c ran
(29.4 s), no `[wine] cc` line was printed, and the mtimes of `wa.h`,
`wa-impl.h`, all 8 `wa_i.c` and all 40 `wa_i.o` (host, iOS, Mac, Kindle,
ndk) were unchanged; ndk-build recompiled only `boot.c` (it embeds the git
sha) and relinked.

## 1. Current state

### Pipeline

```text
wine-assembly.compat.wasm  2,812,227 B   build/wine/cache/<sha256>.wasm  (pin: tools/wine/wine-assembly.lock)
        |  wasm2c --enable-threads -n wa   (wabt 1.0.37 + 4 patches, build/third_party/wabt/out/wasm2c)
        |  11.3-12.0 s, 1 core
        v
build/wine/wa.c   38,375,168 B, 1,367,312 lines, 20,656 function definitions
build/wine/wa.h      370,884 B
        |  gen-bind.py wa.h -> build/wine/wine_bind.c (1,191,393 B)
        |  clang -O2 -c wa.c -include engine/wine/berrry_wasm_atomics.h   (1 TU, 1 core)
        v
<objdir>/wa.o  (+ wine_bind.o, wine_env.o, ... 13 small glue objects)
        |  iOS/Mac: libtool -static -> libberrry_wine.a, then -force_load into the app
        |  Android: ndk-build static lib berrry_wine, whole-archived into libvibe.so
        |  host/Kindle runner: objects passed straight to the runner link
```

The largest generated function is `w2c_wa_f2110` with 23,447 lines. Others
have 9,574, 9,090, 8,336 and 8,041 lines.

| Host | Entry point | Compiler and flags for wa.c | Object dir (cache) | wa.o |
| --- | --- | --- | --- | --- |
| iOS | `scripts/build-ios.sh` (BERRRY_WINE=1), `scripts/ios-setup-device.sh` (BERRRY_WINE=1 by default; calls `build-wine-ios.sh` twice) -> `tools/wine/build-wine-ios.sh iphoneos` -> `build-wine.sh` | `xcrun --sdk iphoneos clang -target arm64-apple-ios16.0 -isysroot <sdk> -O2 -DWASM_RT_MEMCHECK_BOUNDS_CHECK=1` | `build/wine/ios-iphoneos/` (`ios-iphonesimulator/` for the simulator) | 9,741,760 B; `libberrry_wine.a` 12,781,616 B |
| Mac app | `scripts/build-mac.sh` -> `tools/wine/build-wine-mac.sh arm64 [GL inc]` | `xcrun clang -target arm64-apple-macos14.0 -O2` (guard pages) | `build/wine/mac-arm64[-angle]/` | 8,256 KB (du, measured here with `split-bench.sh mac`) |
| Android | `make ndk BERRRY_WINE=1` (Makefile line 133: `build-wine.sh` with `WINE_GEN_ONLY=1`, which only generates C) -> ndk-build `berrry_wine` module (`hosts/android/jni/Android.mk` lines 31-46) | NDK r28 clang, `-O2 -w -fvisibility=hidden -DWASM_RT_MEMCHECK_BOUNDS_CHECK=1`, ndk-build `-j$(ncpu)` | `build/obj-quickjs/local/arm64-v8a/objs/berrry_wine/` | 11,328 KB (du, measured here) |
| Mac host runner | `BERRRY_WINE=1 hosts/kindle/build-berrry-js-runner.sh host` -> `build-wine.sh` | `cc -O2` (guard pages) | `build/wine/` | 7,474,400 B |
| Kindle | `BERRRY_WINE=1 hosts/kindle/build-berrry-js-runner.sh kindle` | `zig cc -target arm-linux-musleabihf -mcpu=cortex_a53 -mfloat-abi=hard -O2` + mask/stack-limit defines; zig adds `-g` (see 2e) | `build/wine/kindle-<mask|bounds>/` | 59,376 KB (du) with debug info |

`wa.c`/`wa.h` live in `build/wine/` and every host in one checkout shares
them. Objects are per host. Nothing is shared across worktrees: each
worktree has its own `build/`, so a new worktree compiles every host from
scratch. Today it also clones and builds wabt.

### Why it is rebuilt

`build-wine.sh` decides by mtime and by the sha of the guest:

1. **The wabt tree is missing or its patch stamp differs** (line 65). The
   script rebuilds wabt and then runs `rm -f "$OUT/wa.c"` (line 96).
   `wa.c` is regenerated with a new mtime, so every host's `wa.o` is stale.
   The iPhone setup running on this Mac today started with
   `rm -rf build/third_party/wabt && bash scripts/ios-setup-device.sh ...`.
   File mtimes show wabt built at 16:57:04, wasm2c done at 16:57:24, and
   `ios-iphoneos/wa.o` written at 17:01:26. That is a 242 s compile at load
   average about 30.
   **The regenerated file is byte-identical:** `cmp` of a fresh wasm2c run
   against `build/wine/wa.c` (and `wa.h`) finds no difference. The compile
   is pure waste.
2. **The guest sha changes** (pin bump, line 129). This is a real content
   change.
3. **The .wasm is newer than `wa.c`** (line 133, `newer`).
4. **A fresh worktree or `rm -rf build`.**

### Is wa.o reused when wa.c is unchanged? (verified)

- **iOS, Mac, host runner, Kindle** (all through `build-wine.sh`, line 145
  `newer "$OBJ/wa.o" "$OUT/wa.c"`): yes. A second `build-wine.sh` run in
  this worktree took 0.36 s wall and left the `wa.o` mtime unchanged
  (17:20:49). `build-wine-ios.sh` re-runs `libtool` every time; that takes
  0.09-0.10 s on these objects. `build-wine-mac.sh` re-archives only when an
  object is newer.
- **Android** (ndk-build make rules): yes by mtime, and also *no* when only
  the mtime changes. A scratch ndk-build project (NDK 28.0.13004108) showed:
  first build `Compile w <= wa.c`; second build with no change compiled
  nothing; after `touch wa.c` (same content) it compiled again. So case 1
  above recompiles Android too.
- **zig (Kindle)** keeps its own content-hash cache in `~/.cache/zig`. An
  identical `zig cc -c` returned in 0.3 s wall for 8 files (0.7 s CPU),
  even after `build-wine.sh`'s mtime rule had decided to recompile.

## 2. Options

### (a) wasm2c `--num-outputs N`, compiled with -jN

wabt 1.0.37 has it (`wasm2c --help`: `--num-outputs=NUM  Number of output
files to write`; `src/tools/wasm2c.cc` lines 150-182, `src/c-writer.cc`).
Output for `-o wa.c --num-outputs 8`:

- `wa_0.c` ... `wa_7.c`
- `wa-impl.h` (888,832 B): the runtime templates, type declarations and
  forward declarations of every function. Each `wa_i.c` includes it.
- `wa.h`: identical to the single-file `wa.h` (diff empty), so `gen-bind.py`
  and `wine_bind.c` do not change.

`wa_0.c` also gets all module-wide material: func types, data and elem
initialisers, exports, init/free. Functions are bucketed by **count**, after
sorting by name (`default_name_to_output_file_index`, c-writer.cc line 190).
Size is not used, so the buckets are uneven: with N = 8, `wa_0.c` has 9.1 MB
and 4,794 definitions, the others 3.7-5.1 MB and about 2,270 each, and
`wa_7.c` has 0.6 MB. With more than one output, internal functions lose
`static` (`InternalSymbolScope`, c-writer.cc line 6193).

Pros:
- Upstream feature, no new patch.
- 5.3-5.7x faster wall on iOS (table below).
- Lower peak RSS per process: 700-791 MB against 1,667-2,568 MB.
- Total CPU does not go up.

Cons:
- Calls between files can no longer be inlined. On the host this gives
  `__text` 5,404,288 B against 5,586,916 B (-3.3%) and up to +4% guest time
  on one of two benchmarks (section 3).
- About 21k more global symbols. Mac: 21,433 exported `w2c_wa` symbols
  against 2,557. The stripped runner is 9,730,696 B against 9,632,704 B
  (+1.0%). Android already uses `-fvisibility=hidden`; iOS and Mac should
  add it.
- Summed RSS for 8 parallel jobs is up to 3,985 MB on a 16 GB machine.
- The bucketing is unbalanced, so `wa_0.c` sets the wall time.
- wasm2c takes 1.5-3 s longer (13.3-15.9 s against 11.3-12.0 s).

### (b) Splitting wa.c ourselves by function ranges

This means removing `static` from about 20k definitions, moving forward
declarations and templates into a shared header, and cutting at function
boundaries. That is what (a) already does inside the generator. The only
gain would be balance: the N = 8 wall equals the slowest file (`wa_0`,
16.4 s of 16.5 s). If the 89 s of CPU were spread evenly over 4 P-cores
and 4 E-cores, wall would be about 11-13 s, saving about 4-5 s. Two ways to
get that:

- A post-processing script that parses generated C: about 80-120 LOC of
  Python. It breaks whenever the wasm2c output layout changes.
- A 5th wabt patch to `default_name_to_output_file_index`: bucket by body
  size, and put module-wide material in its own file. About 30 LOC of C++,
  using the patch mechanism we already have.

Not recommended now; the patch is the follow-up if 4 s matters.

### (c) -O1, or a lower optimisation level for cold code

Measured on iOS:
- One file: -O1 takes 68.3 s against 94.5 s at -O2 (-28%).
- N = 8: 15.3 s against 16.5-18.0 s (-7 to -15%).

At N = 8 the gain is 1-3 s, because the floor is the unbalanced `wa_0`.
Runtime: the November table in `docs/berrry-wine.md` shows -O1 ≈ -O2 on
TUNNEL (405k/379k blocks/s against 381k/398k). It was not re-measured on the
current guest.

Lowering the level per function (`__attribute__((optnone))` / `#pragma clang
optimize off` on cold functions) needs a profile of which guest functions
are cold, and a wabt patch to emit the attribute. No such profile exists.
Not worth it with (a) in place.

### (d) Content-hash object cache across hosts and worktrees

There is no ccache or sccache on this Mac. wasm2c output is deterministic
(cmp-verified), so a cache key can be:

```text
sha256(wa_i.c) + sha256(wa-impl.h) + sha256(berrry_wasm_atomics.h, wasm-rt.h, simde pin)
  + compiler --version + full flag string
```

Hashing costs 0.16 s for the 38 MB `wa.c`. Cache it under e.g.
`~/.cache/berrry-wine/<key>.o`. Size: 10-17 MB per (pin, target); 7 targets
(iOS device, iOS simulator, Mac arm64, Mac x86_64, Android, Kindle mask,
host) come to about 100 MB per pin.

It saves the whole compile:
- after a wabt reset;
- in every new worktree;
- when switching back to an earlier pin.

zig already gives this for free on the Kindle path. About 40 LOC in
`build-wine.sh`. Android does not go through `build-wine.sh`'s compile, so
it would need the objects prebuilt as a static library, as iOS does (about
+15 LOC in `Android.mk` and the Makefile).

A much smaller first step covers case 1 (wabt reset): write wasm2c's
output to `w2c.tmp/` (already done), then `cmp` each file with the existing
one and `mv` only the ones that differ. The mtimes stay, and every host and
ndk-build skips the compile. About 6 LOC, and no cache directory.

### (e) zig cc

zig 0.13.0 is installed (`/opt/homebrew/bin/zig`; it bundles LLVM 18,
while Apple clang 16.0.0 is LLVM 17-based). `zig cc` is a clang driver, so
it compiles the same way and has no parallelism of its own. Measured on the
same Mac:

- **zig cc emits full debug info by default.** `-###` shows
  `-debug-info-kind=standalone -dwarf-version=4` even at `-O2`.
  - `aarch64-macos`, one file: 285.9 s CPU, 82 MB object, against Apple
    clang's 62.2-65.3 s CPU and 8.3 MB.
  - With `-g0`: 133.6 s CPU (2.1x Apple clang).
  - The Kindle build (`build-berrry-js-runner.sh` line 164) passes no `-g0`.
    Its `wa.o` costs 318.1 s CPU and 59 MB, against 151.9 s and 8.8 MB with
    `-g0`. The link strips it anyway (`-s`, line 195).
- **zig wall times on this Mac are unreliable.** zig processes sat blocked
  for long stretches. Two examples: one file `-g0` `aarch64-macos` took
  1,098 s wall for 133.6 s CPU; N = 8 Kindle took 1,010 s wall for 356 s
  CPU, and every file took about 990 s real for 40-60 s user. The cause
  looks like waiting on `~/.cache/zig`: the disk was 97% full with
  CacheDelete running, and other sessions may hold zig locks. The cause was
  not isolated. Only CPU numbers are quoted for zig.
- Suggestion: none for iOS, Mac or Android (Apple clang and NDK clang are
  faster). For the Kindle, add `-g0` to the wine objects: -52% CPU, 1 LOC.
  zig is still the only Kindle toolchain we have.

### (f) Our wabt patches with multi-file output

All four patches work, checked by compiling and running:

- `wabt-atomic-wait`: emits calls to `berrry_wasm_atomic_*`. These are
  declared by the `-include` header in every TU.
- `wabt-shared-simd` and `wabt-memcheck-mask`: they change the runtime
  templates (`wasm2c.declarations.c`, `wasm2c_simd.declarations.c`). Those
  go into `wa-impl.h`, which every `wa_i.c` includes.
- `wabt-stack-limit`: adds `wasm_rt_stack_limit` to the instance struct (in
  `wa.h`) and ENTER/LEAVE in the export wrappers and init (both in
  `wa_0.c`).

Compiled split (N = 8) without errors for:
- iOS (bounds check);
- Mac and host (guard pages);
- Android (bounds check);
- Kindle armv7 (`-DWASM_RT_MEMCHECK_MASK=1 -DWASM_RT_STACK_LIMIT_CHECK=1
  -DWASM_RT_NONCONFORMING_UNCHECKED_STACK_EXHAUSTION=1`).

Run (hash-checked) only on the Mac host runner with guard pages. The
bounds-check, mask and stack-limit variants were compiled, not run.

## 3. Benchmarks

Machine: Apple M1, 8 cores (4 performance + 4 efficiency), 16 GB, macOS
14 (Darwin 23.6.0). Apple clang 16.0.0 (clang-1600.0.26.6), NDK
28.0.13004108, zig 0.13.0. Guest sha256 `beb03595...` (pin e8e4bd206).

The Mac was shared with other sessions the whole time: Safari, Spotlight,
an `xcodebuild test`, `node raise.mjs`, a Berrry.app, and 7.6 GB of swap in
use. The compile benchmarks started after `pgrep -f ios-setup-device.sh`
found nothing (17:04). "load" is the 1-minute load average when the run
ended. Each run's starting load is in the raw logs.

Columns:
- wall: the parallel compile only, with N jobs.
- CPU: user+sys of every compiler process.
- max RSS: the largest single process.
- sum RSS: summed over the N processes (an upper bound on the peak).
- obj: `du -k` of the objects.

Script: `tools/wine/split-bench.sh OUTDIR TARGET OPT N...`.

### iOS (arm64-apple-ios16.0, iphoneos SDK, `-O2 -DWASM_RT_MEMCHECK_BOUNDS_CHECK=1`, as build-wine-ios.sh)

| N (jobs) | wall s (load) | CPU s | max RSS MB | sum RSS MB | obj KB |
| --- | --- | --- | --- | --- | --- |
| 1 | 94.0 (22.1), 102.5 (16.4), **94.5 (5.7)** | 89.3, 99.1, 90.8 | 1,667-2,568 | same | 10,304 |
| 2 | 52.9 (36.4), **46.4 (13.0)** | 86.3, 77.1 | 1,382-1,647 | 2,482-2,926 | 12,416 |
| 4 | 67.8 (69.7), **26.1 (10.4)** | 117.9, 80.3 | 935-1,049 | 2,719-3,010 | 12,544 |
| 8 | 19.2 (93.6), 18.0 (10.9), **16.5 (6.5)** | 89.1, 89.9, 85.8 | 700-791 | 3,461-3,985 | 16,476 |
| 16 | 29.6 (125.2), **16.4 (21.8)** | 103.9, 91.3 | 433-470 | 3,707-3,963 | 12,096 |
| 1, -O1 | 68.3 (10.6) | 67.9 | 1,490 | 1,490 | 10,304 |
| 8, -O1 | 15.3 (11.0) | 74.6 | 668 | 3,270 | 16,480 |

Bold: the run with the lowest load. The first pass (N = 16 first, load
94-125, while other sessions were also busy) is kept to show the spread.
At N = 8 the slowest file `wa_0.c` took 16.4 s of the 16.5 s wall. At N = 16
it is 5.3 MB and takes 16.4 s: on 8 cores, 16 jobs buy nothing.

For comparison, the iOS compile during today's `ios-setup-device.sh` took
242 s (mtimes, load about 30, other compiles running). The task brief's
"5-10 min" matches that kind of contended run, not the 94.5 s at load 5.7.

### Mac app, Android, host runner (N = 1 against 8)

| Target | N | wall s (load) | CPU s | max RSS MB | sum RSS MB | obj KB |
| --- | --- | --- | --- | --- | --- | --- |
| Mac arm64-apple-macos14.0, `-O2` | 1 | 65.8 (7.1), 62.5 (4.4) | 65.3, 62.2 | 1,915-2,644 | same | 8,256 |
| Mac | 8 | 11.9 (7.8), 11.9 (5.4) | 61.7, 62.2 | 713-724 | 3,501-3,509 | 11,496 |
| Android NDK r28 `--target=aarch64-none-linux-android27 -fPIC -O2 -w -fvisibility=hidden -DWASM_RT_MEMCHECK_BOUNDS_CHECK=1` | 1 | 75.0 (6.3) | 74.5 | 2,539 | 2,539 | 11,328 |
| Android | 8 | 16.1 (7.9) | 84.2 | 803 | 3,998 | 17,676 |
| Host runner `cc -O2` | 8 | 12.7 (6.8) | 62.1 | 617 | 3,064 | 11,496 |

(Android flags approximate ndk-build's: the module's LOCAL_CFLAGS plus the
target and -fPIC. ndk-build adds `-fstack-protector-strong`,
`-ffunction-sections` and similar flags, which do not change the shape of
the result.)

### zig cc (CPU is the trustworthy column; see 2e)

| Target | Flags | N | wall s (load) | CPU s | max RSS MB | obj KB |
| --- | --- | --- | --- | --- | --- | --- |
| aarch64-macos | default (debug info) | 1 | 310.9 (4.0) | 285.9 | 4,359 | 81,984 |
| aarch64-macos | default | 8 | 48.4 (8.1) | 251.5 | 1,266 | 76,288 |
| aarch64-macos | `-g0` | 1 | 1,098.2 (8.9) | 133.6 | 2,113 | 8,256 |
| aarch64-macos | `-g0` | 8 | 930.6 (21.3) | 154.5 | 656 | 12,992 |
| Kindle armv7 mask (as build-berrry-js-runner.sh) | default | 1 | 327.8 (6.0) | 318.1 | 3,415 | 59,376 |
| Kindle | default | 8 | 1,010.8 (34.5) | 356.0 | 690 | 59,696 |
| Kindle | default, zig cache hit | 8 | 0.3 (21.2) | 0.7 | 73 | 59,696 |
| Kindle | `-g0` | 1 | 230.2 (4.9) | 151.9 | 1,987 | 8,992 |
| Kindle | `-g0` | 8 | 256.7 (21.3) | 165.5 | 792 | 10,108 |

In the `-g0` N = 8 Kindle run, six files finished in 19.6-23.9 s, but
`wa_0` and `wa_1` took 257 s and 247 s real for 34 s and 24 s user. The
time was spent blocked, not computing.

### wasm2c

| N | run 1 s | run 2 s |
| --- | --- | --- |
| 1 | 12.0 | 11.3 |
| 8 | 14.9 | 13.3 |
| 16 | 12.5 | 15.9 |

(load 5.5-6.3)

### Size (Mac host, guard pages)

| | single TU | N = 8 |
| --- | --- | --- |
| `__text` of the guest objects | 5,586,916 B | 5,404,288 B (-3.3%) |
| runner binary, unstripped | 10,412,856 B | 10,903,664 B (+4.7%, symbols) |
| runner binary, `strip` | 9,632,704 B | 9,730,696 B (+1.0%) |
| `w2c_wa` symbols exported (`dyld_info -exports`) | 2,557 | 21,433 |
| global `T` w2c symbols | 2,557 | 20,867 |

### Runtime sanity check

Two Mac host runners were built in this worktree, linked identically
except for the guest objects: `build/wine/wa.o` against the eight
`wa_i.o`. Symbols:
- Every `w2c_wa` symbol of the single build exists in the split build
  (`comm -23`: 0 missing).
- All 2,557 exported entry points are present in both.
- The split build adds 2,556 internal `<export>_0` bodies plus guest
  functions as globals.

Fixed-work guest runs: `tools/wine/bench-run.sh native`, `bench=BATCH:TICKMS:FROM:TO`,
`WINE_T0_THREAD=0 BERRRY_GPS=null`. `mem` is the hash of the whole 512 MB
guest memory (`env.wine.memHash`).

| App, bench | blocks | mem hash | identical? |
| --- | --- | --- | --- |
| dxball 20000:10:0:300 | 2,837,094 | 3207854ff685dc91 | yes (same as docs/berrry-wine.md) |
| marbles 20000:10:0:300 | 5,178,967 | cfa4563fcab3dad8 | yes |
| ski32 20000:10:0:300 | 124,608 | 973cc4ddaf33be94 | yes |
| marbles 20000:10:0:1500, 6 reps each | 14,949,862 | 4eae3a8e148d4b18 | yes, all 12 runs |
| dxball 20000:10:0:3000, 6 reps each | 4,866,991 | c1ba1f7c8aa5367d | yes, all 12 runs |

Guest user CPU, ms (load 5.6-6.1, order alternated per rep):

| App | single, 6 reps | N = 8, 6 reps | median single | median N = 8 | delta |
| --- | --- | --- | --- | --- | --- |
| marbles 0:1500 | 1152 1500 1423 1419 1334 1305 | 1175 1721 1429 1442 1369 1439 | 1,377 | 1,434 | +4.2% (split slower in 6 of 6 pairs, +6 to +221 ms) |
| dxball 0:3000 | 633 720 741 728 691 669 | 655 720 743 715 684 702 | 706 | 709 | +0.4% (3 slower, 2 faster, 1 equal) |

Spread within one build is ±15%, so +4% is at the edge of what this
machine can resolve. Treat it as "up to about 4% on call-heavy guest code".
The likely mechanism is the lost cross-file inlining (-3.3% `__text`).
ThinLTO (`-flto=thin`) would restore it at link time; it was not measured
here.

## 4. Recommendation

**N = 8**, plus the `cmp` guard, plus `-g0` for the Kindle objects.

N = 8 against N = 16: the same wall (16.4-16.5 s on iOS), half the files,
about 0.4 GB less summed RSS. N = 4 is 26.1 s. On machines with more cores
the balance problem (`wa_0`) caps the gain until option (b) lands.

Expected time for one cold wa.c compile (M1, load about 6):

| Host | today | N = 8 | after a wabt reset, with the cmp guard |
| --- | --- | --- | --- |
| iOS (device; simulator alike) | 94.5 s | 16.5-18.0 s | 0 s (wa.o kept) |
| Mac app | 62.5-65.8 s | 11.9 s | 0 s |
| Android (ndk-build -j8) | 75.0 s | 16.1 s | 0 s |
| Mac host runner | 62-66 s (same compiler as Mac) | 12.7 s | 0 s |
| Kindle (zig) | 318 s CPU | 356 s CPU split, 165 s CPU with `-g0`; wall about 34 s (`wa_0` CPU) when zig does not stall | 0 s |

Plus 1.5-3 s more wasm2c time when the guest really changes.

### Wiring (estimated LOC)

1. `tools/wine/build-wine.sh` (about 35 LOC changed):
   - Line 140: add `--num-outputs="${WINE_SPLIT:-8}"`. `WINE_SPLIT=1`
     keeps today's single `wa.c` for A/B.
   - Lines 141-142: replace the two `mv`s with a loop over `wa.h wa-impl.h
     wa_*.c`. Each file is `cmp -s` against `$OUT/<file>` and moved only if
     it differs. Otherwise the temp copy is deleted and the old mtime stays.
   - Line 96: stop deleting `wa.c` on a wabt rebuild. Instead force the
     regeneration (e.g. drop `wa.c.sha256`) so the cmp guard decides.
   - Line 129: the sha check moves to a stamp file, `wa.sha256`.
   - Lines 145-149: compile each `wa_i.c` to `$OBJ/wa_i.o` when it is newer.
     Run up to `$(sysctl -n hw.ncpu || nproc)` jobs at once (`&` + `wait`,
     or `xargs -P`), one log per file (`cc-wa_i.log`), and fail if any job
     fails.
   - Line 158 (`WINE_GEN_ONLY`): print the `wa_*.c` files.
   - Line 176: print the `wa_*.o` files.
   - Remove a stale `wa.c`/`wa.o` once, so an old object is never linked
     next to the new ones. Objects are listed explicitly, so this is a
     disk-hygiene step only.
2. `hosts/android/jni/Android.mk` line 36: replace `$(WINE_GEN)/wa.c` with
   `$(foreach i,0 1 2 3 4 5 6 7,$(WINE_GEN)/wa_$(i).c)` (2 LOC). The Makefile
   already runs ndk-build with `-j$(ncpu)`, so the 8 files compile in
   parallel with the engine sources. N must match `WINE_SPLIT`: pass it from
   the Makefile line 134 (`WINE_SPLIT=$(WINE_SPLIT)`, +2 LOC), or use
   `$(wildcard $(LOCAL_PATH)/$(WINE_GEN)/wa_*.c)` (relative paths need
   `$(patsubst)`).
3. `tools/wine/build-wine-ios.sh`, `build-wine-mac.sh`,
   `hosts/kindle/build-berrry-js-runner.sh`: no change for the split. They
   archive or link whatever list `build-wine.sh` prints. Add
   `-fvisibility=hidden` to `WINE_CFLAGS` in `build-wine-ios.sh` line 24 and
   `build-wine-mac.sh` line 26 (1 LOC each). This keeps the 18,876 extra
   globals out of the app's export trie; a static `-force_load` link
   resolves hidden symbols fine.
4. `hosts/kindle/build-berrry-js-runner.sh` line 165: add `-g0` to the
   Kindle `WINE_CFLAGS` (1 LOC).
5. `docs/berrry-wine.md`: update the "Build cost" line (it says about 41 s
   and 30 MB; today it is 62-66 s and 38 MB on the Mac).

Total: about 45 LOC.

### Rollout

1. Done (4894ec2a). Land the cmp guard alone first (6 LOC). Check it: reset wabt, then
   confirm that `ios-iphoneos/wa.o` keeps its mtime and ndk-build prints no
   `Compile ... wa.c`.
2. Done (f2bfea88). Land `--num-outputs 8` behind `WINE_SPLIT` (default 8). Run the
   hash-checked bench (`bench-run.sh native`, dxball/marbles/ski32 at
   20000:10:0:300) on the host runner, and `tools/wine/test-stack-limit.sh`.
3. Build iOS (`scripts/ios-setup-device.sh`), the Mac app (`build-mac.sh`),
   Android (`make ndk BERRRY_WINE=1`) and Kindle (mask). On each, boot one
   GDI program (SKI32) and one DirectDraw program (DDEX1).
4. Run the Kindle A/B (`tools/wine/kindle-bench.sh`) on the split mask
   build. Bounds/mask are compiled but have not been run split.
5. Later, if 4-5 s matters: a wabt patch that buckets by size (option b),
   then measure ThinLTO for the ≤4% runtime cost.

### Risks

- **Runtime:** up to +4% guest CPU on call-heavy code (marbles), 0% on
  dxball (Mac, guard pages). It was not measured on iOS, Android or the
  Kindle. If it shows up there: ThinLTO, or a size- and call-graph-aware
  bucketing patch.
- **Memory:** 8 jobs sum to up to 4.0 GB RSS, against 2.6 GB for one job.
  That is fine on 16 GB, but an 8 GB machine with Xcode open could swap.
  A job cap (`WINE_JOBS`) is one variable.
- **Stale outputs:** wasm2c with a different N leaves extra `wa_i.c` files
  behind. The list must come from the current N, not a glob, or a removed
  bucket gets linked twice.
- **Symbols:** about 21k new global symbols named `w2c_wa_*`. No clash with
  other code today. Android hides them already; iOS and Mac need step 3.
- **zig:** zig stalled on this machine (wall 1.6-8x CPU), split or not.
  The split does not cause it, but parallel Kindle builds will not show
  the speedup until the cause is found.

## Reproducing

```sh
# in a worktree, with the main checkout's build/ for wabt, guest and QuickJS:
MAIN_ROOT=/path/to/main/checkout tools/wine/split-bench.sh /tmp/wa-bench ios -O2 1 2 4 8 16
MAIN_ROOT=... tools/wine/split-bench.sh /tmp/wa-bench mac -O2 1 8
MAIN_ROOT=... CCX="zig cc -target aarch64-macos -g0" tools/wine/split-bench.sh /tmp/wa-bench mac -O2 8
```

Disk: wasm2c outputs for N = 1, 2, 4, 8, 16 take 190 MB. `KEEP=1` keeps
the objects (10-17 MB per set, 60-80 MB with zig's debug info). zig also
keeps a copy of every object in `~/.cache/zig/o/`. These runs added about
325 MB there, which was deleted afterwards.
