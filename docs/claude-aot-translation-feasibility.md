# Claude Code 2.1.339+ on the 32-bit Kindle: can Bun's AOT output be translated?

Feasibility study, December 2026. Inputs: `build/claude-ios/2.1.339/claude-linux-arm64` (2.1.339, glibc), Bun's public source (oven-sh/bun `main` at bb4576b1, 2026-12-09; oven-sh/WebKit `main`, `Source/JavaScriptCore/aot/`), and one run of the binary in an arm64 Docker container. Nothing extracted from the binary is in the repo. Background: `docs/kindle-claude-code.md` (2.1.337 under claude-qjs) and `docs/claude-code-on-device.md` ("2.1.337 is the last release with JS in it").

**Verdict: not feasible.** None of the translation routes gives a Claude Code that runs on the Kindle for less than about a person-year, and none would beat what the Kindle has today (2.1.337 under claude-qjs: 11.4 s to the prompt, 112 MiB anon). Bun's AOT is not JSC's JIT run ahead of time. It is a whole-program, type-directed optimizing compiler with its own back end. Its output has no bytecode, no deopt metadata and almost no position tables. It is tied to a 64-bit runtime and object layout, and the compiler has only ARM64 and x86-64 back ends. If the Kindle must show 2.1.339+, run it on a 64-bit machine and use the Kindle as its terminal (section 5).

**Lifting experiment (section 6, added later).** An automatic lift of the 18,234 functions that run at startup to plain JS works better than expected: 5.7% unexplained glue, async and try/catch functions lift with the generic rules, and 648 of 648 differential runs match arm64. The lifted code is far too slow, though: startup would take ~30 s on node on a Mac and tens of minutes under QuickJS on the Kindle. So the verdict above stands.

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

## 6. Lifting experiment (route B, measured)

A one-day test of route B: lift the AOT functions that run at startup to plain JS automatically, with no per-function fixes, and check the result against arm64 behaviour.

- **What the lift does.** Registers become JS locals with asm.js coercions. Stub calls become calls into a small runtime. Shape guards always take the slow path.
- **Tools.** The generic tools are in `tools/aot-lift/`. Everything derived from Claude Code (traces, listings, lifted JS) stayed in the session scratchpad and was deleted afterwards. Only the aggregate numbers below were kept.

**Verdict.**

- **The stated thresholds pass**, with one condition (see the RAM threshold).
  - Unexplained glue is 5.7% static and 5.4% dynamic, against a 15% limit.
  - Async (coroutine resume points) and try/catch (handler entries) functions lift with the same rules as everything else, and match arm64 in every scenario.
  - The condition: lifted bytecode for the startup set is **149 MB**, or **84 MB** if blocks the trace never ran are compiled on demand. The heap comes on top of that. So the ≤180 MiB budget holds only with that deferral.
- **Speed rules it out as a Kindle runtime.**
  - Lifted code with the test runtime costs about 0.35–0.9 µs per arm64 instruction on node and 2–3.5 µs on QuickJS (M-series Mac). An M-series core retires an instruction in about 0.1–0.3 ns, so per instruction this is 1,000–30,000× slower.
  - Startup to the prompt runs 64 M instructions in compiled functions and 85 M in the stub blob. At those rates the 64 M function instructions alone take ~30 s on node on the Mac, minutes on QuickJS, and tens of minutes on the Kindle's A53, against 0.45 s of CPU for the native binary and 11.4 s for 2.1.337 under claude-qjs today. That is before the runtime shim does any real work.
- **Conclusion.** The decompilation part is far more mechanical than section 3 feared. The runtime part (host objects behind 4,686 stub entry points and the field loads that skip them) and the speed are not solved, and section 5's recommendation stands.

### Trace (step 1)

**Setup.**

- A QEMU TCG plugin (`aotcalltrace.c`, built in an arm64 Debian container) recorded the run of 2.1.339 from start to an idle TUI prompt. The run used a dummy key and no network.
- It recorded every call into, inside and out of the AOT image, plus executed blocks and the entry/return sequence.
- `node trace.mjs BIN PREFIX` aggregates the recording. The Python version it replaced gave identical output.

