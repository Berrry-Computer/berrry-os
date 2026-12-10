# Claude Code 2.1.339+ on the 32-bit Kindle: can Bun's AOT output be translated?

Feasibility study, December 2026. Inputs: `build/claude-ios/2.1.339/claude-linux-arm64` (2.1.339, glibc), Bun's public source (oven-sh/bun `main` at bb4576b1, 2026-12-09; oven-sh/WebKit `main`, `Source/JavaScriptCore/aot/`), and one run of the binary in an arm64 Docker container. Nothing extracted from the binary is in the repo. Background: `docs/kindle-claude-code.md` (2.1.337 under claude-qjs) and `docs/claude-code-on-device.md` ("2.1.337 is the last release with JS in it").

**Verdict: not feasible.** None of the translation routes gives a Claude Code that runs on the Kindle for less than about a person-year, and none would beat what the Kindle has today (2.1.337 under claude-qjs: 11.4 s to the prompt, 112 MiB anon). Bun's AOT is not JSC's JIT run ahead of time. It is a whole-program, type-directed optimizing compiler with its own back end. Its output has no bytecode, no deopt metadata and almost no position tables. It is tied to a 64-bit runtime and object layout, and the compiler has only ARM64 and x86-64 back ends. If the Kindle must show 2.1.339+, run it on a 64-bit machine and use the Kindle as its terminal (section 5).

## 1. What Bun's AOT is

**Version.** `.note.bun`/strings: `Bun v1.4.6 (7fbdb3354) Linux arm64`; `.bun_aot` `BUNAOTHO` holds the full hash `7fbdb33545828784d5e429e5db951a296ce0dfd5`. Neither oven-sh/bun nor oven-sh/WebKit has that commit (`gh api .../commits/<sha>` → 422). The newest public release is bun-v1.4.5 (2026-11-19). So Claude ships an unpublished Bun, and public `main` is the closest source. Its image format is v6, while the binary's header says v5.

**Pipeline** (`docs/compiler/aot.mdx` in oven-sh/bun; `Source/JavaScriptCore/aot/README.md` in oven-sh/WebKit):

- `bun compile` = `bun build --compile --aot`. The front end is Rust in oven-sh/bun: `src/sema` (parse, bind, check types) and `src/aot` (lower to an IR, link). That is about 734k lines in `src/aot` + `src/sema` + `src/bundler/aot`.
- The IR goes to `JSC::AOT::compileProgram` (`src/jsc/bindings/BunAOTCompile.cpp` → WebKit `aot/driver`). The stages are Scan → Link (whole-program facts: what is reached, who calls whom, what fields hold) → Plan (object layouts, a calling convention per function) → Walk (optimize; escape analysis, inlined builtins, loop forms) → Emit (`aot/codegen` + `aot/machine`: block order, register allocation, encoding) → Image.
- README: "JavaScript does not go through B3 or Air: `machine/` is the back end." The targets are `AOTMachineTargetARM64.cpp` and `AOTMachineTargetX86_64.cpp`. There is no ARMv7 or other 32-bit target.
- Types are speculations guarded at entry. A failed guard "takes a slower version of `double` that behaves like plain JavaScript" (`docs/compiler/types.mdx`), meaning another compiled version, not an OSR exit to bytecode. "The executable runs without a JIT." `eval`/`new Function` code is interpreted (LLInt, `llint/LowLevelInterpreterAOT.asm`).
- So: not baseline/DFG/FTL, and not a template per bytecode op. It is a static native compiler for JS, in the class of Go or Swift, that reuses JSC's heap, GC, LLInt and assembler.

**What the binary keeps.** The image starts at file offset `0x4c80000` (magic `BUNAOT01`, 0x10000 into `.bun`). Size 220.8 MiB, code at +51.2 MiB, code size 169.6 MiB, link address `0x9750000`. It is relocated at load: the container mapped the 168.4 MiB r-x code at `0x37cd6d260000`. The section table follows `aot/image/AOTImageFormat.h`:

| Image section | Size | What it gives a lifter |
| --- | --- | --- |
| ProgramTables | 19.30 MiB | layouts, classes, modules (field names per shape) |
| Text | 13.47 MiB | identifier and string bytes. Readable names, e.g. `writeStartupFailureResult` |
| SideTables | 5.11 MiB | per-function handlers, call sites, inline frames |
| StringHeaders / StringConstants / Strings | 3.44 / 1.18 / 0.74 MiB | string constants |
| NamesOfSites | 2.07 MiB | u16 per access site → property name of each stub call (`x9` site id) |
| FaultSites | 1.48 MiB | PCs whose hardware fault is a JS check (guard pages) |
| ClosureWords | 1.28 MiB | 64-bit closure words (offset, function no., arity, flags) |
| Functions / FunctionStarts | 1.10 / 0.61 MiB | 286,500 functions, start offsets |
| FrameMaps | 0.17 MiB | GC stack maps |
| Positions | **2,288 bytes** | source positions: effectively stripped (`--sourcemap=external`) |
| Identifiers | 0.13 MiB | identifier table |