| | |
| --- | --- |
| Functions run | **18,234** of 286,500 (6.4%); `--version` alone runs 40 |
| Function entries | 744,016; 9,449 functions run once; top 100 = 52% of entries |
| Code of the functions run | **12.85 MB** of 175 MB. Size median 176 B, p90 1,280 B, p99 ~6 KB |
| Instructions in them that ever ran | 1.59 M of 3.21 M (49%) |
| Dynamic instructions | 63.8 M in functions, **85.1 M in the stub blob** (57%) |
| Call edges | 17,102 distinct function→function edges, 516 k calls |
| Stub calls from functions | **2.31 M** to **4,686** distinct blob entry points. The top 10 entry points cover 39.5% of calls, the top 300 93.2%, the top 1,000 99.1% |
| What those entry points are | 3,798 inline stub bodies ending in `ret` (79% of calls). 563 runtime-table thunks: `mov w9,#slot*8; b trampoline` → `ldr x11,[[x26],x9]; blr` (18%). 325 other (3%) |
| Keyed stubs (`StubAddresses`) | 1 call in the whole run. Compiled functions do not call the 997 keyed stubs: they call blob entry points |
| Functions entered mid-body | 603: coroutine resume points and exception handlers, entered from stubs |
| Max call depth | 315 |

### Decoder and disassembler

The arm64 decoder (`arm64-decode.mjs`) is our own, in JS, with no Capstone or other native dependency.

- **What it produces.** Each instruction decodes to a structured form: mnemonic, typed operands, writeback flags and condition code. It also carries semantics: registers read and written, flags read and written, memory access and branch kind.
- **Validation** (`decode-check.mjs` against a reference listing): **690,124 distinct instruction words** from the functions run, **0 mismatches** in text form. 99.846% decode. The 1,061 words left are data words (literal pools and jump tables), which the reference also rejects. Undecoded words are reported as `.unknown` and counted, never skipped.
- **Interpreter.** `arm64-interp.mjs` executes that form. Checked per instruction against Unicorn, the corpus forms (35,316 cases) matched apart from one known `bl`-to-unmapped timing case.
  - Random encodings (95,400) found reserved encodings that the decoder accepted. Those are fixed now; none occurs in real code.

**Bun-aware layers on top of the decoder.**

- `bun-1.4.6-v5.json`: a versioned image descriptor. It holds the header and section layout, the register roles (x26 statics, x27 number tag, x28 not-cell mask, x9 site id), the JSValue encoding and 377 stub family names taken from the public `.def` files. `aotimage.mjs` matches the image's magic, format version and Bun build string against it, and throws on any image it does not know.
- `bunops.mjs`: per-instruction idiom classes, a CFG with dominators and loops, and named pseudo-ops. Each pseudo-op keeps its raw instruction range. They are: `ShapeGuard`, `TagCheck`, `Box/UnboxDouble`, `CallStub<family or RuntimeSlot#n or blob+off>(site)`, `Throw`, `LoadStatic`, `LoadField`, `StackCheck`, `LoopPoll`, `Trap`, `Frame`, `Return`, `JSConst` and `ResumePoint`.
- `disasm.mjs`: a CLI that prints an annotated listing, JSON, or a lift preview that shows the pseudo-ops next to the JS each one becomes. `--trace` overlays per-instruction counts, marks hot and never-executed blocks, lists call targets per site and shows mid-function entries.

**Where public source and binary disagree.**

- Public `main` writes image format v6; the binary is v5. The header fields and section order used here are the same in both.
- `InnerEntries` is empty in v5, so resume points and handlers come from the trace.
- Stub family numbering is assumed equal to `main`'s.
- Bun build `7fbdb3354` is not public.

### Idioms and coverage (step 3)

**Method.** Every instruction of the 18,234 functions is classified by ordered rules: static counts are instructions, dynamic counts are weighted by the trace. "Always slow" means the shape guards' fast-path successors are cut, and blocks reached only through them are dropped (`dead_fast_path`).

| Idiom class | static % | dynamic % | Lift rule |
| --- | --- | --- | --- |
| call argument setup (`mov x0..x10`, `x9` site id) | 17.4 | 7.5 | locals → `rt.R[]` at the call |
| branches | 14.3 | 15.4 | `switch(pc)` block dispatch, flags as locals |
| stub calls | 11.1 | 3.9 | `rt.call(stub, site)`, family + site name from tables |
| 64-bit ALU | 9.7 | 7.7 | i32 pairs or BigInt |
| fast path dead under always-slow | 7.8 | 18.8 | dropped |
| statics `[x26+k]` | 7.7 | 4.4 | runtime static slots |
| stack slots | 6.1 | 4.8 | locals (or `rt` stack memory if an address escapes) |
| **fixed-offset heap loads/stores without a guard** | **5.1** | **4.5** | needs layouts (ProgramTables): **glue** |
| compares | 4.1 | 6.5 | NZCV locals, liveness-pruned |
| frame / prologue | 3.8 | 7.3 | dropped |
| 32-bit ALU | 2.6 | 3.4 | `\|0`, `>>>0`, `Math.imul` |
| NaN-box tag tests / box / unbox | 2.4 | 4.1 | `rt` helpers on bit patterns |
| shape guards | 2.2 | 6.7 | always slow |
| cell header bytes | 1.4 | 2.0 | `rt` type query |
| direct calls to compiled functions | 1.3 | 0.8 | JS call |
| scalar FP | 1.0 | 0.9 | `+x`, `Math.fround` |
| barriers, traps, select, inner calls, consts | 2.0 | 0.3 | generic |
| **indexed heap access, SIMD, indirect jumps, undecoded** | **0.7** | **0.9** | **glue** |