**Answer to Q1:** no bytecode, no JS and no line tables. There is no OSR-exit metadata either, because there is no OSR: a failed guard goes to another compiled path. What survives: function boundaries, names and strings, property names per access site, object layouts, handler, frame and fault tables, and regexps (`RegExps` 0.42 MiB, with compiled matchers in the code). That is enough to symbolize the code, but not to rebuild bytecode from metadata.

## 2. Runtime behaviour (arm64 container)

Docker Desktop, `debian:bookworm-slim` linux/arm64 on Apple Silicon, `--network none`, the 2.1.339 glibc binary copied into the container. A dummy `ANTHROPIC_API_KEY` and a pre-accepted `~/.claude.json` take it to the prompt. Docker was quit afterwards.

| | |
| --- | --- |
| `--version` | 26–80 ms wall |
| CPU to the TUI prompt | 0.37–0.50 s (utime+stime) |
| RSS at the prompt (t≈12 s) | 94–124 MB: anon 17–25 MB, file-backed 77–99 MB |
| of which AOT code (r-x) | 34.8 MB, **all Private_Dirty** (relocated at load, so not reclaimable) |
| of which `.bun` tables (r--) | 33.2 MB, 19.8 MB dirty |
| of which runtime `.text` | 12.0 + 9.0 MB |
| Threads | 8–11 |
| VmSize | **37.8 GiB** |
| Largest reservations | 28,704 MiB `---p`, 4,096 MiB `rw-p`, 3,018 MiB `---p`, 1,038 MiB `rw-p`, 1,024 MiB `rw-p`, 260 MiB `rw-p` |
| Anonymous executable mappings | **0** (only `[vdso]`): no JIT pool, no runtime code generation |
| With `GIGACAGE_ENABLED=0`, `BUN_JSC_useJIT=0` / `=1` | identical VmSize (39,621,800 kB), still 0 exec anon maps |