**Coverage curve** (cumulative share explained as rule groups are added, static/dynamic):

- frame, stubs, call setup and direct calls: 32/18%;
- plus always-slow pruning and shape guards: 45/44%;
- plus branches, compares and ALU: 74/76%;
- plus stack, tags and statics: 90/90%;
- plus cell header, FP, traps and barriers: 94/95%.

The rest is the glue: **5.7% static, 5.4% dynamic**. It is loads and stores at fixed offsets that the compiler proved safe without a guard (escape-analysed objects, known layouts). They need the layout tables to become property accesses on host objects.

**Two typical idioms** (synthetic sequences, not taken from the binary):

```
; shape guard + fixed-offset load      -> always slow: the stub, never the load
ldur w1, [x0, #0xc]   ; cmp w1, w2   ; b.ne slow
ldur x0, [x0, #0x18]                   (dropped)
slow: mov x9, #site ; bl getter_stub   -> x0 = rt.getById(x0, name(site))

; NaN-box: is x0 a number?             -> tag test on the bit pattern
tst x0, x27 ; b.eq not_number          -> if (!rt.isNumber(x0l, x0h)) ...
```

### Lifter (step 2)

`aotlift.mjs` takes the pseudo-ops and emits one JS function per AOT function.

- **Control flow.** A `for(;;) switch(pc)` loop over basic blocks. Inner entries (resume points, handlers) are entered through `rt.pc0`.
- **Locals.** NZCV flags are locals; flag liveness drops the dead ones. Registers stay locals across calls, and synced-register dataflow skips redundant `rt.R` stores.
- **64-bit values.** Either two int32s per register (`x0l`, `x0h`, asm.js-style coercions) or BigInt.
- **Results on all 18,234 functions** (15–18 s on node):
  - 0 crashes.
  - 3.21 M instructions lifted, 7.8% dropped as dead fast paths.
  - 2,675 instructions (0.083%) have no rule: 2,061 data words in code, and 614 NEON ops such as `movi`, `cnt`, `addv` and `dup`.
  - 96.7% of functions lift with no unimplemented instruction at all.
- **Ported from Python.** The JS port reproduces the earlier Python version on the 20-function sample. Unoptimized output is identical. Optimized output differs only where Capstone reported `tst`/`cmp` as writing their first operand: those were redundant syncs, which the JS port drops.

### Differential test (step 3)

**Oracle.** The oracle (`difftest.mjs` + `arm64-interp.mjs`) runs the real arm64 function with:

- seeded JSValue-shaped random inputs;
- fake cells whose shape word never matches;
- the image's own data segments;
- every outgoing call answered from a fixed script.

It records calls (target + x0..x10), heap stores and the end: `ret`, fault, trap or noreturn. `rt_fake.js` replays the same scenario through the lifted JS on node and QuickJS and compares the event lists. A fault must hit the same address; that is how `FaultSites`-style null checks show up.

**Sample.** 20 functions:

- 10 near the median size (156–208 B), 10 near p90 (1.2–1.5 KB);
- 3 with exception handlers, entered at the handler too;
- 1 coroutine with 4 resume points;
- 1 more function re-entered from a stub.

**Results.** **162 scenarios × 4 variants (node/QuickJS × pair/BigInt): 648 of 648 match.** That covers 42 scenarios that start at a handler or resume point. Each run is short (16–401 instructions) because random inputs reach a fault or a noreturn call early, so this checks the rules, not whole-program behaviour.

### Size (projection for the touched set)

Measured on an evenly spaced 600-function sample: QuickJS memory after compiling the lifted source with `"use strip"`, 64-bit qjs, baseline subtracted, divided by machine-code bytes. The JS source figures are for all 18,234 functions.

| Variant | JS source | QuickJS mem / machine byte | Projected for 12.85 MB |
| --- | --- | --- | --- |
| i32 pairs | 26.9 B/B | 18.8× | 242 MB |
| BigInt | 18.2 B/B | 16.6× | 214 MB |
| pairs, optimized (flag liveness, sync elision) | 18.6 B/B (239 MB, 48 MB gz) | 11.6× | **149 MB** |
| BigInt, optimized | 13.6 B/B | 12.7× | 163 MB |
| pairs, optimized, never-run blocks deferred (`rt.cold`) | 10.8 B/B | 6.5× | **84 MB** |

**Pairs vs BigInt.** BigInt source is 27% smaller and was as fast or faster on node in these runs. QuickJS's BigInt is a heap object on the 32-bit Kindle, though, so pairs are the safer default there, and a claude-qjs build could add native i64 helpers instead.

**Projection.** Add a heap on top of the bytecode: 20 MB anon in native AOT, 112 MiB for the whole 2.1.337 claude-qjs process. That puts deferral at ~105–145 MB (pass) and no deferral at ~170–210 MB (borderline).

### Design for a full lifter (if anyone continues)

```
image ─► aotimage.mjs + bun-<ver>-v<fmt>.json ─► tables: starts, flags, sites→ids,
 (220 MiB)   [per Bun release: descriptor ~1 day]   stubs, layouts (ProgramTables: TODO)
trace ─► aotcalltrace.c (qemu-user) ─► called set 18k fns / 12.9 MB, hot/cold blocks,
            [per Claude release: 1 run]            resume/handler entries, stub targets
code ──► arm64-decode.mjs ─► bunops.mjs pseudo-ops + CFG ─► aotlift.mjs rules
            [generic]          [per Bun codegen change]      [generic]
      ─► JS per function (hot blocks; cold = rt.cold → lift on demand)
      ─► qjs -c bytecode bundle: ~85 MB for the startup set, 1–2 GB for all 286k fns
runtime "Bun-32" shim (claude-qjs, armv7):
  cells  = host JS objects; JSValue bit patterns ↔ handles in a side table
  stubs  = 4,686 entry points → ~300 ops cover 93% (getById/putById/call/
           construct/alloc/await/throw/iterate…), identified by clustering the
           blob bodies + runtime slot numbers  [per Bun release: weeks]
  fixed-offset field loads (5%) → property names via ProgramTables layouts
  coroutines: resume points = rt.pc0 re-entry; frames in rt memory
  faults: FaultSites → rt.fault(pc) → JS exception path
  i64: int32 pairs; native helpers in claude-qjs for mul/div/shifts
open risks:
  - speed: 0.35-3.5 µs per arm64 insn now; startup = 150 M insns → minutes
  - stub semantics: inferred, not documented; v5 binary vs v6 public source
  - host-object mapping breaks every unguarded fixed-offset access (5%)
  - output is reconstructed Claude Code: keep out of any repo, per terms of use
effort: runtime shim 3-6 person-months; layouts + glue 1-2; perf work open-ended
```

## Reproducing the numbers

- Sections and segments: `objdump -h` / `objdump -p` on the binary. The image header follows `aot/image/AOTImageFormat.h` (magic `BUNAOT01`; section table at +112, 8 bytes per section; `Functions` word 2 = count).
- Disassembly: `objdump -d -j .bun --start-address=... --stop-address=...`. The slices were at `0xca80000 + i*0xf00000`, i = 0..9, 1 MiB each.
- Container: `docker run --rm --network none --platform linux/arm64 -v <binary>:/c/claude:ro debian:bookworm-slim ...`. Copy the binary to `/tmp`, run it under `script -qfc`, and read `/proc/<pid>/{status,maps,smaps,stat}`.
- Scripts and dumps were kept in the session scratchpad only.
- Section 6: `tools/aot-lift/`, in JS run by node, with no npm dependencies (`arm64-decode.mjs` and `arm64-interp.mjs` also load in QuickJS); `aotcalltrace.c` is the QEMU plugin. In order: `node aotimage.mjs BIN header|starts OUT|stubs` → qemu-user with the plugin (build and run lines in the `aotcalltrace.c` header) → `node trace.mjs BIN PREFIX --json called.json` → `node bunops.mjs BIN called.json PREFIX` (idiom table and coverage curve) → `node liftall.mjs BIN called.json [--opt] [--mode big] [--cold PREFIX]` → `node liftcheck.mjs BIN OUT OFF[@ENTRY],... --bench N` (differential test and timing) → `node disasm.mjs BIN 0xOFF --trace PREFIX --preview`. Decoder check: `node decode-check.mjs CORPUS.tsv` (word, mnemonic, operands from a reference disassembler). Point the outputs at a scratch directory: they describe the binary.