So it does not JIT at all, its heap is small (~20 MB anon at the prompt against claude-qjs's 112 MiB), and it reserves 37.8 GiB of address space that no environment knob shrinks. An armv7 process has about 3 GiB, and the 4 GiB `rw` region alone does not fit. The reservations are made in the runtime (cages and the structure heap), and the AOT code relies on them: shape and structure words are 32-bit ids decoded against fixed bases.

## 3. What the code looks like (lifting estimate)

Sample: 10 slices of 1 MiB evenly spread over the 160.6 MiB of function code (`0xca80000`–`0x163b0e48`), 2,621,346 instructions, plus the 2.47 MB stub blob.

**Functions.** There are 286,500 (the `Functions` header word, cross-checked by decoding `FunctionStarts`). Sizes: median 144 B (36 insns), mean 561 B, p90 1,136 B, p99 6,384 B. Item 232,362 is a 2,468,552 B blob of shared stubs at `0x14823df8`. 997 keyed stubs (`StubAddresses`) sit at the start of the code. Their 64-bit keys decode, by `AOTStubKey.h` against `main`'s family list, to 26 of 377 families: CallBoxedBuiltin 480, StoreSlot 252, ReadSlot 168, ReadAnswerAtSite 72, plus single Catch / HandleException / RejectAwaitedCall / … The names come from a newer source than the binary, so they are indicative only.

**Calls.** `bl` is 12.6% of instructions (329,674). 91% of them go into the stub blob and 9% to other compiled functions (direct calls, ~10.5k distinct targets in the sample). There are 29,994 distinct targets in the sample, 19,477 of them stub entry points. The top 10 cover 19.3% of `bl`, the top 100 50.8%, the top 1,000 78.6%. There are only 242 `blr` (closure calls) and 1,327 `br`, most of them `adrp x16; add; br x16` tail jumps to fixed stubs. The rest are `ldr`/`add x11` + `br x11` indirect jumps, which could be through a table or a switch; they were not classified further. Stubs reach C++ through a runtime table: `ldur x11,[x26]; ldr x11,[x11,x9]; blr x11`.

**Idioms (counts in the sample).** `mov/movk x9,#site` before a stub call: 101,445 (3.9% of insns). This is the site id that `NamesOfSites` maps to a property name. `tst xN,x28` (cell or tag mask register): 30,209. `ldur wN,[xM,#0xc]` (shape word): 19,020. `tst #0xfffe000000000000` (JSVALUE64 number tag): 5,307. `udf #0` after no-return calls: 14,440. NEON vector ops: 1,188, from vectorized builtin loops (`AOTCodeGeneratorVectors.cpp`).

The hottest stub, a property read by site id, at `0x148cc118`:

```
mov  x2, x0 ; tst x2, x28 ; b.ne slow          // not a cell
ldrh w14, [x26, x9]                            // site -> cache slot
add  x14, x26, x14, lsl #3 ; sub x14, x14, #0x94000
ldur w15, [x2, #0xc] ; ldp w12, w13, [x14]     // shape word vs cached shape, offset
eor  w15, w15, w12 ; cbnz w15, miss
ldr  x0, [x2, x13] ; cbz x0, hole ; ret
```

A typical 128-byte function (`0x110018a8`). It does a range test on the shape number (two shapes), looks up the field offset per shape in a byte table in `.bun` r--, loads the field, checks that it is a cell whose JS type byte is 2, and calls a stub if so:

```
ldur w1,[x0,#0xc] ; orr w1,w1,#0x800000 ; mov w2,#0x6b08 ; add w1,w1,w2
cmp w1,#2 ; b.hs throw
adrp x2,0x173f1000 ; add x2,x2,#0x84a ; ldrb w2,[x2,x1]   // offset of the field for this shape
cmp w2,#0xff ; b.eq throw ; add x0,x0,x2 ; ldur x1,[x0,#0x10]
tst x1,x28 ; b.ne ret ; ldurb w0,[x1,#5] ; cmp w0,#2 ; b.ne ret
stp x29,x30,[sp,#-16]! ; mov x29,sp ; bl stub ; ...
```

**Templates or irregular code?** The stub calls (site id + `bl`) and the guard idioms are recognizable. The code between them is register-allocated optimizing-compiler output: inlined builtins and loops, unboxed doubles, escape-analysed objects held on the stack, fixed per-shape field offsets, per-function calling conventions (`plan/AOTCallingConventions.cpp`, arguments in x0–x7, `this` x8, count x9, callee x10), and async functions and generators compiled into coroutines with saved frames and resume points. Some numbers on the async machinery: `walk/AOTWalkCoroutine*.cpp` is 14 files, the coroutine stub families are 26, and `StubFamily::AwaitBySavingFrame`, `SuspendGenerator` and `StepAsyncGenerator` read the caller's frame record. Exceptions unwind through side tables (`HandlerRecord`, the `Catch` stub), and null and bounds checks rely on hardware faults (`FaultSites`, `ENABLE_AOT_GUARDED_PAGES`). There is no per-op template to match, so lifting means decompiling optimized code. Names can be recovered: helper families from the stub keys and the 2.47 MB blob, property names per site from `NamesOfSites` + `Identifiers`/`Text`, layouts from `ProgramTables`. The runtime `.text` has no symbols beyond 1,257 dynamic exports (napi/v8 shims), and Bun 1.4.6's `-profile` build with symbols is not public.

## 4. The approaches

| | Effort | On the Kindle | Blockers |
| --- | --- | --- | --- |
| **A.** arm64→armv7 static translation of everything (runtime 53 MiB + AOT 168 MiB of code), 64-bit addresses emulated | 6–12 person-months for a robust translator: 64-bit ALU in register pairs, a software address map on every load and store, NEON and FP, precise faults mapped back to `FaultSites`, signals, a 64→32 syscall ABI layer | Code expands ~3×: ~650 MiB if translated whole, ~150–200 MB even for only the pages touched at the prompt, against 474 MB RAM with ~350 MB free. CPU to the prompt is 0.5 s on an M-series core, ~4 s native on an A53 at ~1 GHz, so ×5–15 for translation gives **20–60 s**, slower than today's 11.4 s | the 37.8 GiB VA layout (28 GiB + 4 GiB + 3 GiB + 2×1 GiB) cannot be mapped 1:1 into 3 GiB, so every access needs translation; relocation dirties pages; threads, futexes, signals |
| A′. qemu-user aarch64 on armv7 (A, done by someone else) | days to try | same memory and worse speed (64-bit guest on 32-bit TCG, ~10–30×) | qemu-user maps guest memory directly into the host, so the 4 GiB rw and 28 GiB reservations fail on a 32-bit host. QEMU has deprecated 64-bit guests on 32-bit hosts (check whether your version still builds that combination) |
| **B.** lift AOT code back to JS/bytecode, run on claude-qjs | research: ≥1 person-year to a correct decompiler for 286,500 functions, ≥19.5k stub entry points and 377 stub families, coroutines, handlers and inlined builtins, with only differential testing as an oracle | at best like 2.1.337 today (11.4 s, 112 MiB), probably worse because lifted code is larger than the minified source | no ground truth, no positions. The output would be reconstructed Claude Code source, which raises a terms-of-use question and is something we must not keep or publish anyway. Breaks on every Bun codegen change |
| **C.** Bun runtime rebuilt for armv7, AOT code retargeted to it | more than A + B together | n/a | Bun has no 32-bit port, and the AOT runtime (`aot/object`, `aot/runtime`, `aot/stubs`) is 64-bit only: `ClosureWord` packs offset, function no. and flags into 64 bits, JSVALUE64 NaN-boxing, a 32-bit structure id against a 4 GiB heap. The image is pinned to its exact runtime (`BUNAOTRT` description, `findRuntimeDifference` refuses a mismatch) and bakes in the runtime's field offsets (`AOTRuntimeFacts.def`). Retargeting needs the meaning of every instruction, which is B's problem again |
| D1. rebuild bytecode from metadata | n/a | n/a | there is none (section 1) |
| D2. a JS build from another platform | checked | n/a | 2.1.341 darwin-arm64, win32-x64 and linux-x64 all carry `Offsets.flags = 0x417f` (`HAS_COMPILED_PROGRAM`). The manifest lists 8 platforms, all 290–319 MB. `@anthropic-ai/claude-agent-sdk` latest is 0.3.337, pins `claudeCodeVersion` 2.1.337 and ships per-platform native packages |
| D3. native arm64 on the A53 | n/a | n/a | an AArch32 EL1 kernel cannot host AArch64 EL0. A 64-bit kernel needs boot-chain control (signed boot) plus MT8110 e-ink/EPDC drivers |
| **D4. Kindle as a terminal for a 64-bit host** | ~1 day | full speed; the Kindle only renders a PTY | needs a network and a host. MP01 already runs the official musl build (`docs/claude-musl-on-device.md`), as does any Mac or VPS: ssh or mosh from the Kindle terminal (a static `dbclient` if the Kindle has no ssh client) |

**Per release.**

- A redoes the whole translation per Claude release, which is automatic if the translator is complete, and needs fixes per Bun release (runtime code, syscalls).
- B must re-lift ~160 MiB per release, and every Bun bump changes stubs, conventions and codegen (format v5 → v6 already differs between the binary and public `main`).
- C must follow both repos, whose IR schema lands in lockstep (README: "A change to the IR's schema changes both repositories").
- D4 needs nothing: the host runs the official binary.

## 5. Verdict and what to do

**Not feasible** as a translation project.

- The cheapest translation route (A/A′) ends up slower than what the Kindle already has.
- B is a decompiler research programme whose result would be recovered source.
- C needs a 32-bit Bun plus B.

The one piece of good news is that native AOT Claude is lean: 0.5 s CPU and ~20 MB anon heap at the prompt. But only a 64-bit address space and an AArch64 or x86-64 core can collect it.

Most promising path: keep 2.1.337 on-device under claude-qjs for offline or standalone use, and add the thin-client route (D4) for 2.1.339+. First milestone: from the Kindle terminal, `ssh` to MP01 and run `claude-musl` (or attach to a tmux session there), then check the TUI renders in the Kindle terminal (80 columns, e-ink refresh).

If someone still wants to probe B, a 2–3 week first milestone would tell how bad it is without producing source:

- a table dumper for the image (functions, sites → names, shapes → layouts, stub keys);
- a classifier that labels every instruction of the first 1,000 functions in start order as stub call, guard, field access or "other";
- report the share of "other".

The sample above suggests that share is most of the code.

## Reproducing the numbers

- Sections and segments: `objdump -h` / `objdump -p` on the binary. The image header follows `aot/image/AOTImageFormat.h` (magic `BUNAOT01`; section table at +112, 8 bytes per section; `Functions` word 2 = count).
- Disassembly: `objdump -d -j .bun --start-address=... --stop-address=...`. The slices were at `0xca80000 + i*0xf00000`, i = 0..9, 1 MiB each.
- Container: `docker run --rm --network none --platform linux/arm64 -v <binary>:/c/claude:ro debian:bookworm-slim ...`. Copy the binary to `/tmp`, run it under `script -qfc`, and read `/proc/<pid>/{status,maps,smaps,stat}`.
- Scripts and dumps were kept in the session scratchpad only.
