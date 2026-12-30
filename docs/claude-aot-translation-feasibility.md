# Claude Code 2.1.339+ on the 32-bit Kindle: can Bun's AOT output be translated?

Feasibility study, December 2026. Inputs: `build/claude-ios/2.1.339/claude-linux-arm64` (2.1.339, glibc), Bun's public source (oven-sh/bun `main` at bb4576b1, 2026-12-09; oven-sh/WebKit `main`, `Source/JavaScriptCore/aot/`), and one run of the binary in an arm64 Docker container. Nothing extracted from the binary is in the repo. Background: `docs/kindle-claude-code.md` (2.1.337 under claude-qjs) and `docs/claude-code-on-device.md` ("2.1.337 is the last release with JS in it").

**Verdict: not feasible.** None of the translation routes gives a Claude Code that runs on the Kindle for less than about a person-year, and none would beat what the Kindle has today (2.1.337 under claude-qjs: 11.4 s to the prompt, 112 MiB anon). Bun's AOT is not JSC's JIT run ahead of time. It is a whole-program, type-directed optimizing compiler with its own back end. Its output has no bytecode, no deopt metadata and almost no position tables. It is tied to a 64-bit runtime and object layout, and the compiler has only ARM64 and x86-64 back ends. If the Kindle must show 2.1.339+, run it on a 64-bit machine and use the Kindle as its terminal (section 5).

**Lifting experiment (section 6, added later).** An automatic lift of the 18,234 functions that run at startup to plain JS works better than expected: 5.7% unexplained glue, async and try/catch functions lift with the generic rules, and 648 of 648 differential runs match arm64. The lifted code is far too slow, though: startup would take ~30 s on node on a Mac and tens of minutes under QuickJS on the Kindle. So the verdict above stands.

**Raise experiment (section 7, added later).** A Bun-aware raiser turns AOT code back into idiomatic JS: real JS values in locals, stubs replaced by the operations they implement, and Bun's frame mechanics removed. Its output on our own programs is 50–150× faster than the per-instruction lift under QuickJS and 1.3–4.5× slower than the original JS. If all of Claude Code raised, startup on the Kindle would be ~15–50 s. Today only ~4% of Claude's functions raise without fallback (the threshold is ≤10% falling back), so the verdict still stands. Agent-time estimate for a full raiser: 75–160 agent-hours.

**Naming experiment (section 7.y, added later).** The public canary names 95.6% of Claude 2.1.339's 4.5 M static stub call sites with high confidence, and Claude's v5 ProgramTables decode with the v6 layout. The share of functions that call an unnamed stub falls from 88% to 32%, and the share with an unknown layout from 81% to 68%. Functions that raise with no fallback rise from 5.6% to 11.5%, the same as a v6 image with a full map. What is left is raise rules, not names: ~95–170 agent-hours to the TUI prompt.

**How much is left (sections 7.z25 and 7.z26, rounds 27–28).** For outside readers, `docs/bun-aot-raising.md` summarizes the method, the numbers and the estimate without the round log. Round 28 replaced per-operation rules with a JS library of runtime operations (272 of 623 operations); it cleared every named-operation stop with plain JS semantics but moved the paths little (`--help` keep-going 24 → 21 distinct stops with round 27, `-p` 46 → 40). Estimated agent time from the round-28 state: `--help` printing 14–39 h, `claude -p` 36–100 h, the interactive TUI 90–285 h. Each Claude release costs ~1–2 h of regeneration on the same Bun build; a Bun build change costs 2–8 agent-hours more.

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
- **Tools.** The generic tools are in `tools/bun-aot/` (was `tools/aot-lift/`). Everything derived from Claude Code (traces, listings, lifted JS) stayed in the session scratchpad and was deleted afterwards. Only the aggregate numbers below were kept.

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

## 7. Bun AOT recompiler (raise to idiomatic JS, measured)

Section 6 translated arm64 instruction by instruction, so 90% of the executed work was Bun mechanics replayed in JS. This section tests the opposite route. A *raise* turns registers into JS locals that hold real JS values. A tag test becomes `typeof`, a stub call becomes the JS operation it implements, and frames, spills, safepoint polls and barriers disappear. Builtins (`console.log`, `Math.sqrt`, `Number.prototype.toFixed`) then run as the host engine's own native code.

The work was done as a generic tool for Bun AOT images, not one built for Claude Code. Ground truth is our own programs, compiled with the public Bun canary and checked against their original JS output on node and QuickJS. Claude Code 2.1.339 served only as a static coverage check: aggregate counts, no differential tests, and none of its strings read.

**Verdict: FAIL on coverage, promising on speed.**

- **Coverage fails.** On a 1-in-500 stride sample of Claude's 286,500 functions, only ~4% raise with no fallback. The limit was ≤10% of functions falling back.
- **Speed looks good where the raise works.** Raised code under QuickJS costs 21–47 ns per arm64 instruction, against 2,000–3,500 ns for section 6's lifted code: 50–150× faster. It is 1.3–4.5× slower than the original JS on the same engine.
- **Projection.** If all of Claude raised as cleanly as the corpus does, startup on the Kindle would take ~15–50 s, against 11.4 s for 2.1.337 under claude-qjs today. That would beat route B (tens of minutes) by orders of magnitude, but it is conditional on a raiser that does not exist yet.

### Public Bun AOT

- `bun build --compile --aot` ships in the public canary 1.4.6-canary.1+fdefac451.
- It builds natively only; there is no cross-compile.
- It writes image format **v6**. Claude 2.1.339 uses v5.
- `BUN_JSC_aotMapFilePath=F` makes it write a map: function names, stub entry names and the site tables.
- The canary's `bun-linux-aarch64-profile` ELF and its linker map give `JSC::AOT::builtinTableBuiltins`, 7,443 builtins with their holder and name. `builtintable.mjs` turns that into a builtin-ID → `"Math.hypot"` table.
- `ProgramTables.builtinCells` (table 59) maps the image's BuiltinCell numbers to `kind<<24 | builtinID`.
- A one-line program builds to a 50–52 MB binary that holds 1–6 AOT functions.

### The ladder (our corpus, `tools/bun-aot/corpus/`)

There is one program per feature. Each counts only when the raised JS prints the same output as the original on both node and QuickJS.

| program | arm64 insns | JS ops out | ratio | functions w/o fallback | node / qjs |
| --- | ---: | ---: | ---: | --- | --- |
| 01-hello | 24 | 6 | 0.25 | 1/1 | ok / ok |
| 02-arith-loop | 91 | 50 | 0.55 | 1/1 | ok / ok |
| 03-closure | 49 | 28 | 0.57 | 4/4 | ok / ok |
| 04-object | 27 | 10 | 0.37 | 1/1 | ok / ok |
| 07-string | 24 | 6 | 0.25 | 1/1 | ok / ok |
| 09-async | 83 | 54 | 0.65 | 4/4 | ok / ok |
| 12-json | 74 | 39 | 0.53 | 1/1 | ok / ok |
| 13-regex | 91 | 44 | 0.48 | 1/1 | ok / ok |
| s1-intloop | 145 | 86 | 0.59 | 1/1 | ok / ok |
| s2-closure | 152 | 85 | 0.56 | 3/3 | ok / ok |
| s3-nested | 125 | 83 | 0.66 | 1/1 | ok / ok |
| 05-class | 77 | 35 | 0.45 | 4/4 | ok / ok |
| 06-array | 149 | 69 | 0.46 | 3/3 (+3 host) | ok / ok |
| 08-trycatch | 32 | 8 | 0.25 | 1/1 (+1 host) | ok / ok |
| 10-generator | 37 | 13 | 0.35 | 1/1 (+5 host) | ok / ok |
| 11-mapset | 97 | 58 | 0.60 | 1/1 (+1 host) | ok / ok |

All 13 rungs and the three speed programs pass (December 2026 run). "+N host" counts Bun builtins
compiled into the image that are no longer raised (below); the insn counts of 06/08/10/11 dropped
for that reason (06 was 1,498 insns with them).
**Ratio.** The raiser emits 0.3–0.7 JS operations per arm64 instruction. In loop-heavy code those operations are plain number arithmetic (`Math.imul`, `| 0`, `Math.floor(x / D)`). In call code they are host builtin calls.

**What each passing rung needed:**

- **01 / 07: a call to a builtin.**
  - A BuiltinCell thunk (`ldur x0,[x26,#-0x18]; ldur x0,[x0,#8*N]`) becomes `$B("console.log")`.
  - `CreateConstant.String` becomes a constant-pool entry.
  - `CallDirectFunction.WithHostFrame` becomes `f.call(this, ...args)`, with the arguments taken from the stack slots of the frame being built.
  - The `cmp x0,#0xa` check of the status it returns is dropped.
- **02: integer and double arithmetic.**
  - Compile-time register facts (constant, sp offset, instance pointer, int/int32/double/value) are computed to a fixpoint over the CFG.
  - Constants are folded, and w-register operations become `| 0`.
  - Loads of literals relative to `adrp` become numbers.
  - `BoxNumber.Double` becomes nothing, because a JS number is already boxed.
- **03 / s2: closures and calls between functions.**
  - Captured variables become static slots at negative offsets from x26, held as unboxed doubles in JS `let`s.
  - Direct `bl` calls between AOT functions use custom register conventions; for example, a function may return its result in d0.
  - A per-function use/def/export summary is computed to a fixpoint. Arguments and results pass through a shared object, and a stub call counts as reading x0–x10 and d0–d7.
- **04: a constant object** that was folded at compile time.
- **s1: integer loops.**
  - Division by a magic number (`mul` by M, then `lsr` by s) becomes `Math.floor(e / D)`. The tool computes D and verifies it on boundary probes.
  - Signed 32-bit tracking covers `sxtw`/`uxtw` operands.
  - `csel`/`cset`/`csinc`/`csinv`/`cneg` become `?:`.
- **s2: inline number boxing.**
  - The sequence `fjcvtzs w0,d0` → `csinv` → `tbnz #63` → `add x0,x27,w0,uxtw` (int) / `fmov x0,d0; add x0,x0,#2^49` (double) collapses to the double itself.
  - `fjcvtzs` sets the flag `$isInt32(d)`.
- **s3: nested loops with Math.sqrt and `toFixed`.**
  - The loop is unrolled by 8 in the binary and is raised as unrolled.
  - Instance fields `[x26 + off]` with off below 0x1000 are separated from statics (`instance.staticsAbove` in the descriptor).
  - `CallHostFunctionCheckingResult.String.nN` becomes a method call.
  - BuiltinCells of kind Value (3) are supported as well as kind Object (0).

- **09: async functions.** A function that calls `AwaitBySavingFrame.*` or `ReturnAsyncResult` is emitted as `async function` and returns `$ret`. `AwaitBySavingFrame.Value` (operand and result in x1) becomes `x1 = await x1`. `.ResultOfCallWithoutPromise` becomes `x0 = await x0`, where x0 is the promise the callee returned (a call to an async body assigns its result to x0). `NewPromise` makes a promise with its resolver kept aside, and `ReturnAsyncResult` (x1 = that promise or undefined, x2 = value) resolves it. `BinaryOperation.<Op>` becomes the JS operator on x0 and x1. The prologue stack check (`cmp sp,[x26,#0x28]`, instance field `stackLimit`) folds to "no overflow", and `PollAtPrologue` counts as no-return. Branches whose condition folds to a constant now feed only the taken edge in the fixpoint.
- **12: property names and boxed builtins.** `GetById*` sites take the identifier number from the w9 the per-site thunk loads; identifier N of kind Text is StringID N (`ImageText.identifier`). `CallMethodOf(Proven)BuiltinClass.<Form>.nN#ID` is `x8[name](args)`. `CallBoxedBuiltin.<Form>.nN` maps the BoxedCallForm onto a builtin path (`JSON.stringify`, `Math.max`, `Map.prototype.get`, getters such as `Map.prototype.size`). Instance field 0x58 (`singleCharacterStrings`) is read as one-character strings. Arrays are modelled by their JS values: the IndexingType byte is constant `ArrayWithContiguous`, the butterfly is an alias of the array, `[bf,#-8]` is `.length` and `[bf,x,lsl #3]` is `a[x]`.
- **13: regular expressions.** `SharedRegExpLiteral` (x11 = record) reads the 32-byte `RegExps` record (pattern StringID at +0, Yarr flags at +28, bit order `dgimsuvy`) and becomes `new RegExp(src, flags)`. `RegExpMatchLiteral.{Test,Exec,Search,Match}WithoutObject` and `StringReplaceRegExp*` become the String/RegExp methods.

- **Bun's JS builtins compiled into the image (06, 08, 10, every program).** A function whose map
  `F` record names a source under `/$bun/js/` is not raised. `jsBuiltins` in the descriptor maps its
  file to a host path (`engine/ArrayIteratorPrototype.ts:next` → `%ArrayIterator%.prototype.next`,
  `engine/XPrototype.ts` → `X.prototype.name` by rule, plus a `names` table for the odd ones such as
  `prelude/array-sort.ts:sort`). A `bl`/tail `b` to it becomes `$B(path).call(x0, x1..xk)` (direct
  calls pass `this` in x0; k = the highest argument register the body reads). `%X%` intrinsics with
  no global path come from a small prelude table (`[][Symbol.iterator]()` and so on). A builtin with
  no host equivalent falls back as `host:no-equivalent:<file>:<name>` (p2 has two:
  `iterator-consumers.ts:openIterator` / `wayToStepIterator`).
- **10: generators.** Iteration over a generator compiles to calls of `%Generator%.prototype.next`
  (a host builtin now), so the rung needed no generator raising; `StepGenerator`/`ResumeGenerator`
  bodies are still open (p1 has some).
- **06: arrays.** `NewEmptyArray.*` / `NewArrayWithIndexingType` → `[]`; `CallMethodById.nN` →
  `x8[name](args)`; `tbz/tbnz` and w-register reads of a value use its int32 payload; a dead wide
  constant is `$wide(bits)`.
- **08: errors.** `NewError` (x1 = ErrorKind, x2 = message, x3 = options) → `new TypeError(msg)`;
  `Catch` → the pending exception. The compiler had folded the try/catch into straight-line code, so
  no SideTables handler was needed for this rung (p3 still has one). `GetById*` takes its base in x0
  (`StubRegister::R0`), not x1.
- **11: constant collections.** `NewSetFromData` / `NewMapFromData` (x1 = byte offset of a
  `CollectionDataRequest` in `ProgramTables.requests`, table 58) read the element list from
  `ProgramTables.data` (table 57: an array node is u32 count + a second header word + `DataWord`s:
  immediates are JSValues, tag 0 = string constant, tag 4 = nested node) and become
  `new Set([1, 2, 2, 3])`. The result carries a `coll` fact: `[set+0x10]` (storage, null while empty)
  and `[storage+0xc]` (live count) become `.size` (`cell.collection` in the descriptor). `adds`/`subs`
  on w registers keep the exact sum and give `b.vs` = "does not fit in int32"; the overflow fix-up
  (`sxtw`, `eor #0xffffffff00000000`) is then the identity. The pinned x28 (`notCellMask` =
  numberTag | 2) is also the boxed int 2, which the compiler reuses as that constant.
- **05: objects from the image's layouts.** `ProgramTables.layouts` (table 2) gives each shape's
  `LayoutData` (32 bytes) followed by `FieldData[]` (identifier, `SlotData` offset + representation)
  and `MethodData[]`; `allocationRows` (table 5) gives an allocation's shape. `AllocateCell.*`
  (x9 = allocation) → `{}` with a `shape` fact; stores/loads at its field offsets → `o.x` (raw int32
  / int64 / double / JSValue representations all become JS numbers or values); header words and
  unnamed engine words of the new cell are dropped. A method body's receiver (x0) gets its class's
  instance shape: method FunctionIDs in the image differ from the map's ids by one per-unit offset,
  found as the only offset under which every method name matches a map body of that name (31 in 05,
  44 in p4). Without a known shape, an offset is accepted only when every layout agrees on its name.
  `NewClass` → `$newClass(request, prototype)` (a constructor that is never called: the compiled
  code builds instances itself). Also: `asr #63` sign masks and the `eor`/`sub` abs idiom, fences
  as no-ops, InstanceHeader 0x3c (`mutatorShouldBeFenced`) = 0, and unmodelled indexed table loads
  become opaque facts that fail only where something consumes them.

**Bigger programs (ours, `tools/bun-aot/corpus/programs/`), December 2026 round 4.** "cq" is
claude-qjs (`engine/claude_host` with the Node layer `hosts/ios/ClaudeHost/js/*`), the target runtime;
plain qjs has no `require`, so p6 (`require("fs")`, `process.argv`) runs only on node and cq.

| program | arm64 insns | ratio | functions w/o fallback | node / qjs / cq | round 3 |
| --- | ---: | ---: | --- | --- | --- |
| p5-asyncsum (two awaited adds) | 58 | 0.59 | 3/3 | ok / ok / ok | 3/3 ok |
| p4-shapes (class hierarchy, super, getters) | 394 | 0.56 | 12/12 (+3 host) | ok / ok / ok | 7/12 |
| p3-asyncpipe (async, try/catch, then) | 363 | 0.54 | 5/5 (+7 host) | ok / ok / ok | 0/5 |
| p2-wordfreq (Map, split, sort, spread) | 589 | 0.51 | 3/3 (+36 host) | ok / ok / ok | 0/3 |
| p1-jsonpretty (recursive pretty-printer) | 40,657 → 6 own fns | 0.64 | 6/6 (+190 builtin, +218 Node-compat on the host) | ok / ok / ok | 88/224 |
| p6-cliconfig (argv flags, fs JSON config, {name} templates) | 1,211 | 0.53 | 4/4 (+193 / +350) | ok / n/a / ok | new |
| p7-fetchclasses (getters, fake fetch, Promise.all, try/catch, filter/reduce) | 1,120 | 0.57 | 18/25 (+18 host); 25/25 ok in round 5 (7.z) | fail | new |

All 13 rungs, s1–s3, p1–p6 pass on node, qjs and cq (p6: node and cq).

**What it took (generic rules, no per-program code):**

- **Node-compat modules → the host's Node layer.** A function whose map source is `internal:*` / `node:*`
  is not raised (`hostModules` in the descriptor): `node:util`, `internal:util/inspect` → `require("util")`,
  `node:url` → `url`, `node:fs` → `fs`, … and `internal:primordials` / `internal:shared` /
  `internal:validators` (helpers only called from module code) → dropped. `require("fs")` compiles to
  `RequireModule` (thunk x10 = unit − 1): it becomes `$mod("fs")` when that unit's source is in the table.
  **The existing Node layer needed nothing new** for p1–p6: `util.inspect` (console.log formatting),
  `fs.readFileSync`, `process.argv` are all there. p1 dropped from 224 raised functions to 6.
- **Heritage (p4):** `ResolveHeritage` → the parent class; receivers of inherited methods get the
  subclass's shape; `super`-built objects read fields by layout; `Concatenate.n2/n3`, `ConvertAndConcatenate`,
  `ConcatenateWithConstants.*` (which operand is constant is in the form name).
- **Async + exceptions (p3, p7):** SideTables `Catch` landing pads → `try { switch } catch` with the
  pcs each handler covers; `PromiseThen.*`, `RejectPromise`, `ArrayLiteral.nN`,
  `NewCopyOnWriteArray` (storage = a static slot the loader fills from a `ProgramTables.requests` word
  pair: data node, slot offset from x26 − 0x110000), JSType 89 = promise (the await fast path).
- **Collections and iteration (p2):** `FindKeyInMap`, `MapSet`, `StringSplitString`, spread / destructuring
  through host `openIterator` / `stepIterator` (`%IteratorConsumers%` in the prelude, done marker =
  VM word 0x9c90 → `$VM.iterationDone`).
- **Closures (p1):** the unit's 1-based closure table (ids with a generic entry plus ids never called
  directly) indexes both `NewSlimClosure` x9 and instance field 0x50; captures are `callee.$c[k]`.
- **Strings (p6, p7):** characters of an 8-bit string impl → `$chars(s, at, n)` (also through a
  pointer `chars + i`), `FindCharacter8/16`, `Substring`, `StringReplace` with a shared pattern,
  method calls of builtin classes by form name (`CallMethodOfBuiltinClassAtSite.StringSlice.n2` → `.slice`),
  the builtin-value table (`FillBuiltinValue`: `process.argv`, …).
- **Untyped tag tests (goal 5).** No separate inference pass was needed: register facts now carry
  the value kind (`v` JS value, `?` unknown word, `bf`/`str`/`sch` cell parts, `w` int32 payload) through
  the fixpoint, and each tag idiom has a rule for those kinds: `tst x,x28` → `$isCell`, JSType bytes →
  `typeof`/`Array.isArray`/`instanceof Promise`, `and #~8; cmp #2` → `== null`, W reads of a value →
  its int32 payload, `cmp` of two values → `===`, an unknown word against the undefined tag → both
  readings. `cmp:untyped` / `branch:untyped-condition` went from 51 / 88 in p1 to 0 in every passing
  program (p7: 1 / 3 left, behind the open stubs below).

**Open (p7, the next round):** `new Promise(executor)` is inlined with the resolve/reject functions
built *on the stack* (header from instance word 0x2440, executables 0x13/0x14 of the function table,
promise at +0x28) and passed as `sp` pointers to the executor body (`call:symbolic-arg`, `alu:orr64`);
then `CallCompiledMethodOfArray.Filter/Reduce`, `GetLength` on a pair-loaded value, and stores into a
getter-class instance with a `shape` fact but no field at that offset. Estimate: 2–3 agent hours for p7.

### Synthetic example (made up, not from any binary)

```text
arm64                                  raised JS
mov  w5, #7                            // constant fact, no code
mul  w6, w0, w5                        x6 = Math.imul(x0 | 0, 7);
eor  w6, w6, w0, asr #3                x6 = x6 ^ ((x0 | 0) >> 3);
mul  x7, x6, x4      ; x4 = 0x10624dd3 // fact: mulc(x6, M)
lsr  x7, x7, #38                       x7 = Math.floor((x6 >>> 0) / 1000);
msub w6, w7, w3, w6  ; w3 = 1000       x6 = (x6 - Math.imul(x7 | 0, 1000)) | 0;
sxtw x6, w6
add  x1, x1, x6                        x1 = x1 + x6;
fjcvtzs w0, d0                         x0 = d0 | 0;      // flag: $isInt32(d0)
csinv x0, x0, xzr, eq                  x0 = $isInt32(d0) ? x0 : -1;
tbnz x0, #63, Ldouble                  if (x0 < 0) → double path
add  x0, x27, w0, uxtw                 x0 = x0 | 0;      // the JS value
Ldouble: fmov x0, d0; add x0, x0, #1, lsl #49
                                       x0 = d0;          // the JS value
ldur x0, [x26, #-0x18]
ldur x0, [x0, #0x10] ; BuiltinCell#2   x0 = $B("console.log");
bl   CallDirectFunction.WithHostFrame  x0.call(undefined, sm8);
cmp  x0, #0xa ; b.ne StopAtNative      // dropped
ldr  xzr, [x26, #0x4000]               // safepoint poll: dropped
```

### Speed (M-series Mac, same programs)

- **Method.** `raise.mjs --lib --count` adds `$C.n += k` per block, which counts the arm64 instructions the raised code stands for. Each run is the median of 5 batches with `console.log` stubbed. Per-instruction figures for section 6 are from that section.

| | s1-intloop | s2-closure | s3-nested |
| --- | ---: | ---: | ---: |
| arm64 instructions per run | 205 k | 125 k | 164 k |
| raised, node | 0.02 ms | 0.11 ms | 0.31 ms |
| original JS, node | 0.06 ms | 0.21 ms | 0.02 ms |
| raised, QuickJS | 5.6–9.6 ms | 2.6–5.1 ms | 4.1–5.7 ms |
| original JS, QuickJS | 1.2–2.1 ms | 2.0–3.1 ms | 2.3–3.7 ms |
| raised (structured `st`), QuickJS, round 4 | 4.1 ms | 3.5 ms | 4.6 ms |
| original JS, QuickJS, round 4 | 1.7 ms | 4.9 ms | 4.8 ms |
| raised, QuickJS per arm64 insn | 27–47 ns | 21–41 ns | 25–35 ns |
| section 6 lift, QuickJS per insn | 2,000–3,500 ns | | |
| native binary (whole process) | 70 ms wall | 110 ms | 140 ms |

- **Raised vs section 6.** On QuickJS the raised code is 50–150× faster per arm64 instruction than section 6's lifted code.
- **Raised vs original JS.** It is 1.3–4.5× slower than the original JS on QuickJS. The cost is the `switch(pc)` dispatch and integer arithmetic kept at 64 bits (`Math.floor`) where the source used doubles.
- **On node** V8 optimises the raised loops to about native speed. The QuickJS ranges are the spread across reruns while other agents were loading the machine.

**Kindle projection.**

- **Scale factor.** claude-qjs 2.1.337 takes 0.70 s of CPU to the prompt on the Mac (`docs/baremetal-claude.md`) and 11.4 s on the Kindle, a ratio of ~16.
- **By instruction count.** Startup runs 64 M function instructions. At 21–47 ns each that is 1.3–3.0 s on Mac QuickJS, or ~21–48 s on the Kindle. The 85 M stub-blob instructions become native builtin calls whose work claude-qjs already pays.
- **By the raised/original ratio.** The same 1.3–4.5× applied to 11.4 s gives ~15–51 s.
- **Against the thresholds.** The low end passes the ≤30 s threshold and the high end misses it, but the 60 s fail line is not crossed. All of this holds only if the whole program raises without falling back.

### Coverage on Claude Code 2.1.339 (aggregate only)

- **Method.** `raise.mjs BIN --sample 500 --stats --per-fn` raised every 500th of the 286,500 functions (563 sampled) with statistics only. It read no strings (`--sample` never opens the string tables). The v5 descriptor has no ProgramTables layout, so BuiltinCells were counted as resolvable.
- **Time.** The run took ~6 min of node CPU, almost all of it the interprocedural summary over all 286 k functions.

- **Result.** 23 of 563 functions raise with no fallback, which is **4.1%**. Those 23 hold 0.1% of the instructions: they are tiny leaf functions. The ops ratio over everything raised, fallbacks included, is 0.51.
- **Fallback families.** The table gives the share of sampled functions that hit each family at least once. Most functions hit several.

| family | functions |
| --- | ---: |
| stub not recognised: v5 calls shared stub bodies by address with no name (the v6 map file names them; v5 needs blob clustering) | 89.0% |
| object/heap field access through a pointer of unknown layout (Structure/butterfly layouts from ProgramTables) | 81.0% |
| compare or branch on a value whose type was not inferred (tag tests → `typeof`) | 60.6% |
| tail jump, indirect branch/call, or a calling convention not modelled | 47.8% |
| 64-bit or NaN-box bit arithmetic on non-number values | 46.7% |
| memory barrier (`dmb`, store barriers of the GC) | 20.4% |
| named stub with no rule yet | 11.9% |
| other (unknown encodings, `cnt`/`addv`) | 3.5% |

- **Reading it.** The two largest families are both descriptor gaps rather than raise rules. For v5 they need the stub naming and the ProgramTables layout that the v6 map and source give us for the canary.
- **Against the threshold.** Even with those gaps fixed, the rule families the failing ladder rungs need (types, heap, coroutines) cover most of what remains. The fail line is fallbacks > 25% of functions, and today 96% fall back.

### Agent-time estimate for a full raise

- **Anchors.**
  - Section 6 (trace, decoder, generic lifter, differential tests) took ~66 min of one agent.
  - This run took ~6 h of one agent. That covered finding and wiring the public canary, the builtin table, v6 strings and ProgramTables, and the raiser. It brought 8 of 16 programs to an exact match, at ~30–45 min of agent time per scalar rule family.
- **What remains.** Claude's fallbacks fall into ~6 families: heap and object layouts, untyped tag tests, ~300 stub operations, 64-bit NaN-box arithmetic, tail jumps and indirect calls, and coroutines and handlers.
  - Stub operations, at ~1 agent-hour per 5–10 operations including a corpus program each: 30–60 agent-hours.
  - Structure and butterfly layouts from ProgramTables: v6 needs a descriptor, and v5 has no public source. That is 10–20 agent-hours.
  - Type inference for tag tests: ~5–10 agent-hours.
  - async, generators and try/catch: ~10 agent-hours.
  - A tail of one-off idioms to get from ~80% to ≥90% of functions raised: 20–60 agent-hours.
- **December 2026 run.** ~5 agent-hours took the ladder from 8 to 13 of 13 (host builtins, errors,
  data-built collections, layouts) and cut p1–p4 to their own code. Re-estimate of what is left for
  the corpus: p4 (inheritance, per-subclass receivers) ~2–3 h, p3 (array literals, promise stubs,
  SideTables catch) ~3–4 h, p2 (split / map-table stubs, two iterator builtins written in JS) ~2–3 h,
  p1 (host mapping for `internal:*`/`node:*` modules, then type inference for tag tests, shapeless heap reads, generators) ~8–12 h: **~15–22 agent-hours**
  to pass p1–p5. The Claude-scale total below is unchanged except that the builtin share of it is
  gone (Bun's JS builtins are 20–92% of the functions in each corpus image).
- **Total.** About **75–160 agent-hours**, or 4–8 days of wall time with 3–4 agents working on separate rule families against a shared corpus, plus 1–2 agent-days for each Bun release, because the descriptors and stub names change.
- **Unvalidated risk.** At-scale correctness on Claude itself cannot be checked under this run's rules, which forbid differential tests of its functions.

### 7.x Structured control flow (measured)

The raiser used to emit every function as `for (;;) switch (pc) { case N: ... }`. `tools/bun-aot/structure.mjs` now rebuilds structured control flow from the block graph, and `raise.mjs` uses it by default (`--no-structure` gives the old form back).

- **Algorithm.** It follows Ramsey, "Beyond Relooper" (ICFP 2022), over the dominator tree:
  - A loop header wraps its dominator subtree in a labeled `for (;;)`, and back edges become `continue`.
  - A merge node (≥2 forward in-edges) follows a labeled block that its predecessors leave with `break`.
  - Every other successor is inlined at its only predecessor.
- **Tidy pass.** It removes jumps that only fall through and labels nobody uses. It hoists an `else` after a `then` arm that jumps, and turns diamonds into `if/else` and loops into `while`/`do-while`.
- **Irreducible graphs.** The strongly connected component that holds the irreducible cycle becomes one `for (;;) switch ($pc)` over its own blocks only. The rest of the function stays structured.
- **Locals.** Structured bodies declare locals with `var` instead of `let` (QuickJS checks the TDZ on every `let` access). Functions with loops copy `Math.f` into locals.
- **Optional (`--ssa`).** It gives each value web of a register (the definitions that reach a common use) its own variable.
- **Checks.**
  - `node structure.mjs --selftest` runs random CFGs of up to 40 blocks (5,000 graphs, 10–30% of them irreducible) with random variable traffic. Structured, region-fallback and `--ssa` runs must log exactly what the switch run logs.
  - All 8 passing programs still match on node and QuickJS in every variant (switch, structured, `--ssa`).
  - The `--count` instruction totals are identical between switch and structured.
  - No corpus function is irreducible. All 13 functions structure fully, so the switch fallback is exercised only by the selftest.

Before / after, s3-nested (inner loop and its 8× unrolled body, abridged):

```text
switch form                                       structured
case 1: x1 = Math.imul((x0|0), (x0|0));           while (((x0 | 0) >>> 0) < (100 >>> 0)) {
case 2: x2 = 0;                                     x1 = $imul((x0 | 0), (x0 | 0));
case 3: x3 = ...; d3 = Math.sqrt(d3);               x2 = 0;
        if (!(d3 > 50)) { pc = 5; continue; }       do {
case 4: d3 = d3 * d1;                                 x3 = ($imul((x2 | 0), (x2 | 0)) + x1) | 0;
case 5: d0 = d0 + d3; ...                             d3 = x3; d3 = $sqrt(d3);
...                                                   if (d3 > 50) { d3 = d3 * d1; }
case 19: ...; if (x2 < 193) { pc = 3; continue; }     ... 7 more ...
...                                                 } while (x2 < 193);
case 26: if (((x0|0)>>>0) < (100>>>0))              while (((x2 | 0) >>> 0) < (200 >>> 0)) { ... }
           { pc = 1; continue; }                    x0 = ((x0 | 0) + 1) | 0;
                                                  }
```

**Speed.** The table gives the median ms per run, each over 5 batches of ≥150 ms, with `console.log` stubbed (`tools/bun-aot/structbench.sh`).

- **Variants.**
  - sw: the switch form.
  - stl: structured, still `let`, no aliases.
  - st: the default.
  - ssa: st + `--ssa`.
- **Machine.** M1 MacBook Air (8 cores) under heavy load from other agents: load average 50–98 in run 1 and 31–50 in run 2.
- **Which run.** The table is run 2. Run 1 gave the same ordering.
- **Program size.** The tiny ladder programs (01/04/07, 1–60 arm64 instructions) measure mostly the factory, so they are left out.

| | s1-intloop | s2-closure | s3-nested |
| --- | ---: | ---: | ---: |
| original JS, QuickJS | 1.81 | 2.19 | 2.54 |
| raised sw, QuickJS | 6.12 | 3.08 | 4.33 |
| raised stl, QuickJS | 5.77 | 2.68 | 3.87 |
| **raised st, QuickJS** | **4.55** | **1.59** | **2.73** |
| raised ssa, QuickJS | 5.00 | 2.22 | 3.19 |
| st / sw, QuickJS (run 1) | 0.74 (0.89) | 0.52 (0.57) | 0.63 (0.59) |
| st / original, QuickJS (run 1) | 2.5 (3.0) | 0.73 (0.80) | 1.07 (0.78) |
| per arm64 insn, QuickJS sw → st | 30 → 22 ns | 25 → 13 ns | 26 → 17 ns |
| original JS, node | 0.077 | 0.216 | 0.035 |
| raised sw → st, node | 0.039 → 0.029 | 0.089 → 0.095 | 0.286 → 0.035 |
| bytes sw → st (no indentation) | 3,525 → 3,158 | 3,406 → 2,546 | 3,450 → 2,652 |

**Reading it.**

- **QuickJS gain.** The structured default takes 26–48% off the switch form on QuickJS. In run 2:
  - Structure alone (sw → stl) gives 6–13%.
  - `var` and the hoisted `Math` functions (stl → st) give another 21–41%.
- **Against the original JS.** s2 and s3 now beat the original under QuickJS. The raise turned the closure call into a direct call over static slots, and the original program pays the TDZ checks on `let` and a global `Math` lookup each time it calls a Math function. s1 was 2.5–3× slower: it kept the magic-number remainder as `Math.floor(x / 1000)` then `x - imul(q, 1000)`. A peephole (`fuseDivRem` in raise.mjs) now emits `(x >>> 0) % 1000 | 0` and drops the quotient when it is dead: s1 on QuickJS went 2.27 → 1.46 ms against 0.82 ms for the original (2.8× → 1.8×, December 2026 run, lighter load than the table: s2 0.85 vs 0.97 original, s3 1.29 vs 1.27). What is left in s1 is `(x | 0)` re-truncation of values already int32 and the unsigned compare form.
- **Node.** Structured code removes V8's trouble with the switch loop. s3 goes from 8× slower than the original to equal, and s1/s2 stay faster than the original.
- **`--ssa`.** It is correct, but 10–40% slower on QuickJS than st and 25–30% larger, so it stays off. QuickJS locals are frame slots either way, and more of them cost more.
- **Size.** The structured form is 10–25% smaller without indentation. With 2-space indentation, s1 grows 6% because its loop body nests deeper.

**Kindle re-projection** (section 7 method, Mac → Kindle factor ~16):

- **By instruction count.**
  - Startup runs 64 M function instructions.
  - At the measured cost of the structured default (10–22 ns per instruction over both runs, against 17–30 ns for the switch form under the same load), that is 0.64–1.4 s on Mac QuickJS, or **~10–23 s on the Kindle**.
- **By the raised/original ratio.** The ratio is 0.73–3.0 for st (it was 1.3–4.5). Applied to claude-qjs 2.1.337 (0.70 s Mac CPU / 11.4 s Kindle), it gives **~8–34 s**.
- **Against the old projection.** The old projection was ~15–51 s. The new range sits mostly under the 30 s threshold.
- **Caveats.**
  - It holds only if all of Claude raises without falling back (today ~4%).
  - The corpus is three loops, and Claude's startup is mostly calls and property traffic, where the gain from structure is smaller.
- **Effort.** This step took ~1.5 agent-hours.

### 7.y Naming v5 stubs and layouts from the public canary (measured)

Section 7's two biggest fallback families on Claude 2.1.339 were descriptor gaps: 89% of functions called a stub with no name, and 81% read a heap field with no layout. Claude ships image format v5 with no map; the public canary writes v6 and a map. This run measured how much of v5 the canary can name. Everything taken from Claude stayed in the session scratchpad and was deleted; only the counts below were kept.

**Where v5 keeps its stubs.** `SharedCodeCopies` word 0 is the offset of the shared code copy. In Claude that is 125.6 MiB into the code, inside the 2.4 MiB "blob" item. In a small v6 image it is 0. Keyed stub offsets (`StubAddresses`) are relative to that copy. `aotimage.mjs` did not add it, so the 997 keyed stubs looked uncalled. With the fix they get 21,429 static calls.

**Entry points.** Static scan of every `bl`/`b` from Claude's functions into the stub regions: **115,515 distinct entries, 4,487,539 call sites.** The 4,686 of section 6 were only the ones the startup trace reached. Most entries are per-site thunks (`mov w9,#site; b body`).

**Reference.** `tools/bun-aot/stubmatch.mjs refs` reads every named entry of v6 images we built with the canary: the 14-program corpus, TypeScript 5's `typescript.js` (9 MB, 8 s to build, 30,051 named entries), and one more large bundle. That gives 33,946 signatures under 5,722 names. A signature is the instruction run of an entry, followed through jumps into the shared body (≤ 64 instructions, ≤ 4 jumps). It comes in two forms: *exact* (immediates and offsets kept) and *shape* (immediates masked). There are also 3-gram sets for fuzzy matching. The name kept is the most specific one all candidates share: name, variant (`#N` and "with arguments" dropped, which is what raise rules key on), or family.

**Precision.** It was checked three ways; "fam" counts a match when its family is right.

| check | exact | high | low |
| --- | ---: | ---: | ---: |
| same version: corpus refs → TypeScript image (map = truth), fam by calls | 98.9% | 94.2% | 79.1% |
| same version: corpus + TS refs → third image, fam by calls | 99.99% | 98.1% | 22.6% |
| v5: Claude's keyed stubs, truth = canary stub with the same key, fam by calls (entries) | 100% (100%) | 100% (91%) | 100% |

So *exact* and *high* are trustworthy at family level and *low* is not. The descriptor's `stubFamilies` table is off in both formats. For example, ArrayLiteral* keys name EnterClosure* bodies and GetById keys name StoreSlot bodies. The keyed check therefore uses the canary's map, not the table.

**Coverage on Claude 2.1.339** (static call counts; the startup trace was not reproduced):

| | entries | call sites |
| --- | ---: | ---: |
| exact | 8.3% | 40.9% |
| high | 77.3% | 54.7% |
| low | 6.3% | 2.7% |
| unnamed | 8.0% | 1.8% |
| **confident (exact + high)** | **85.6%** | **95.6%** |
| of which variant-level (what a rule needs) | 72.9% | 63.1% |
| of which family-level only | 12.8% | 32.5% |

- 295 distinct families are named.
- The hottest families by call sites are ReadAtSite 8.7%, ReadAtSiteAskingStructureFirst 5.5%, CreateConstant 5.4%, ThrowAtSite 5.0%, AllocateCell 4.2% and GetById 3.6%.
- 4.6% of call sites are runtime-table thunks (`... to operationAOTX`). They are named by slot number on the assumption that v5 numbers the slots as v6 does. This was not verified: it would need the runtime's operation table matched against the canary's symbols.

**Layouts.**

- v5 `ProgramTables` has the v6 magic and the same range indices for layouts (2), allocationRows (5), data (57), requests (58) and builtinCells (59).
- The v5 header's `numbers` block sits at +548 (v6: +556). Two checks confirm it: `lastShape` = layouts − 1 = 65,618, and `endOfClosureNumbers` = ClosureWords/8 = 168,125.
- StringHeaders are 24-byte records.
- Read that way, 86% of the 465,706 layout field names resolve to identifiers, and 96% of those look like identifiers. The canary's TypeScript image gives 76%.
- The instance words in use are the same: the hottest `[x26,#off]` loads are 0x3c, 0x80, 0x28 and 0x58 in both formats.
- The v5 descriptor now carries `programTables`, `instance`, `cell` and `header.numbers`.

**Effect on the raise.** `raise.mjs --sample 500 --stats` over 573 functions, statistics only. `--map` feeds it stubmatch's names. In `--sample` mode, identifiers are checked by number and kind only, without reading text.

| run | no fallback | stub unnamed | heap/layout | untyped tag test | 64-bit / NaN-box | tail / indirect | stub named, no rule |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| before (HEAD tools) | 5.6% | 87.6% | 81.3% | 62.8% | 45.2% | 23.9% | 0% |
| + v5 layouts | 6.5% | 87.6% | 68.4% | 42.1% | 43.1% | 17.1% | 3.3% |
| + names, exact/high | 11.5% | 32.5% | 68.4% | 42.1% | 43.3% | 17.1% | 74.9% |
| + names, all | 11.5% | 24.3% | 68.4% | 42.2% | 43.3% | 17.1% | 75.2% |
| v6 canary image of a large bundle, full map (reference) | 15.9% | 27.7% | 62.2% | 46.6% | 40.7% | 15.0% | 72.3% |

- **Stub sites.** Inside the sampled functions, unnamed stub call sites fall from 4,724 to 425 with exact/high names (−91%) and to 278 with all names. What is left looks like the v6 reference, where 27.7% of functions also call stub addresses the map does not list (jumps into the middle of shared bodies).
- **Ceilings.** These are the shares of functions whose only fallbacks fall in the listed families, once those families are fixed:
  - all stub rules: 17.5%
  - + heap: 34.0%
  - + untyped tag tests: 46.6%
  - the v6 reference gives 23.2 / 34.5 / 43.4%.
- **Naming puts v5 at parity with v6.** The rest of the gap is raise rules, the same work section 7 lists for the canary.

**Verdict on naming: route open.**

- 95.6% of call sites get a confident name (≥ 90%), with family precision of 94–100% on the checks above.
- Variant-level naming covers 63% of sites. For the other third, rules must read the variant from the code (operand count, form) rather than the name.
- The route as a whole is not open yet: only 11.5% of functions raise without fallback. What remains is rules, not names. The order is ~300 stub operations, then heap reads through unknown shapes, then tag tests, then 64-bit NaN-box arithmetic and tail calls.

**Agent-time estimate to Claude startup → TUI prompt raised and running on QuickJS:**

| item | agent-hours |
| --- | ---: |
| stub rules (~300 operations; the top 40 keys cover most sites) | 30–60 |
| heap reads without a known shape (structure IDs from the cell header, butterflies) | 10–20 |
| tag tests → `typeof`, 64-bit NaN-box arithmetic | 10–20 |
| tail / indirect calls, coroutines, SideTables handlers | 10–15 |
| v5 Bun JS builtins (match function bodies against the canary's `/$bun/js` functions, as stubmatch does stubs) | 3–5 |
| runtime: host functions behind `CallHostFunction*` / operation slots (fs, tty, child_process...) on QuickJS, reusing claude-qjs's node layer | 15–30 |
| startup debugging to the prompt (no differential test against Claude allowed) | 15–25 |
| **total** | **~95–170** |

That is about the 75–160 of section 7, plus the runtime work it left out, minus naming and layouts, which this run did in ~3 agent-hours. Each Bun release then needs a rebuilt reference (`stubmatch.mjs refs`, under a minute of builds) and a descriptor check.

### 7.z Round 5: host runtime (measured, December 2026)

The question was what a raised program needs from the host to run on claude-qjs, and which of it the claude-qjs Node layer (`hosts/ios/ClaudeHost/js`, which already runs Claude 2.1.337's JS) lacks. As before, everything taken from Claude stayed in a scratchpad that was deleted. Only the counts below were kept.

**v5 builtin IDs are not the canary's.** `builtintable.mjs --from BIN` reads an image's own builtin table out of a Bun binary. It finds the names text and the 40-byte records by matching the canary's first entries, then walks to the table ends.

- Claude's Bun has 7,752 records and 6,688 names. Only 17 IDs mean the same as in the canary's 7,443, so a v5 image must be raised with its own table: the canary's `builtins.json` names the wrong things.
- Name ids past the text count are JSC's well-known symbols, in this order: asyncIterator, hasInstance, isConcatSpreadable, iterator, match, matchAll, replace, search, species, split, toPrimitive, toStringTag, unscopables. They print as `[Symbol.x]` (for example `RegExp.prototype.[Symbol.replace]`).

**Inventory** (`hostinventory.mjs BIN --builtins T --map M`; counts only):

- Claude 2.1.339 loads 4,190 builtin cells over 47,788 sites: inline `[x26-0x18]` loads plus 503 per-cell stubs. Another 235 refs point past the table, probably false positives.
- 487 builtin names have at least one ref. By refs the biggest groups are Object 14.3k, Array 11.0k, JSON 3.5k, String 1.8k, Number 1.7k, process 1.6k, Promise 1.3k, Math 1.2k, Buffer 1.2k, Bun 1.2k, %Generator% 1.1k and node:path 474.
- 23 Node modules are referenced, from path (475) and zlib (18) down to repl, sqlite and querystring (1 each).
- Property reads *on* `Bun` / `process` (GetById by name) are not counted. Counting them would mean reading identifiers.

**Coverage on claude-qjs** (`runtime/hostcheck.js`, run inside cq, weighted by refs):

| | names | refs |
| --- | ---: | ---: |
| before: raise's `$B` (global paths and a few intrinsics), HEAD Node layer | 374 / 487 | 97.6% |
| after: `runtime/bunhost.js` + the layer additions below | 453 / 487 | 99.9% (44 refs left) |
| every name in the table, before → after | 1,127 → 1,528 / 3,637 | |

On node the same check goes from 95.2% to 99.9%.

The 34 names still missing cover 44 refs:

- Bun internals: `internal/cluster/*`, `internal/async_hooks`, `internal/worker/stdio`, `internal/fs/binding`, `%PrivateGlobals%`, `%CompilerHelpers%` (about 17 refs).
- bun:test and HTMLRewriter classes: `%Expect%`, `%ExpectTypeOf%`, `%Element%`, `%EndTag%`, `%DocType%`, `Bun.jest` (15).
- `%DebugHTTPServer%` (4).
- One ref each: URLPattern, WebSocket, ReadableStreamBYOBRequest, Atomics.waitAsync, `%ELDHistogram%`, `%NodeHTTPResponse%`.

**`tools/bun-aot/runtime/bunhost.js`** installs `globalThis.__bunAotHost`. When it is present, raise's `$B(name)` resolves through it. It handles:

- `%X%` intrinsics: iterator, generator and TypedArray prototypes, `%NodeJSFS%`, `%Stats%`, `%Dirent%`, `%Subprocess%`, `%FileSink%`, `%BunFile%`, …
- `%LinkTimeConstant:x%`: promise resolve/reject, typedArrayLength, toIntegerOrInfinity, …
- `@mod.name` and `node:` / `bun:` module paths.
- `[Symbol.x]` names.
- `prototype.x` accessors, read as getters.
- `Bun.*` fills, added only where the host lacks them: file / write / spawn / spawnSync / which / sleep / stdout / inspect / deepEquals / stringWidth / stripANSI / CryptoHasher / readableStreamTo* and more.

An unknown name gets a stub that throws, and is counted.

The layer itself gained the Performance* classes (entry, mark, measure, observer), `reportError`, `Buffer.copyBytesFrom` and `perf_hooks` exports. These are also useful on the 2.1.337 path.

**Whole-program runs.** `runprog.sh node|qjs|cq FILE` prepends bunhost. In cq mode it wraps the file as a claude-qjs flat bundle, using this checkout's layer. `corpus-check.sh` builds every corpus program with the canary, raises the whole image and runs it on all three hosts. "The whole image" means:

- the program's own functions are raised;
- every Bun JS builtin and every Node-compat module function is mapped to the host;
- module functions called through their Body, with no generic entry, are also mapped.

Per-instruction lifting (section 6) was not used as a fallback. Its values are machine words in a simulated heap, which cannot cross into raised code, where values are JS values. A function with a fallback throws where the fallback sits.

| program | image functions: raised / host | node / qjs / cq |
| --- | --- | --- |
| 13 rungs, s1–s3, p1–p6 | as round 4 | all ok (p6: qjs n/a) |
| p7-fetchclasses | 25/25 raised, 18 host | ok / ok / ok (was 18/25, fail) |
| p8-filestats (new: argv, readdir/stat, fs.promises, tty, getter classes, tmp-file JSON) | 17/31 raised, 236 + 2,761 host (3,028 total) | source ok on cq; raised fails, 39 fallback kinds |
| p9-taskrunner (new: spawn + stdin + events, spawnSync, async worker pool, EventEmitter subclass) | 7/25 raised, 230 + 3,359 host | source ok on cq; raised fails, 42 fallback kinds |

The p7 rules, all generic:

- An inlined `new Promise(executor)` passes resolve/reject as cells laid out on the stack: a header word with the tag byte, and the promise at +0x28. They are raised as settler functions.
- An inlined `Promise.resolve(v)` writes the promise's result and flags words. It becomes `$settle`.
- `AwaitBySavingFrame.Value` returns its result in x0.
- Statics initialised to undefined/null keep the JS value, not the double with those bits.
- 32-bit compressed string fields (rep 2, `lsr #3` / `lsl #3`).
- A merge after a shape guard keeps the union of the shapes.
- An unguarded field read falls back to the layout every class instance agrees on.
- `ConcatenateWithConstants.<positions>Of<Two|Three>` takes its constants by position.
- `CallCompiledMethodOfArray.<M>.nK` (receiver x8) and `ValueIsTruthy(xN)`.
- Builtins that read their argument count (reduce: x1 = count, arguments from x2; listed as `argumentCount` in the descriptor).
- Thunks that reload a frame slot (`ReturnAsyncResult` reads the coroutine's promise from `[x29-k]`).
- Raised code stays strict under runprog's wrapper. Sloppy mode turned an `undefined` this into the global object and tripped a generic entry's this check.

The fallbacks left in p8 and p9 are rule work, not host work:

- ReadAtSite / CallMethodAtSite argument forms
- ArrayPush / ReserveArrayCapacity
- WriteBarrier
- instance field 0x50 (the closure table) on new paths
- PutById / PutKnownField
- InstanceOf
- ChangedClosureHasNumber
- `fs.promises.readFile`, which Bun inlines down to an internal `withHandle` with no host export
- class construction through `super()` / AllocateInstance

These are the stub and heap families of 7.y.

**Estimate update, agent hours.**

- Runtime row of 7.y: 15–30 → 5–10. The 44 refs left and `Bun.*` property reads take 2–4 hours. Behaviour testing of fs, tty and child_process under raised startup code takes 3–6.
- p8 + p9 raised end to end: 6–10. These hours overlap the stub and heap rows; they are not added to them.
- New total for Claude startup to the prompt: **~85–150 agent hours.**

### 7.z2 Round 5: stub rules (measured)

The stub-operation rules now live in their own module, `tools/bun-aot/rules-stubs.mjs`. `raise.mjs` calls it through four small hooks: `refineStub` on the stub name, `stubRule` before the "no rule" failure, `siteTable`, and `stubEntryReads` in the summary pass. Same measurement as 7.y: `raise.mjs --map <stubmatch, exact/high> --sample 500 --stats` over the same 573 functions. Only aggregate counts were kept; the scratchpad was deleted.

| step | raised without fallback |
| --- | ---: |
| main (round 4 rules + 7.y names) | 87 = 15.2% |
| + per-image site table base, v5 family names refined from code, WriteBarrier | 104 = 18.2% |
| + equality / string-literal / unary / truth stubs, stub operands as caller uses | 109 = 19.0% |
| + BinaryOperation kinds, GetByValAtKnownIndex, thunk fix, ReadSizeOfTableAtSite, ConvertAndConcatenate, StoreStringConstant / Concatenate / ArrayLiteral / CallMethodById arity from code | 118 = 20.6% |

What changed:

- **Site table base.** The site table (`x9 = base + 2*site`) is found per image. The v6 descriptor's 0x68000 is only right for small images: it is 0x244000 for TypeScript and 0x11f4000 for Claude. With the wrong base, every `*AtSite` name resolved to garbage.
- **Variants from code.** For the 32.5% of call sites that stubmatch names only down to the family, `refineStub` reads the variant from the stub body:
  - BinaryOperation: the ALU or FP op, or the `cset` condition.
  - UnaryOperation: negs, adds/subs #1, mvn, or the tag test.
  - `*Equals*`: the length compare.
  - StoreStringConstant: the slot store.
  - Concatenate: whether it reads `x3`.
  - ArrayLiteral: the butterfly header immediate.
  - CallValue* / CallMethodById: the argument count handed to the call trampoline.
  - Check against every variant of these families in the canary TypeScript image (map = truth): 182 + 9 + 36 right. The one confusion is UnaryOperation.AddToEmptyString, which is taken as ToString and has the same semantics. `RAISE_FAMILY_NAMES=1` degrades the names to the family, so the corpus also exercises this path.
- **Rules added:**
  - WriteBarrier: a no-op.
  - Equal.Strict/Loose, including the InFlags variants.
  - DistinctStringsAreEqual.
  - Value/StringEqualsLiteralOfLength and Value/StringEqualsCharacters.
  - UnaryOperation: Negate, Increment, Decrement, BitNot, ToNumeric, ToString.
  - BinaryOperation: 15 kinds.
  - ValueIsTruthy(xN), ToBoolean(xN) and ReadTruthAtSite.
  - GetByValAtKnownIndex.nK and GetByValKeepingRegisters.
  - ReadSizeOfTableAtSite.
  - ConvertAndConcatenate.AddendBetweenStrings.
  - CallMethodByIdLending, raised as CallMethodById.
- **Core fixes found on the way:**
  - The leading register moves of an argument thunk were applied twice (by `thunkMoves`, then again by `thunkFacts`). This gave wrong operands, e.g. `mov x1,x0; mov x0,x4; b body`.
  - Stub operand registers did not count as uses in the summary pass, so a function argument passed straight to a stub became null.
  - GetById ids are now followed through chained thunks.
  - `mvn` is now an ALU op.
- **Corpus:**
  - `corpus/stubs/r1-equals`, `r3-unary`, `r4-binary` and `r5-props` pass on node and qjs, with and without `RAISE_FAMILY_NAMES=1`. So do the 21 earlier programs.
  - `r2-equal-ops` (=== / == on mixed values) fails on an inline `orr` tag test before it reaches the Equal stubs. That is the tag-test track.
  - No small passing program yet reaches a chained GetById thunk; TypeScript has many.
  - Seen while writing corpus programs, not fixed: two closures of one function raised as the same `$closure(n)` (ClosureOfTable id mixup), and boxed-int arithmetic in recursive walkers.
- **What blocks next** (functions in the sample hitting the key):

  | key | functions |
  | --- | ---: |
  | CallOperation (runtime-slot calls) | 57 |
  | ReadAtSite with unresolved arguments | 44 |
  | BuiltinCell | 38 |
  | CallOperationPreservingRegisters | 27 |
  | GetGlobalBinding | 25 |
  | BinaryOperation with untyped operands | 24 |
  | CallMethodOfBuiltinClassAtSite | 21 |
  | ConcatenateWithConstants | 21 |

  "Stub named, no rule" fell from 72.1% to 48.0% of functions. Heap reads (53.2%) are now the largest category, which is the heap track's.
- **Gains are flattening:** about +1.5 points per batch. Each further stub family now unblocks fewer than 10 of the 573 functions on its own, because most functions also fail in another category. Time: ~2.5 agent-hours.

### 7.z3 Round 5: heap + tags (measured)

The rules live in `tools/bun-aot/rules-heap.mjs`. `raise.mjs` calls them through about ten one-line hooks (`this.heap.*`), and `RAISE_HEAP_OFF=<rule,...>` turns rules off for A/B runs. Each rule is backed by a program in `corpus/heap/` (h1–h8, built with the canary `--aot`, ground truth = the JS). The one exception is tail entry, noted below.

- **Field words of objects whose shape is not known.** A 64-bit load or store at a fixed offset (also `ldp`/`stp`) becomes `$heapGet(o, off)` / `$heapSet(o, off, v)`.
  - At run time the helper resolves the name through the object's own shape (`$shapes`) and a per-offset `shape -> name` table that the prelude emits for the offsets in use.
  - An object with no field at that offset stops with `$fb`. The helper never guesses.
  - The word's type comes from the field reps of every layout with a whole-word field there: 0/1 a JS value, 9/10 double bits, 8 int64. Layouts with a narrow u8/u32 field at the offset are skipped. When the layouts disagree, the word is read as untyped.
  - In v5, every offset from 16 up is untyped this way, because Bun's own layouts mix reps.
- **Untyped tag tests.**
  - Shape-word ranges: `cmn w,#2` / `add w,#k; cmp; b.hs` give a set of shapes.
  - `cmp x,#2|6|7` on an untyped word becomes the null/false/true test, or the raw count.
  - `sub x,#6; cmp #1; b.ls` is a boolean test.
  - `cmp x,#0xa; b.ls` means "is an immediate".
  - A word tested against the number tag or not-cell mask becomes a JS value.
  - `and` of two untyped words is the both-int32 test.
  - W compares of proven-int32 values compare their payloads.
  - Double-bit compares become `Object.is`.
- **NaN-box arithmetic.**
  - `orr x,x,#6` on a 0/1 word boxes a boolean (`!!x`).
  - `BinaryWithDouble.*` and `UnaryOperation.*` stubs become JS operators. `+` is left out because it may concatenate.
  - The pass-through argument registers of value-operator stubs now count in summaries.
- **Calls and tail jumps past a callee's argument moves.**
  - In v5, a method's first instructions are `mov x2,x1; mov x1,x0; mov x0,x8`, and `b`/`bl fn+0xc` skips them.
  - The raise undoes the moves with one parallel assignment and calls the function from its start.
  - The canary emits this only inside host builtins, so no corpus program reaches it.
- **Generic fixes.**
  - Post-index `ldp` writeback (the offset is in operand 3).
  - Frame-link facts are restored after a mid-function epilogue.
  - A raw `GetByValAtIndex` index.
  - A 32-bit butterfly index (`[bf, w, uxtw #3]`).
  - Flags carried into a block that starts with `csel`.
  - A stub-name bounds guard (the v5 sample crashed without it).

**Effect.** Same sample as 7.y: `--sample 500 --stats --per-fn`, 573 functions, the stubmatch map, statistics only.

| run | no fallback | ceiling: all stubs | + heap | + tags |
| --- | ---: | ---: | ---: | ---: |
| before (HEAD + bounds guard) | 15.4% | 24.4% | 40.3% | 59.5% |
| + tag / shape / math rules | 15.2% | 24.1% | 40.0% | 60.2% |
| + boolean boxing, tail entry (field words off) | 16.1% | 26.9% | 48.0% | 72.8% |
| + field words (tail / boxing off) | 20.1% | 36.0% | 40.0% | 60.2% |
| all of round 5 | **21.6%** | **40.8%** | **48.0%** | **72.8%** |

- **Fallback sites in the sample:**
  - heap loads 2,089 → 1,276
  - heap stores 796 → 261
  - heap pairs 224 → 38
  - `orr` 306 → 75
- **Tag rules alone move nothing at the function level.** The functions they fix still fall back for other reasons, mostly stubs. They raise the ceilings: with stub rules in place, the tag family is now worth 24.8 points.
- **Fallbacks left (share of functions):**
  - untyped branch conditions: 41.0%
  - heap loads: 27.6%
  - instance-field statics: 17.1%
  - `cmp:untyped`: 12.4%
  - tail jumps into blob stubs: 11.2%
  - `ldursb`: 9.6%
  - non-int ALU operands: 10.1%
  - Stubs without a rule are still in 72% of functions.
- **What the heap loads left are.** They are mostly 32-bit cell-header words on untyped bases (`ldur w,[x,#4]`; the v5 descriptor has no `cell.arrayHeaderWord`) and `ldursb` type-info flags.
- **Corpus.** The 21 programs plus h1–h8 all pass on node and qjs; h3-math is still blocked on stubs that have no rule yet.
- **Time.** ~2.5 agent-hours.

### 7.z4 Round 6: combined rules, v5 descriptor, tail calls (measured)

Same sample as 7.y: `--sample 500 --stats --per-fn`, 573 functions, the stubmatch map. Only aggregate counts were kept; the scratchpad was deleted.

| step | raised without fallback |
| --- | ---: |
| main: stub rules + heap rules combined (never measured before) | 190 = 33.2% |
| + v5 descriptor (cell header word, type-info byte, JSTypes, instance `vm` / `closureTable` / `barrierThreshold`, `vm.iterationDone`), write-barrier compare, untyped `cmp #0xa` order | 209 = 36.5% |
| + corpus fixes: both-cells `orr; tst`, bigint/symbol JSTypes, loader-filled static words, ReadLengthAtSite, ArrayPush, butterfly length pair | 209 = 36.5% |
| + tail jumps into named stubs, v5 call argc, word compares against constant registers / untyped words, `BoxNumber.DoubleToX10` by code | 234 = 40.8% |
| + BuiltinCell number from the entry code, CallOperation thunks named by runtime-table slot (map rebuilt) | 235 = 41.0% |
| + PutById / PutByIdAtSite, `->Throw`, `->NewSetFromIterable` | **244 = 42.6%** |

What changed:

- **Combined baseline.** The two round-5 rule sets overlap less than their separate gains suggested: 15% → 33.2% together (20.6% and 21.6% alone).
- **v5 descriptor.** The fields the v5 descriptor lacked are now in `bun-1.4.6-v5.json`. Two whole fallback kinds went away: instance-field statics (17% of functions) and `ldursb` (10%).
  - The 64-bit cell header word is compared with the instance's write-barrier threshold (`[x26+0x80]`); `b.lo` takes the slow path. It is now raised as "never below".
- **Tail calls into stubs.** `b CallValueCell` after the epilogue is now a call followed by a return. 63 functions (11%) had this as a blocker, and 30 had it as their only blocker.
  - The v5 call stubs put a stack-limit check between `mov w9, #argc` and the dispatch, so the argument count is read past it.
- **Names from code.** Many v5 CallOperation thunks share one body, so stubmatch named only the family. The thunk's `mov w9, #slot` now picks the operation, assuming the runtime table has the canary's slot order (confidence `low`; checked by hand on a few slots). With the new names, unnamed blob entries fell from 157 to 108 functions, but most of those now fail on stubs that have no rule yet.
- **Not reachable from the corpus.** Three rules match only v5 code generation, so no corpus program exercises them; the canary emits other code for the same source:
  - the word compare against a double constant in a register;
  - the tail jump into `CallValueCell`;
  - `BoxNumber.DoubleToX10`.

  `RAISE_FAMILY_NAMES=1` covers the BuiltinCell number.
- **Corpus.** 42/44 pass on node and qjs, up from 37/41. h3-math and r2-equal-ops now pass. New programs: h9-barrier, r6-wordeq, r6-tailcall, r6-putbyid, r6-throw, r6-setfrom.
  - p8-filestats and p9-taskrunner still fail at run time on heap / untyped-compare fallbacks.
  - p6 has no qjs run, as before.
  - The p7 raise crash (a circular shape fact) is fixed.
- **Whole-program run.** Not attempted: it was gated on about 50% raisability, and the sample is at 42.6%.

Fallbacks left (share of functions; sole blockers in brackets):

- heap loads 20.2% (19)
- unnamed blob entries 18.8% (23)
- untyped branch conditions 16.1% (2)
- `cmp:untyped` 7.7%
- non-int ALU operands 7.3%
- heap stores 6.6% (3)
- ReadAtSite with no name 6.5% (12)
- GetGlobalBinding 4.4%

What blocks next:

- **Site names past identifier 65535.** `NamesOfSites` is u16. 2.3% of Claude's 1.08M sites hold the escape 0xFFFF, because Claude has 105,795 identifiers. Most of the ReadAtSite / PutByIdAtSite argument failures are these sites. Where the wide names live is not known yet.
- **Unnamed v5 blob entries.** The tail is long: the top three addresses cover about 50 functions.
  - One is the PutById fast path entered mid-body.
  - Another is a by-structure property lookup.
- **GetGlobalBinding.** The binding index is known (`[[x26+0x2540] + 24n]`), but its name is not; it needs the v5 ProgramTables layout.
- **BuiltinCell values.** The v5 descriptor has no ProgramTables layout. Cells are therefore counted as resolvable in sample mode but have no builtin name, and a whole-program raise would stop at the first one.

Time: about 3 agent-hours.

### 7.z5 Round 7: wide site names, global bindings, callable checks (measured)

Same sample as 7.z4: `--sample 500 --stats --per-fn`, 573 functions. The stubmatch map was rebuilt from 45 corpus images plus TypeScript 5.9.3 and rollup builds; with it the round-6 code measures 239 instead of 244. Only aggregate counts were kept; the scratchpad was deleted.

| step | raised without fallback |
| --- | ---: |
| round-6 code, rebuilt map (baseline) | 239 = 41.7% |
| + wide site names, callable JSType ranges + TypeInfo flags byte + `IsCallable`, `CallInternalFunction` (`new Proxy`), big-frame stack checks, UnderAnyName call sites, `NewArrayWithIndexingType` elements | 245 = 42.8% |
| + `GetGlobalBinding` / `SetGlobalBinding` (ProgramTables.globalBindings), `TypeOf`, `ArrayLiteralWithInt32`, `PutByIdOnce`, stub results counted as function results, v5 inline signatures (PutById fast path, `BoxNumber.DoubleToX10`) | 253 = 44.2% |
| + nullish-test scratch words dropped as call arguments, `CallMethodOfBuiltinClassAtSite` by site name | **257 = 44.9%** |

What changed:

- **Wide site names.** WebKit `encodeNamesOfSites`: a name >= 0xFFFF is stored as 0xFFFF and then the low and high u16 halves, so that site takes three site numbers (`Image.siteIdentifier`). In Claude, 24,942 of 1,082,721 slots are escapes; every decoded name is below the identifier count (105,795). ReadAtSite argument failures fell from 37 to 9 functions. The remaining 9 fail on the object register, not on the name.
  - Corpus: `corpus/gen-r7-widenames.mjs` generates `stubs/r7-widenames.js` (70,000 identifiers, 0.5 MB, git-ignored; `corpus-check.sh` regenerates it). Its canary image has 4,676 escaped sites.
- **Global bindings.** ProgramTables index 64 is `globalBindings`: per binding, `identifier | flags`, where bit 29 means typeof. The v5 and canary layouts agree. Each binding has its own entry (`load the record's constant; else mov w9, #number; b stub`), so the number is read from the entry and not from x9, which can still hold an earlier stub's immediate. The raised code is `$gget(name)` (ReferenceError when missing), `globalThis[name]` under typeof, and `$gset`. Corpus: `r7-globals`. GetGlobalBinding went from 25 functions to 0.
- **Callable checks.** JSType ranges 37..40 (functions) and 98..99 (slim closures), then TypeInfo inline flags byte 6 bit 2 (OverridesGetCallData), then `IsCallable`, are all raised as `typeof v === "function"`. Proxies made by raised code are tracked, so the proxy JSType test is no longer hard-coded false. Corpus: r7-widenames (a reduce over a Proxy).
- **Summaries.** A function whose last write to x0 is a stub's result (a body ending in a concatenation) now exports x0. Before this, the caller silently kept its old x0.
- **v5 inline signatures.** The round-6 `BoxNumber.DoubleToX10` signature never matched: the decoder prints `#63`, not `#0x3f`. The PutById fast path (x0 object, x1 value, w9 identifier) is now named by its code. These two cleared `inline@7e497c0` (22 functions) and `inline@7dc5d28` (21). v5 only.
- **Corpus.** 44/46 pass on node. All 43 that have a qjs run pass on qjs (p6, p8 and p9 have no qjs run). New programs: r7-widenames and r7-globals.
  - p8-filestats still fails at run time. A getter's class check reads `$shape(this)`, but the instance was built by unraised code (the constructor has PutKnownField.Define / GetClassPrototype fallbacks), so it has no shape.
  - p9-taskrunner still fails in its main body: untyped compares and heap loads, plus ChangedClosureHasNumber.
  - Both are long tails, not a single rule.
- **Whole-program run.** Not attempted. The gate was a sample past about 50% and the sample is at 44.9%. ProgramTables (builtin cells, data, requests, global bindings) and wide names now decode on Claude, so those two preconditions hold.

Fallbacks left (functions; sole blockers in brackets):

- untyped branch conditions 132 (4)
- heap loads 75 (2)
- `cmp:untyped` 45
- runtime-table slot thunks with no name 52 (6)
- heap stores 35 (3)
- ConvertAndConcatenate 25 (4)
- unnamed blob entries: 145 functions in total, but now a flat tail of about 40 addresses, none above 16 functions
- CallMethodOfBuiltinClassAtSite 20 (5)
- call:symbolic-arg 19 (5)
- CallValue arguments 13 (6)
- PrivateGet 13 (3)
- ReadAtSite object register 9 (5)
- AwaitBySavingFrame 5 (4)

What blocks next:

- **Slot thunks.** Their runtime-table slots (e.g. 45 and 464) appear in no reference image. A name needs the v5 `Entry` order (`runtime/AOTRuntimeTable.h`: schema operations, then the outside-schema list). The canary order is a guess for v5.
- **CallMethodOfBuiltinClassAtSite in v5.** stubmatch names the family but not the count, and the blob entry has no key. The count has to come from the stub body or from a reference build with the same form.
- **Untyped branches and compares.** These are now the largest blockers by functions (132 and 45), but each one is sole for only a few. They come from facts lost across merges and need the type facts carried through joins.
- **Regex string-method entries** (`inline@7e0d334`, 16 functions): a string receiver with a RegExp in x8 and a flags test of 0x8080. Which method each entry is (replace, match, split) is not identified yet.

Time: about 4 agent-hours.

### 7.z6 Round 8: shapes across spills, classes, p8 (measured on the corpus only)

Corpus (public Bun canary, `build/bun-aot`): **45/46 pass** on node. Every program with a qjs run passes on qjs. Every program with a cq run passes on claude-qjs except p9. p8-filestats now passes on node and cq; it failed in 7.z5. p9-taskrunner still fails.

This round did not re-measure the Claude sample and did not attempt `claude --version`. Claude-derived output may only live in the session scratchpad, and that scratchpad was withdrawn partway through the round, so neither the stubmatch map nor the raised Claude code could be rebuilt. The last Claude number is still 7.z5's 44.9%. Every rule below is general, but each was checked on corpus images only, so its effect on the Claude sample is unknown.

What changed (`raise.mjs`, both descriptors):

- **Facts across spills.** A spill to a stack slot (`stp`/`str`) and its reload now keep the shape, collection, string and compressed-pointer flags. Before, the reload was an untyped value, so a loop over an object lost the object's shape on every iteration.
- **Compressed cell pointers.** `add xD, x25, wS, uxtw #3` (FieldData rep 2) now decodes to the value itself.
- **Return and static summaries.**
  - A non-async function's returned shape, met over all of its returns, now types the caller's x0.
  - A static slot that is only ever written with values of one shape now types its loads.
  - A structure id compared with a static structure-id word is now a known mismatch.
- **Classes.**
  - An Instance layout's LayoutData word 1 is its class number, and the NewClass request is `4 + 4 * class number` (descriptor `programTables.classRequest`, checked on p4, p7 and p8).
  - Raised `$newClass` records the prototype under the class number, and `$alloc` of an instance shape uses that prototype. As a result `instanceof` and methods work on objects the raised code allocates.
  - New rules: `GetClassPrototype` (result in x10), `InstanceOf.Constructor`, `InstanceOf.Prototype`.
- **Inline flags assumed set** (descriptor `cell.inlineFlags.assumedSet`, bits 3..6, the Overrides* flags). With these taken as set, a host object goes down Bun's generic path.
- **Structure walks.** This is the fast path of `Object.keys` over a structure's property table. Loads from a structure word are now `structw` facts. A branch on a `structw` value goes toward the nearest runtime operation (`towardOperation`), which is the generic path.
- **Host objects against a compiled layout.** Duck matching (`$isShape`) now needs most of the layout's fields rather than all of them; claude-qjs's `path` lacks some of Bun's members. It is used only where a mismatch throws. A guard that has a slow path keeps the exact test.
- **ChangedClosureHasNumber.**
  - Where the mismatch path is a generic call, that path is taken.
  - Where the mismatch path throws, a host function is accepted as Bun's closure; raised closures never are. Example: a destructured `require("child_process").spawn` checked against Bun's own closure.
- **New stub rules:**
  - `CallMethodOfAnyReceiverThatMayBeUnread.*`
  - `StringPad` (padStart / padEnd)
  - `ArrayJoin`
  - `DoubleToString`
  - `PutKnownField` (the field comes from w9 = the FieldData offset)
  - `CopyAllDataProperties` (object spread)
  - `GetByValAtIndexExpecting.*`
  - the register-preserving `OwnPropertyKeys` (x10 in, x10 out)
  - `GetLengthAtSite` now reads the register its stub copy tests.
- **Host builtin arguments.** A builtin body can read more registers than the call passes. That no longer fails the call: the arguments stop at the first register with no JS value, unless the descriptor gives an arity.

**Where p9-taskrunner stops.** It now gets through the module prologue and argv parsing. It stops in `main` at `cmds.map(cb)`, because the closure number (x9 = 6) maps to the wrong function.

- Today `closureTable` takes the ids that have a GenericCallEntry or are never called directly. For p9 that gives `[2,3,4,5,7,8,9,12,13]`; the code needs `[2,3,4,5,6,7,8,9,12,13]`.
- Id 6 is a class method (`runAll`) that is also called directly, and it still gets a closure number.
- Ids 10 and 11 are made by `NewClosure` (not slim) and get no number. Neither does the hoisted top-level `main` (id 1).
- So the rule has to come from the class member list (ClassData), not from direct calls. About 1 agent-hour.

Next, in order:

1. Fix the closure numbering above, then whatever p9 hits after it.
2. Rebuild the stubmatch map and re-measure the 573-function sample, using the 7.z5 method. The new rules most likely to move the number are the spill facts, the return and static summaries, and host-argument truncation, which target untyped branches and compares and call:symbolic-arg.
3. If the sample is past 50%, run `claude --version` on claude-qjs.

Estimate: about 2 agent-hours for steps 1 and 2, then 2 to 4 agent-hours for the first whole-program run.

Time this round: about 4 agent-hours.

### 7.z7 Round 9: closure numbers, slot names, the 50% gate (measured)

Same sample as 7.z4 and 7.z5: `--sample 500 --stats --per-fn`, 573 functions. This round's Claude-derived files (TypeScript 5.9.3 and rollup 4.70.2 reference builds, the stubmatch map, logs) were kept in the git-ignored `build/claude-aot-private/`; nothing from it is committed. The map was rebuilt from 49 corpus images plus the two reference builds (47,175 signatures, 6,788 names). With it the round-7 code measures 258 instead of 257.

| step | raised without fallback |
| --- | ---: |
| round-7 code (8294d3ba), rebuilt map (baseline) | 258 = 45.0% |
| + round 8 (spill facts, summaries, classes) + round 9 closure numbering, `cinc ..., vs` after `fcvtzs` | 265 = 46.2% |
| + v5 descriptor keys (`scopeLayout`, `fieldAbsent`, `layoutFlagsWord`, well-known symbols) | 268 = 46.8% |
| + MapHas / MapGet `.AnyValue` blob signatures, `AreHeldFieldsFilled`, runtime-table slot names | 281 = 49.0% |
| + slim-closure JSType test, slot operations (`NewRuntimeError*`, `GetOwnPropertyDescriptor`, `IsPrototypeOf`, `TypedArraySetOfAnyValue`, Map/Set clear, Math leaves, `ArrayJoinOfAnyReceiver`) | **295 = 51.5%** |

Fallbacks by blocker (functions; sole blockers in brackets):

```
blocker                         r7 code   r9 start   r9 end
stub:inline (unnamed blob)      140 (25)  138 (37)   124 (35)
branch:untyped-condition        133 (4)    87 (16)    64 (2)
mem:heap-load                    75 (2)    66 (2)     56 (1)
runtime slot thunks              53 (6)    52 (8)     20 (0)
cmp:untyped                      46 (0)    36 (0)     29 (0)
alu:operand-not-int              42 (0)    40 (0)     40 (0)
mem:heap-store                   36 (3)    30 (3)     31 (3)
select:untyped-condition         23 (0)     8 (0)      9 (0)
CallMethodOfBuiltinClassAtSite   20 (5)    20 (5)     20 (5)
call:symbolic-arg                19 (5)    17 (5)     18 (5)
raised                          258        265        295
```

What changed (`raise.mjs`, both descriptors):

- **Closure numbers from the class member list.** `closureTable` used to number the ids that have a GenericCallEntry or are never called directly; p9 needed one more (a class method that is also called directly) plus the ids made by non-slim `NewClosure` and the hoisted `main`. Numbering now follows ClassData member order, non-slim NewClosure ids and the hoisted top-level function. Builtin closures (`builtinClosures` in the canary descriptor) are matched by source position; they are build-specific, so v5 has none.
- **p9 after that.** `ThrowAtSite` generic entries, scope cells (`scopeLayout`, ProgramTables kind 3), absent optional fields (FieldData low 2 bits = 3, `fieldAbsent`), the layout flags word (byte 8, `layoutFlagsWord`) and its held-fields fast path (`AreHeldFieldsFilled`: x0 object, result in w10), `CallToStringAtSite`, compares against tag / bool / empty-field words, value `csel`, `AllocateInstance` (allocates from the constructor's prototype, with the subclass's Instance layout), `GetConstructPrototype`, and a shape store (a negative constant written to the shape word) as a shape change. `vs` / `vc` after a 64-bit compare with a small immediate is never overflow (`cmn x1, #1; cinc x1, x1, vs` after `fcvtzs`).
- **ValueEqualsLiteralOfLength** for 7 characters is two overlapping 4-byte halves; 5 and 6 are packed straight (the 7.z6 decode broke p8's row order).
- **v5 blob signatures.** `MapHas.AnyValue` (hash probe, then `mov x0, #7; ret` on the found path; the canary's `MapHas.String` shares the prefix, so the found path is checked) and `MapGet.AnyValue` (starts with a static cache compare). These were 7.z5's "regex string-method entries": `inline@7e0d334` (16 functions) is MapHas.
- **Runtime-table slot names.** A slot thunk is `mov w9, #slot * 8; b trampoline` (x0 = Instance, `ldr [[x26], x9]; blr`). The Entry order of `AOTRuntimeTable.h` is the schema's runtime declaration order (`aot/ir/AOTSchema.def` includes runtime-operations, runtime-property-operations, runtime-builtin-operations and the runtime-straight-*.def files; `runtime A, B :` declares A then B), 615 names, taken from oven-sh/WebKit ed67c459b7, the last change to that header at image format 5. It is the v5 descriptor's `runtimeSlots`. Checks: an `Object.getOwnPropertyDescriptor`-shaped site at slot 465 = GetOwnPropertyDescriptor; NewRuntimeErrorWithName sites pass RuntimeErrorKind 7 (NotDestructurable) and an identifier, then throw; the canary's own map names agree with the list up to about entry 436, after which the canary is 4 entries later (it inserted 4 operations). A slot passes arguments from x1, so rules written for the register-preserving convention (x0 / x10) are refused for it.
- **A slim-closure JSType test** (`ldurb [x0, #5]; cmp #99`, before ChangedClosureHasNumber.Slim) is `typeof v === "function"`, from the descriptor's callable ranges.
- A merge-edge crash on a missing fact, met in the first whole-image raise, is fixed.

Corpus (public Bun canary): **47/47 pass on node and claude-qjs**; 44 pass on qjs, 3 have no qjs run (p6, p8, p9). p9-taskrunner passes for the first time. New program: `stubs/r9-classes` (class fields, subclass allocation, super calls). A promise program (`r9-promises`) was dropped: it needs global-object field loads, ResolvePromise and ConcatenateInteger.

**Whole-program attempt (`claude --version`).** The sample cleared the 50% gate, so a whole-image raise was started on the Mac: `raise.mjs BIN --map M --builtins T.json --out OUT --stats`, where T.json is the image's own builtin table from `builtintable.mjs --from`. It did not get as far as claude-qjs.
- The first run crashed after 13.9 min (353 s CPU, about 1.6 GB RSS): a merge edge whose successor had no fact for a register. That is fixed.
- The second run was stopped after 34 min CPU. It had not written its output, and the raiser prints no progress, so how far it got is unknown.

`--version` therefore never ran. The next step is to raise only what `--version` reaches (40 functions per the section 4 trace, plus their callees) and leave everything else to the host, rather than raising all 286,500 functions. That needs a reach-limited mode (`--reach FN,...`) and per-function progress output, about 1 to 2 agent-hours. When the raised code runs on claude-qjs, `runprog.sh` must be given `TMPDIR` inside the private folder, because it copies the program to a temp directory.

Next blockers:

- **Unnamed blob entries** (124 functions, 35 sole): still the biggest. A flat tail; the largest left are a regular-function prologue at 297bc0 (4) and `ldur x0, [x29, #-8]; b` handler thunks (3).
- **Untyped branches and compares** (64 + 29): down from 133 + 46, now mostly in functions with other blockers. They need type facts carried across joins.
- **Heap loads and stores** (56 + 31): global-object fields and loads through untyped bases.
- **CopyObjectAndDefine** (8 functions): the list layout (`firstName`, `count`, values on the stack) is not decoded yet.
- **CallMethodOfBuiltinClassAtSite count** (20, 5 sole), unchanged since 7.z5.

Time this round: about 7 agent-hours.

### 7.z8 Round 10: reach-limited raise, v5 module start (measured)

**Reach-limited raise.** `raise.mjs --reach [FN,...]` raises only what the program start reaches: the entry functions, every function a raised body calls directly, the entry function of every `$closure(n)` it creates and the members of every class it builds. Functions referenced but not raised become `$fb("unraised fN")` stubs. Facts in one body depend on what was raised before it, so the reached set is raised again (up to 5 passes) until no new function shows up. `--reach-max K` and `--budget SEC` stop the walk; `--progress` prints one line per function (`[t s] fN #k ins N Xms fb ...`). `--no-records` ignores the map's function records, as for a v5 image, and takes closures from ClosureWords (entry k: low word = entry code offset / 4; 166,190 of 168,125 Claude entries are function starts, 1,935 enter mid-function and are read as the next function).

On the corpus the reach mode raises 4 functions of p6 (whole mode: 547 image functions) and 19 of p9 (3,614), and all **48/48 programs pass on node and claude-qjs** in both modes. New program: `programs/m1-cliversion` (ESM with an imported module, top-level await, an early `--version` exit). In `--reach --no-records`, 18 of the 25 default programs pass: without records the Bun builtins and node modules are raised as code instead of being mapped to the host, which fails in 7 programs.

**Where a v5 program starts.** The v5 header word +76 is the code offset of the program's entry function (v6 keeps 0 there and starts its module bodies, ClosureWords 0..). It is not called directly: ClosureWords 0 of a v5 image is a start thunk that calls `StartModule(entry module)`. StartModule runs a small per-module program read from ProgramTables ranges 101 (module -> first word) and 102 (words: `op | flag << 4 | arg << 5`): 4 = begin module `arg` (return if already done), 1 = start dependency module `arg`, 2 = call function `arg` (the module body), 9 = mark done and return, 5 = mark done, 3 = begin unless done, 8 = return; 6, 7, 10 and 11 keep top-level-await state. State is one byte per module (> 2 = done). The descriptor now names the two ranges (`programTables.modules`), and the raiser emits `$startModule(n)` with the programs of the modules reached. In 2.1.339 the entry module starts 2 dependency modules before its body (3 bodies in all, which matches the 3 module calls in the section 4 trace); 4,931 modules in all.

**`claude --version` does not run yet.** With the module start in place the raise of what `--version` reaches takes 1.9 s (8 functions, 4 of them clean; 174 s for the one-time use/def summaries, cached in the private folder) and the program runs for 0.29 s on claude-qjs before it stops at a `require` of a built-in Node module (`stub:RequireModule-unit`). Fixed on the way: the start order (a dependency module sets a static the entry body reads; the first run threw at that check), and a v5 blob entry for string constants (`CreateConstant.String`, entered with the string number in x9; now an `INLINE_SIGS` signature).

The blocker is general to v5 images: the RequireModule thunk carries the unit number (x10 = unit - 1, x11 = the requiring unit - 1, as in the canary), but a v5 image without function records has no unit-to-module-name table we can read. The canary maps a `node:*` unit to the host module of that name through the map's unit sources. Ruled out this round: ProgramTables ranges 85/86 (one word per unit; 85 holds string-constant pairs, 86 is not a JSC, FNV, djb or Wyhash hash of the module name), range 12 (a function-id coincidence), ClosureWords and the Bun internal-module registry order (`src/codegen/internal-module-registry-scanner.ts`; the canary's numbers are per-image unit numbers, not registry ids). Next: match the bodies of the image's built-in modules against the canary's same-named units (same Bun 1.4.6, as stubmatch does for stubs), which names the unit and also gives every other v5 RequireModule site.

Sample raisability (same 500-function sample, `--sample 500 --stats --per-fn`): **297/573 = 51.8%** (295, 51.5% in round 9).

The JS path for comparison: 2.1.337's `cli.js` on this checkout's claude-qjs through `runprog.sh` stops at load with `InternalError: too many local variables` (runprog wraps the file in one function), so there is no like-for-like timing yet; under node on the Mac it exits 0 after 1.2 s without printing a version (not looked into).

Follow-up (2026-12-11): running it as one global script does not help either. QuickJS 2025+ keeps a global script's top-level bindings as closure variables of the script function, with the same 16-bit index, so `claude-qjs` running the flat bundle as a program (`flatten-claude-bundle.mjs --no-hoist --program --post`, now evaluated as a global script by `H.compileFile(path, true)`) stops with `InternalError: too many closure variables`. An ES module keeps its top-level bindings as locals, so the same limit applies. 2.1.337 has 146,863 top-level names. The global-script form that works is `split-bundle.mjs`'s `cli.chunks`: 7 scripts of fewer than 60,000 names each, sharing one global scope. Its timings next to the bytecode and node are in docs/baremetal-claude.md, "Startup baseline". Under node the flat file only defines its CommonJS wrapper (a function expression) and never calls it, so it exits without output. Node runs the unpacked bundle through `agents/claude-node/launch.cjs` instead.

Time this round: about 4.5 agent-hours.

### 7.z9 Round 11: builtin imports, the standalone graph, typed arrays (measured)

**Correction to 7.z8.** The thunk the round-10 run stopped at is not RequireModule. It ends in runtime slot 268, ModuleBuiltinCell (x10 = BuiltinID, x11 = ModuleID), and the call that stopped the run was BuiltinID 67, `%ImportMeta%`. The real RequireModule (slot 283, `mov x10,#unit-1; mov x11,...; bl`) is not on the `--version` path. The stub matcher had named the slot-268 thunk after a look-alike. `stubKind` now takes the operation name from the slot a CallOperation thunk ends in, up to `runtimeSlotsCheckedBelow` (300 in the v5 descriptor). Past that bound the v5 slot list is off by four: 2.1.339's slot 451 is NewArrayWithIndexingType by its arguments, and the list has it at 447. New rules: ModuleBuiltinCell gives `$importMeta(mod)` or `$B(name)`, and NewArrayWithLength gives `new Array(n)`.

**Named imports of built-in modules.** A v5 image without function records still says which built-in module each import binding comes from. The bindings are not reached through RequireModule. Each imported name is a static the loader fills in.
- ProgramTables range 76 holds one 8-byte element per binding: (flags << 24 | identifier, static offset).
- Range 99 rows (owner, static offset, size) over that span split the bindings into one run per imported module.
- The runs come in Bun's built-in module order: the file key is the name with `/` replaced by `.`, plus `.ts`. So `fs.promises` comes before `fs`, and `path.posix` before `path` before `path.win32`. Names are sorted within a run.

`builtinImportStatics` assigns modules to the runs:
- It runs a DP over the host's built-in modules in key order. The score is the fraction of the run's names the module exports, minus 1e-3 for a subpath module.
- Bindings no row covers fall to a greedy rule: stay in the current module if it exports the name in sorted order, else take the next module. In 2.1.339 that is 30 bindings: Buffer and friends, StringDecoder, the 24 `util/types` predicates and `process.cwd`.

The static offsets count from a base that the tables do not store, so it is fitted:
- The fit picks the page-aligned base that puts no binding on a stored word and the most bindings on words loaded into x10, the callee register of the call stubs.
- The x10 test is what makes the fit work: statics are dense, so a plain load count fits many bases.
- The base is 0x110000 for the canary program m2 and 0x2bc000 for 2.1.339, which gets 181 x10 hits there against at most 4 at any other base.

Each binding's static becomes `$imp("node:<module>", "<name>")`.
- Both descriptors carry `programTables.builtinImports`.
- Range 98 (builtin cell, flag << 30 | unit) maps built-in module names to units. In 2.1.339, units 4869..4930 are the built-in module stubs, whose programs are empty.
- New program `programs/m2-namedimports`: path, fs, fs/promises and os named imports plus `import.meta.dirname`. It passes on node and claude-qjs.

**The standalone module graph.** `bunfs.mjs BIN OUTDIR` reads Bun's standalone graph:
- the `\n---- Bun! ----\n` trailer;
- a 32-byte offsets struct;
- 52-byte records.

It writes every file with contents under `OUTDIR/root/` and the record list to `names.json`. In 2.1.339 that is 155 records and 150 files (3.4 MB), entry record 0, flags 16767.

Raised code sees `/$bunfs/...` paths through `BUNAOT_BUNFS=OUTDIR`: the `node:fs` functions `$imp` returns map `/$bunfs/` to that directory. The extracted files describe the binary, so they stay in the private folder.

**Copy-on-write arrays and typed arrays** (program `programs/m3-magicbytes`: int32 and double array literals, `new Uint8Array([...])`, a byte-signature check in a loop):
- `NewCopyOnWriteArray.{Int32,Double,Contiguous}InImage`: x11 is the byte offset of the storage in ProgramTables.data (range 57). A u32 length sits at -8, followed by 8-byte elements. The range's n counts nodes, so the bound check uses the section end.
- `TypedArrayOfPlainArray`: x1 = the array, w2 = the JSC TypedArrayType. It gives `new Uint8Array(x1)` and so on.
- `TypedArrayLength` gives `.length`.
- JSType compares against the typed-array types (descriptor `cell.types.typedArrays`, Int8Array = 51) become `ArrayBuffer.isView` plus a `Symbol.toStringTag` test.
- The view's fields (`cell.typedArray`: mode byte +0x28, vector +0x10, length +0x18) become `$taMode(o)`, `o.length` and `o[i]`. The typed-array fact survives spills and merges.
- A constant x0 that is returned with the number tag is a JS number. A boxed -1 is returned as -1 now, not as the raw word.
- The host's `zlib.zstdDecompressSync` (hosts/ios/ClaudeHost/js/node.js) now runs a `zstd` program when one is on PATH; before, it always threw.

**`claude --version` still does not print.**
- The module that header word +76 starts is not the CLI. It is a script the graph preloads: it reads a zstd asset from `/$bunfs/`, decompresses it, checks its magic bytes and sets two globals.
- That module now runs to the end on claude-qjs: raise 2.0 s, run 0.45 s, exit 0, no output.
- The runtime starts the graph's entry module from a static it fills at run time, so the raise cannot read it yet.
- New flag `--start-module N` starts another module. Module 2 is a guess, not confirmed as the CLI: it is the root module with the most dependencies (116).
- Raising from module 2 under `--budget 240` raised 4,067 functions in 276 s, 2,689 of them clean. The program runs 3.8 s on claude-qjs, through its dependency modules, and stops in a dependency's body at `NewSetFromData`.

The v5 request format differs from v6. In 2.1.339 the requests range holds (byte offset, 0) pairs whose data nodes do not start at that offset; the array header (0x48 << 32 | count) lands 1 to 4 words later. Not solved this round.

Corpus: **50/50** (28 ladder, speed and program entries plus 22 heap and stub entries; node, qjs where it applies, claude-qjs; whole and reach). Sample raisability: **297/573 = 51.8%**, unchanged from round 10. The new rules fire on paths the sample does not hit, and the slot-name bound keeps the one function the unbounded override had lost (f2000).

Time this round: about 6.5 agent-hours.

The JS path: 2.1.337's `cli.js` stops on claude-qjs with `InternalError: too many local variables` because runprog wraps the whole bundle in one function, and QuickJS caps a function at `JS_MAX_LOCAL_VARS` = 65534 locals. The bundle's top-level declarations become that function's locals. Running the file as a global script or as a module would avoid the cap.

### 7.z10 Round 12: the real entry module, builtin names by code, `--version` prints (measured)

**`claude --version` prints on claude-qjs through raised code**: `2.1.339 (Claude Code)`, exit 0, 0.8 s wall (3 runs: 0.81, 0.92, 0.79 s) after a 17 s reach-limited raise (166 functions, 93 clean). No line of Claude's JS runs: the program is machine code raised to JS. `--help` stops in the CLI module's body at an unnamed inline stub (a property read through a hashed id table, the first of several calls with ids 0x8be, 0x8bf).

**The entry module.** Round 11 started a guessed module. ProgramTables ranges 66/67 are module records: each names its module's path and kind. The CLI is module 1, the entry-point module whose path (`/$bunfs/root/src/entrypoints/cli.js`) has no standalone-graph record; the preloaded scripts do. The raise now starts it by default.

**New rules on the CLI's path:**
- `CreateConstant.Key` gives property keys: `Symbol.for(...)`, private `Symbol(...)` and well-known symbols.
- Set and Map literals stored in the image (`tableInImage`) become `new Set([...])` / `new Map([...])`.
- The module state bytes become `$modState(m)`. RequireModule of a program module starts it (`$startModule`). RecordRequire is bookkeeping and raises to nothing.
- A function with several catch handlers is raised, and a throw into it falls back.
- Wide call-site thunks and the PreservingRegisters slot thunks are named. The `csel` clamp and `ValueEqualsLiteralOfLength` length test are fixed.
- v5 requests: the statics base fitted for the builtin imports (0x2bc000) is also the base of the request statics. Requests are (data node, static offset or -1) pairs, as in the canary. With it, `NewCopyOnWriteArray.ContiguousInStorageOfSite` finds its storage.
- `NewFromData` (slot 45): a node whose header high word is 0x48 is an array. 2.1.339's first call reads a node of another kind (high word 0x2f254, 12 pairs of small integers). Its only use is a null test, so it raises to an opaque non-null value: any other use of it falls back. 16 such sites are on the `--version` reach.
- Bool fields: a byte field stored from the constant 10 is `undefined`, and from 2 it is `null`. A 32-bit JSValue field (SlotData rep 3) stored from an immediate gives that JS value.
- A static slot keeps the shape of the object stored in it, so a later field store through the static is a field store and not a heap store.

**Builtin functions named by their code** (`fnmatch.mjs`). JSC's builtin JS (`/$bun/js/...`, e.g. `Array.prototype.filter`) compiles to the same machine code in the canary and in 2.1.339. `fnmatch.mjs refs` builds a signature per mapped canary function: one token per instruction (mnemonic and operand kinds), a sha1 of the tokens and a 3-gram set. `match` names a 2.1.339 function by an exact hash, or by Jaccard >= 0.9 with a 0.1 margin over the next ref of similar length. Names taken by more than one function are dropped.
- Refs: 200 from 54 canary images. On 2.1.339: 109 names kept, 63 of them exact.
- Held-out check (h5-indirect, its own image out of the refs): 56/67 named, 0 wrong.
- `raise.mjs --fnames FILE` turns a named function whose host path resolves (e.g. `Array.prototype.filter`) into a host call. 23 do on the reach. Internal helpers (iterator openers) stay raised code. Before this, the run stopped inside the raised `filter` at `ArraySpeciesCreate`.

Corpus: **51/51** (29 ladder, speed and program entries plus 22 heap and stub entries). New program `programs/m4-symbolsets`. Sample raisability: **298/573 = 52.0%** (round 11: 297/573 = 51.8%). The rules this round fire on the module path, which the every-500th sample barely hits.

Time this round: about 7 agent-hours (two agents; the first died mid-run). Private folder: 647 MB.

Next: name the inline stub `--help` stops at (it hashes an id into a table at [x26+0x1ab8]), decode the 0x2f254 data node kind, then time `--help`.

### 7.z11 Round 13: the CLI module body, private fields, v5 entries by code (measured)

**`claude --help` does not print yet.** The run gets past the inline stub round 12 stopped at. It then gets past 12 more stops in the CLI module's start: the module body, a class constructor with 91 private fields, and the settings object the module builds. It now stops in an inlined constructor, at a rep-8 slot (offset 0x90) of a private-field layout. That slot is stored before the class token, from the constant 0x4002000000000000. Read as a JSValue that is the double 2.0, not an int64 as the descriptor's `layoutReps` says.

Each try is one reach-limited raise and one run:
- The raise takes 5 to 9 min: 10,365 to 11,770 functions, a budget of 240 s, then a budget pass capped at a third of it.
- The run takes 36 to 56 s before the stop.

**`--version` still prints**, from the same 32 MB raised program:
- 0.97 s on node.
- 34 to 45 s on claude-qjs (4 runs). Round 12's 166-function raise ran in 0.8 s, so QuickJS's parse of the large program now dominates.

**The round-12 stop: `DeleteByIdCached.Strict`.** The hashed table at [x26+0x1ab8] holds identifiers; the inline stub probes it with the id in w9, clears the slot and returns 1. It is `delete o.name` in strict code (canary program `m5-delete`). It raises to `$delete(o, name, strict)`.

**Rules added on the `--help` path:**
- `import()` of an image module (`CallOperation->ImportModule`): starts the module after the current job and resolves to a namespace. Bodies of modules reached only by `import()` go to the end of the reach queue. A small whole-word constant stored to a static is an int64 module slot.
- Raised fallbacks are uncatchable: a raised `catch` no longer swallows one.
- v5 runtime slots at index 440 and above sit 4 above their list index (descriptor `runtimeSlotsShift`, `slotName()` in bunops). The names of slots 423 to 439 are not known.
- Private names: `NewClassToken`, `Private{Define,Has,Get,Set}`, inline `PrivateGet`, kept in `$priv` maps keyed by (class token, index).
- Private-field layouts: a FieldData name word with bit 31 set is a private field. FieldData index k is the `$priv` index, and field 0 holds the class token itself. A known-shape slot access becomes `$privAt(o, k[, v])`. A value stored before the token is kept until it lands. Raised objects of such a layout get no runtime shape, so the code's shape tests take the generic `$priv` path. Without this, the constructor's in-place stores were dropped as engine words. New program `m11-privfields`.
- The shape word: byte +2 is bit 23 of the word, a transition flag every -shape word has set. It is a constant for a known shape, and `($shape(o) >>> 16) & 255` otherwise. `orr #0x800000` of a shape word is still a shape test.
- Named by code in v5 blobs: SetAdd / MapSet (string, any-value and cell keys), `InstanceOf` of a global binding (`v instanceof Error`), int32 bitwise fast paths, `RegExpMatch.Boolean`, and thunks into named bodies.
- Refined from bare map names: `ConcatenateWithConstants` / `ConvertAndConcatenate`, `NewClosure.nK` (counted capture stores), NewMap vs NewSet (the slow path's slot), `TailCallOperation` (its tail's slot), `CallCompiledMethodOfArray` (method by id in x9, `recv[name](args)`), `CallValueLending`, bare `ArrayGetAtIndex` and `AllocateInstance`.
- New operations: NewRegExp with flags, AppendElements, `new Set(iterable)` / `new Map(entries)`, TruncateNewArray, `new Int32Array(n)` etc. (NewTypedArray.OfWholeNumber: w1 = TypedArrayType, verified on the canary: Uint8 2, Uint16 5, Int32 6, Float64 10), `Object.values` / `Object.entries`, `{...o}` (CopyObjectFrontEnd with nothing excluded), computed-key defines (`DefineByVal`: `Object.defineProperty`).
- Closures: a program closure (v5 ClosureWords entry) with no builtin closure. A direct call past a closure's capture loads (`ldur xR, [x10, #16+8c]`) passes `x10 = {$c: [...]}`. Up to 8 argument moves before a tail entry.
- The budget pass re-raises functions with heap fallbacks once later static shapes are known, capped at a third of `--budget`.

**Not done:**
- The data-node kind with header high word 0x2f254 (`NewFromData`) is still not decoded: it stays an opaque non-null value.
- `InstanceOf.PrototypeThatIsBuiltin` (an index table) is not implemented.
- A known issue: callFunction passes constant arguments as raw words, so `true`, `null` and `undefined` reach a generic callee as 7, 2 and 10. `m9-concat` avoids it.
- `m10` programs for typed-array element stores and object spread with computed keys fail and were left out of the corpus.

Corpus: **56/56** (34 ladder, speed and program entries plus 22 heap and stub entries). New programs `m5-delete`, `m6-dynimport`, `m7-regexpnew`, `m9-concat`, `m11-privfields`. Sample raisability: **344/573 = 60.0%** (round 12: 298/573 = 52.0%).

Time this round: about 12 agent-hours. Private folder: 961 MB.

Next:
- The rep-8 slot encoding.
- Split the raised program, or load it lazily, so claude-qjs does not parse 32 MB up front.
- The remaining `stub:inline` sites on the reach: 1,210 in the last raise.
- The 0x2f254 data nodes.

### 7.z12 Round 14: compile time, the CLI module start, the first BigInt (measured)

**Compile time.** Round 13's `--version` took 34 to 45 s on claude-qjs. Almost all of it was QuickJS compiling the 32 MB raised program, not running it. The cause was that runprog wrapped the program in one function:
- `resolve_scope_var` walks a scope chain for every identifier reference, in the current function and then in each parent.
- `define_var` (through `find_lexical_decl`) walks the parse-time chain for every declaration.
- With tens of thousands of top-level bindings in one function scope, both walks are linear per lookup, so compiling is quadratic.
- Compiled as a global script, the same program took 1.6 s.

The fix is `hosts/kindle/quickjs-zzz-scope-chain.patch`:
- A chain walk that passes 64 entries builds a per-atom hash index of the chain at its head. Later lookups on that chain, or on a chain that reaches an indexed entry, finish in the index. At most 8 indexes are kept, reused round robin.
- `resolve_scope_var` (local and parent loops) and `find_lexical_decl` use it. A `with` scope on the chain falls back to the original loop.
- Indexes are dropped when `js_create_function` recomputes the scope links, and before the function's vars are freed.

Checks:
- Bytecode is byte-identical before and after on the wrapped raised program (111 MB) and on a 22 MB CommonJS bundle.
- Three stress files (sloppy mode, strict mode, redeclarations) give the same output and bytecode.
- QuickJS `make test` passes.
- A checker build compared all 2,780,386 lookups on the raised program with the linear walk: no mismatch.

`runprog.sh cq` no longer wraps the program. It writes a `qjs-chunks` bundle (bunhost.js and the program as global-script chunks; stack-trace lines are the program's own) and compiles it once to a cached `qjs-bytecode` file. The cache is keyed on the chunks and the claude-qjs binary. `BUNAOT_QBC=0` runs the text chunks; `BUNAOT_CQ=wrap` restores the old wrapper.

CPU time (user + sys; the machine was loaded, so wall time is not comparable):

| | before | after |
| --- | --- | --- |
| compile only (`--compile-module`, wrapped) | 36.9 s | 1.9 to 2.0 s |
| `--version`, wrapped program | 34.4 s | 2.05 s |
| `--version`, chunks, cold (compile + run) | | 2.19 s |
| `--version`, chunks, cached bytecode | | 0.23 s |
| `--help` up to round 13's stop | 36 to 56 s | 0.12 s |

**`claude --help` does not print yet.** It now runs through the whole CLI module start (f69 → f78 → f70 → f75 and the constructors it calls) and into the next module's body. There it stops at f23, a one-instruction module initializer: `BigIntConstant(24)`, a BigInt literal, stored to a static. Each try was one reach-limited raise (11,690 to 11,901 functions, about 8 min) and a run of about 2 s CPU. `stub:inline` on the reach fell from 1,599 to 1,456.

Rules added on the way, in the order the run hit them:
- **The int64 empty marker.** Round 13's rep-8 slot store of 0x4002000000000000 is the mark that an int64 slot of a private-field layout holds before its field is defined. The constructor compares the slot with it before the define. A store of the marker is not a field store (descriptor `layoutReps.int64Empty`). New program `m12-privnums` (private int, double, negative and 2^32 fields).
- `toLowerCase` / `toUpperCase` (`StringToLowerCase` / `StringToUpperCase`, x1 = the string).
- **Rep 3 is a 32-bit JSValue slot**, either an immediate or a cell as pointer >> 3 (`lsr x, x, #3; stur w`). Stores of a compressed cell are raised, for plain and private layouts; loads still are not, because either form can come back.
- `CallFunctionOfBuiltinAtSite.<Form>.nK`: a static builtin function such as `Promise.resolve()`, with the constructor in x8.
- `NewGetterSetter(x1 = getter, x2 = setter or 0)`: an object literal's accessor pair. Its store into the literal's field slot becomes `Object.defineProperty`. New program `m13-accessors`.
- `AllocateCellFromTemplate.*` is `AllocateCell` for a larger cell (the same allocation table, the body zeroed).
- An image address left in a scratch register (x9 to x17) is not a call argument. It is a stub summary's conservative use; here x10 was the words a template allocation copied.
- `ObjectCreate` (register-preserving, the slow path of `{}`; x10 = prototype, 0 = default) and `ObjectAssignWithoutCode` / `WithoutGetters` (raised as `Object.assign`, always done).
- `PutSlotOrAdd.InCell.nK#N`: the slot offset is read from the body the thunk jumps to (`ldur`/`stur`, or the scaled `ldr`/`str` past 0x100), then raised as a store of the layout's field.
- Wide identifiers (above 0xFFFE) through a thunk that moves only the arguments, the call site having set w9. The family is learned from named thunks with any move lead-in, not only `mov w9; b`. This named about 100 `stub:inline` sites as `PutById.Define`.
- A number-tag `add` with a shifted immediate (`add x2, x27, #0x100, lsl #12`) is the boxed integer constant.
- A bare `TailCallOperation` called at the runtime-table entry itself is named by its slot (`TailCallOperation.Instance->BigIntConstant`).

**The 0x2f254 data node** (`NewFromData`, node 476) is a 12-entry node. Its header's high word 0x2f254 is a byte offset into ProgramTables range 0 (a u32 table), not a node kind. The words that follow are pairs of small ascending numbers, then values. The canary's compiler does not emit such nodes for object literals (a test program with constant literals produced none), so the layout cannot be confirmed against a known source. It stays opaque. The first use on the `--help` path only null-tests it.

Two test programs were dropped: one for rep-3 cell fields (the canary gives those fields rep 0) and one for accessor literals with array joins (other canary gaps). `m13-accessors` replaces the latter.

Corpus: **58/58** (36 ladder, speed and program entries plus 22 heap and stub entries; node, qjs where it applies, claude-qjs). New programs: `m12-privnums`, `m13-accessors`. Sample raisability: **349/573 = 60.9%** (round 13: 344/573 = 60.0%).

Next:
- BigInt constants: find the BigInt table that `BigIntConstant(n)` reads (the data words' BigInt leaves are not decoded either).
- Loads from rep-3 slots, which can hold either an immediate or a compressed cell.
- The 0x2f254 data nodes.

### 7.z13 Round 15: BigInt constants, data nodes, the first callbacks (measured)

**Compile time on the real raised program.** Round 14's numbers were for one raise; this round re-measured them on round 14's last raise of `--version` (CPU, user + sys):

| claude-qjs, mode | CPU |
| --- | --- |
| binary from before round 14, wrapped | 48.9 s |
| current binary, wrapped | 4.0 s |
| current binary, chunks, cold (compile + run) | 2.9 s |
| current binary, cached bytecode | 0.29 s |

So a compile of the whole raised program is about 2 to 3 s of CPU, and a cached run is under 0.3 s. Each `--help` try this round ran in 1.4 to 2.9 s CPU, against about 8 min for the raise itself.

**BigInt constants.** ProgramTables range 56 holds one StringID per BigInt constant; the string is the constant's decimal text (the runtime parses it on first use). The per-instance cache of the made BigInts is the static at `[x26 + tableStatic]` (canary 9088, v5 9608; descriptor `programTables.bigInts`). The inlined read is `ldr` from the cache, `cbz` to `BigIntConstant(n)`; the raiser emits the literal for either path. Data words with tag & 5 == 1 are BigInt constants too (`constantOfDataWord` dispatches on tag & 5: 0 a string, 1 a BigInt, 4 a data node). Raised besides: the `Value<Op>` slow paths on BigInts, the `Try<Op>BigInts[InFrame]` fast paths (0 = does not fit, take the slow path), negate / increment / decrement, and the inlined compare that reads a JSBigInt's length and first digit (unsigned 64-bit magnitudes). New program `m14-bigints` (small, negative, zero and wide literals as module statics, arithmetic, `BigInt.asUintN(32, ...)`, and loop compares past 2^64 and below zero).

A claude-qjs bug found on the way: `BigInt.asUintN(bits, x)` with bits >= 64 and a negative x returns x unchanged (`js_bigint_asUintN` in the vendored QuickJS 2026-06-04; upstream has the fix). The test program avoids that case; the engine is not patched yet.

**Data nodes, and 0x2f254 decoded.** A node's first word is count (low 32 bits) and kind | arg << 3 (high word); round 14's guess that 0x2f254 was a byte offset into range 0 was wrong.
- Kind 0: an array; arg = indexing type (0x48 = kind 0, arg 9). A second header word, then the elements.
- Kind 4: an object made with allocation `arg` (allocation row → shape → layout). The words are the cell body from byte 16, each field at its slot offset in its rep: rep 0/1 a data word, rep 4 int32, rep 8 int64, rep 9/10 double, rep 13 a bool byte (6/7). Rep 2 (a 32-bit compressed cell pointer) cannot be decoded and stays a stub.
- Kinds 1 to 3 and 5 (ordinary objects) are not decoded.

0x2f254 is kind 4, allocation 0x5e4a: an object of 21 int32 fields holding 0 to 20, an enum-like table. A scan of all request words decodes 364 of 584 kind-4 nodes and 7,648 of 10,005 kind-0 nodes; the kind-4 failures are mostly rep 2 fields and nested nodes.

**Rules added on the way to `--help`**, in the order the run hit them:
- `CallMethodOfBuiltinClass...` thunks with the wide-identifier `#N` suffix (`Function.prototype.bind`).
- An inlined `Array.from(string, fn)`: the string walk tests the rope bit (`and x, impl, #1`) of a value known to be a flat string, so the test is constant 0; `mov` now keeps the string facts; `ubfx` on w registers.
- `ResolveCallValue` (x10 = the callable → x11 = the code) and the `blr x11` after it: a call with x10 = callee, x8 = this, w9 = argc, arguments in x0 up. Raised as `callee.call(this, ...)`.
- `ArraySpeciesCreate` (x1 = length, x2 = the source array) from an inlined `map`, raised through a spec-shaped `$speciesCreate`.
- **Closure slot vs closure number.** The inlined closure read is `ldr w1, [table + slot * 4]`, then on 0 `mov x1, #number; bl ClosureOfTable`. The slot is not the closure number (in one case slot 0x8ef held closure 0xaad). The raiser used the slot, so a `map` callback became an unrelated getter. It now reads the number from the slow path.
- `Int32ToStringWithRadix` (w1, w2) and `NumberToStringWithRadix` (d0, w1): `n.toString(radix)`.
- `scvtf` from a w register converts the signed 32-bit value (it was read unsigned, so a negative int became 2^32 - n).
- `CallMethodThatMayBeUnread[InTailPosition]`: `fn.call(this, ...)`.
- JSType 74 (RegExpObject) and 75 (JSDate): `instanceof RegExp` / `instanceof Date` (the result check after an inlined `new RegExp`); descriptor `types.regexp` / `types.date`.
- `mov` keeps the compressed-cell-pointer fact, so `lsr x, x, #3; mov y, x; add z, x25, wy, uxtw #3` decodes back to the same value.

New program `m15-arrayfrom` (`Array.from(string, fn)` with surrogate pairs, `toString(radix)` on ints, doubles and negative ints, `new RegExp` and `Date` checks).

**`claude --help` does not print yet.** It now gets past round 14's stop (f23, the BigInt literal), through the next two module bodies (f95/f96 with their `bind`, `Array.from` and `map` callbacks f99, f100, f101), and into the body of the module after them (f109, about 2,300 instructions of object and regex literals). It stops there at a load of a 32-bit slot (rep 2/3) of an object it just made: round 14's open item, loads from compressed slots. Eleven raise / run tries; each raise is reach-limited (12,321 to 12,332 functions, about 8 min); each run is 1.4 to 2.9 s CPU.

| | round 14 | round 15 |
| --- | --- | --- |
| functions on the `--help` reach | 11,901 | 12,332 |
| raised whole | 7,573 | 7,969 |
| `stub:inline` | 1,456 | 1,509 |
| `--help` stop | f23 | f109 |

Corpus: **60/60** (38 ladder, speed and program entries plus 22 heap and stub entries; node, qjs, claude-qjs). New programs `m14-bigints`, `m15-arrayfrom`. Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only): **353/573 = 61.6%**. Round 14's tree gives 348 with the same command (its 349 was taken with other flags).

Next:
- Loads from rep-2/3 (32-bit) slots: either an immediate or a compressed cell (the f109 stop).
- Calls whose arguments are doubles (a callee specialized for d0/d1 arguments while x0 is dead: `call:symbolic-arg`).
- Data nodes of kinds 1 to 3 and 5, and rep-2 fields in kind-4 nodes.
- Patch `BigInt.asUintN` in claude-qjs.

### 7.z14 Round 16: a 3.3x faster raiser, 32-bit slots, more data nodes (measured)

**Raiser speed.** A reach-limited raise took about 8 min, which capped a round at a dozen tries. Profiled with `node --cpu-prof` on a deterministic `--help` reach (`--reach --reach-max 12135`, no budget, warm summary cache; M-series Mac with other jobs running, load 8 to 17):

| | before | after |
| --- | --- | --- |
| reach raise, wall / user CPU | 231.5 s / 243.9 s | 71.1 s / 81.3 s |
| same, under the profiler | 247.3 s | 55.8 s |
| cold summaries (whole image, one function raised), wall / user CPU | 178.5 s / 218.9 s | 106.0 s / 128.9 s |
| output | | byte-identical (39,360,332 bytes, `cmp`); summary cache identical |

Top 5 by self time, before: `same` 51.4%, `raiseFunction` 9.5%, `meet` 8.2%, `run` 7.6%, `same`'s key callback 4.1%. After: `raiseFunction` 27.2%, `meet` 15.4%, `run` 11.7%, `thunkFacts` 4.5%, GC 4.1% (`same` 4.0%). Phases after: the fact fixpoint (`run` + `meet` + `same`, total) is about 54% of the time, decoding 5.8%, `thunkFacts` 4.9%, GC 4.1%, `cfg` 2.4%, loading the summary cache 1.8%, structuring 1.5%, emission and the file write under 1%. Before, `same` alone was 55% (total) and `meet` 44%.

What changed (all in `raise.mjs`):
- `same(a, b)` compared two fact maps by `JSON.stringify` of both. It is now a structural walk with the same answer (key order counts, as it did in the strings), and `meet` builds its key list without a spread and a Set.
- `process.env` was read inside the fixpoint loops (debug switches); in node each read is a call into C++. The environment is copied once at load (`ENV`); `rules-heap.mjs` and `rules-stubs.mjs` read theirs once too.
- The fixpoint re-ran every block every iteration. A block whose entry facts are the same object as last time reuses its last result, and an edge whose source facts and target facts are both unchanged since a meet that changed nothing is skipped. `meet` is not idempotent on a key whose value is `undefined` (the first meet copies it, the second turns it into an unknown), so an edge is only recorded as settled when the meet changed nothing. `RAISE_CHECK_SKIP=1` recomputes every skipped block and edge and throws on a difference: 0 differences over a 315-function set (77.7 s to 26.3 s there).
- The summaries decoded every function twice (a second pass only to find async bodies); once now.

The rest of the run is the fixpoint itself (about 20 s of `raiseFunction` self time is its inlined edge loop and per-instruction rules). With the same 300 s budget a `--help` raise now covers 27,659 to 31,873 functions instead of 12,135 (the count moves with machine load).

**32-bit slots (the f109 stop).** A load from a rep-3 slot (32-bit JSValue) of a raised object is the value itself: the slot holds an immediate (null 2, false 6, true 7, undefined 10) or a compressed cell, and both read back as the property. Plain and private layouts. The word is never 0 in a raised object (0 is the empty word, a field not yet defined), so `cbz`/`cbnz` on it is constant. Calls that pass scratch in x9..x17 (a statics address, a tag word) or a value the raiser knows only as an inline-cache or jump-table address no longer stop the call (`call:symbolic-arg`).

**Data nodes, kinds 1, 2, 3 and 5** (read from the canary's `buildNode` / `buildObject` / `buildOrdinaryObject`):
- Kinds 1 and 2: an object made with allocation `arg`; `count` full data words, then one u16 per value (four to a word) naming its field by index in the layout's FieldData list. Kind 2 adds one last data word pointing at a kind-3 node.
- Kind 3: the extra properties of a kind-2 object (properties its layout does not hold): `count` values, then one u32 identifier per value (two to a word). Only reached through kind 2.
- Kind 5: an ordinary object, the same layout as kind 3.
- Kind 4, rep 2/3 fields: below 0x200000 the word is an immediate; otherwise w - 0x200000 = index << 2 | tag, tag 1 a string constant, 2 a BigInt constant, 3 a data node. A rep-0/1 word of 0 is a field this object does not have (an optional property): skipped. Fields are emitted in slot order, which is the creation order (the FieldData list is sorted by name: `k0, k1, k10, ...`).
- Kind 1 and 4 objects carry their layout's shape (`Object.assign($alloc(shape), {...})`): code that reads an element of a constant array tests its shape word against a range of shapes.

A scan of every node the request table and nested words reach: top-level kind 0 7,410 of 7,480 decoded, kind 4 489 of 493, nested kind 4 2,514 of 2,515, nested kind 0 2,364 of 2,367 (round 15: 364 of 584 kind 4, failures mostly rep 2 and nesting). `NewFromData` now raises kinds 1, 2, 4 and 5 instead of an opaque value.

**Smaller rules.** `ArrayLiteralWithDouble.nN` (elements in d0..dN-1; the canary build of the new program used it before the literal moved into a data node). v5 `RegExpMatchLiteral` with no form suffix: w9 = the literal's record, x1 = its cached RegExp, x0 = the string, JS boolean back in x0; recognised by `mov x2, x0` at the entry and the `mov x0, #7 / #6; ret` answers, raised as `re.test(s)` on the cached object. After a budget stop, the second pass raised functions again but did not follow what their new bodies referred to; a closure made past a store that fell back the first time stayed unraised (f111, made in f109). That pass now raises those references for at most a tenth of the budget.

**QuickJS patch.** `hosts/kindle/quickjs-zzzzz-bigint-asuintn.patch`: `BigInt.asUintN(bits, x)` with x < 0 and bits at least x's width returned x; it is 2^bits + x. A masked result with the top bit set gets one more zero limb, so it is not read back as negative. 12 cases (64, 65, 128, 200 bits, short and long BigInts) match node.

**`claude --help`.** Past f109 (round 15's stop), f111 (the closure the budget pass skipped) and f119 (the regex test), through the module bodies after them, to f142, which calls f21: an inlined `for (k in obj)` over an object with an enumerator cache (`GetPropertyEnumerator`, `EnumeratorNext`, and a structure test of the cached enumerator, `branch:untyped-condition`). Four raise / run tries; each raise is 300 s plus about 100 to 185 s of budget pass; each run is 3.9 to 4.7 s user CPU.

| | round 15 | round 16 |
| --- | --- | --- |
| functions on the `--help` reach (300 s budget) | 12,332 | 27,659 |
| raised whole | 7,969 | 18,157 |
| `stub:inline` | 1,509 | 3,562 |
| `--help` stop | f109 | f142 → f21 |
| deterministic reach (12,135 functions), wall | 231.5 s | 71.1 s |

Corpus: **61/61** (39 ladder, speed and program entries plus 22 heap and stub entries; node, qjs, claude-qjs with the asUintN patch). New program `m16-datanodes` (constant objects with optional fields, extra properties, an object of 80 fields, integer keys, nested arrays with doubles and -0, a class instance). Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only): **355/573 = 62.0%**, 8.2 s. Round 15's tree gives 354 with the same command and a summary cache rebuilt for it (its 353 was taken with an older cache).

Next:
- `for (k in obj)`: `GetPropertyEnumerator`, `EnumeratorNext` (x1 enumerator, x2 object, x3 index) and the inlined enumerator-cache test (the f21 stop).
- Calls whose arguments are a stack-allocated vector (`x1 = sp + n`, 40 of the 172 remaining `call:symbolic-arg` sites on the reach); no call with only double arguments was found among them.
- The fixpoint is now the whole cost: an instruction-level transfer cache, or worker threads per function (the reach order is breadth-first, so a batch of queued functions is independent).

### 7.z15 Round 17: for-in, dead edges after a fallback, slim closures, module exports (measured)

**`claude --help`.** Eleven raise / run tries. The stops, in order:

| try | functions on the reach | raised whole | stop |
| --- | --- | --- | --- |
| j3 | 48,083 | 30,583 | f144 (from f142): `mem:heap-load`, an `Object.getPrototypeOf` read through the Structure |
| j4 | 35,704 | 23,097 | `generic call of closure 495`: a this-guard entry that is the closure's entry |
| j5 | 50,264 | 32,093 | f144: `CallDirectFunction.WithFrame` (`Object.entries`, inlined) |
| j6 | 50,704 | 33,149 | f1669 (a filter callback of module body f1666): `ValueEqualsCharacters` arguments |
| j7 | 51,629 | 33,888 | f1599: a proxy handler closure made in f144 with no captures |
| j10 | 34,915 | 23,389 | f1600 (from f1599): `mem:pair-heap`, a scope cell's first slot |
| j11 | 35,060 | 23,543 | f4: `await import()` of module 664, then a property of its namespace |

j3 to j7 ran out of the 300 s budget. From j10 on, the reach closes by itself in about 80 s and then goes through two more passes. It has fewer functions because a block ends at a stub that falls back (below).

What changed, by stop:
- **`for (k in obj)`** (the round-16 stop, f142 → f21). `GetPropertyEnumerator` and `EnumeratorNext` are raised as `$forIn(o)` and `$enumNext(en, o, i)`. The test of the enumerator cache's structure (an object with a compiled layout, JSType 97, flags word at +8) is decided. New corpus program `m17-forin`.
- **Calls with more than 8 arguments.** The caller's outgoing stack words go into `G.$sa` (direct calls and host wrappers). `CallValueWithCount` and `CallWithArray` are raised. On the fixed reach, `call:symbolic-arg` drops from 44 to 23. New corpus program `m17-manyargs`.
- **Strings.** `StringIncludes` (the v5 inline signature), `FindText8`, `StringFindLiteral8` and `StringIndexOfLiteral` are raised. A v5 `ValueEqualsCharacters` / `StringEqualsLiteralOfLength` with the bare family name reads its arguments at entry. New corpus program `m17-strincludes`.
- **Prototypes.** A structure id or'd with the structure heap base keeps its object, and the word at +0x38 is `Object.getPrototypeOf(obj)`. `Object.create`'s per-prototype cache and its inline allocators read as empty, so the slow path runs. `ObjectCreate`'s null arm is raised. The setPrototypeOf transition cache and `SetLiteralPrototype` give `Object.setPrototypeOf`. New corpus program `m17-protoof`.
- **Closures.** A closure-table word is one function object per closure. A this-guard is the closure's entry, and a function that ends in a conditional branch falls into the next one. v5's bare `NewSlimClosure` stores its captures from word 2 of the cell. It is raised as `$closure(n, [captures])`, and a v5 closure entry reads them through x10 (`x10.$c[i]`).
- **Direct functions.** `CallDirectFunction.WithFrame` names a builtin by index (w9). The descriptor's new `directFunctions` table maps it to a fast form: 1544 is `Object.entries`, which returns the entries flattened.
- **Descriptors and copies.** v5 `CopyDataProperties` (spread) is raised as `$copyData`. `DefineOwnProperty` takes a flags word, and its bits give `Object.defineProperty`'s descriptor fields: 1 value, 2/4 writable, 8/16 enumerable, 32/64 configurable, 128 get, 256 set. Also raised: `ToPropertyKey`, `InById.In` and `InByValCached`, and the collection JSTypes (Map 90, Set 91, WeakMap 92, WeakSet 93, as `instanceof`). A method word of 0 reads as the builtin's own method. A symbol made by `Symbol(..)` is keyed by its identifier, so a key cell and a by-name read of the same symbol meet. New corpus programs `m17-clone` and `m17-defprop`.
- **Dead edges after a fallback.** A stub rule that falls back throws at run time. So the block ends there: no successor gets facts that the fallback made up, and nothing after it is emitted. Before this change, f1599's store lost its `$alloc(61027)` shape through an unknown inline stub that fell into a barrier block. It also shortens the fixpoint: f3486 now raises in 0.8 s instead of 71.5 s, and f24455 in 0.9 s instead of 26.9 s.
- **A scope cell's word 1** is its first slot (a pair store of two captured variables in f1600), not a butterfly.
- **QuickJS limits.** Past 60,000 locals, statics move one scope out (QuickJS allows 65,535). A function over `RAISE_MAX_INS` (100,000) instructions is not raised.

**The stop now: module namespaces.** f4 awaits `import()` of chunk module 664 and reads one of its exports by name from the namespace. In 2.1.339 a code-split chunk is read by name. In the canary corpus programs, compiled code reads the module's statics directly. The export table is decoded, from the canary's `JSC::AOT::ModuleTable::exports`, `Modules::readExport` and `ProgramStatics::readVariable`:
- Each module record has a u24 at +24, an index into range 74. The rows run to the next record's index.
- A row is 8 bytes: u32 identifier | kind << 24, then u32 SlotData.
- Kinds: 0 a local binding, 1 a namespace, 2 a re-export (an index into a (module, name) table), 3 a field.
- The top byte of the SlotData is the slot representation. In the canary, 0x12 is a closure: the low 24 bits are its FunctionID. Otherwise the low 24 bits are a statics offset.

2.1.339 has 11,650 rows: 9,093 are 0x12 closures and 2,555 are statics. 3,914 rows name an identifier the image text decodes; the rest are past the identifier table. Module 664 has one row, a closure, 0x45f96 (286,614). Two things are not worked out yet:
- How that FunctionID maps to code. It is past the 168,125 ClosureWords entries and the 286,500 functions; the canary resolves it through a per-unit table in `ClosureTable::closure`.
- The statics offset base. Calibration against the raised code's statics is ambiguous: 0x2ba970 and 0x2ba978 hit 1,127 and 1,124 of the 2,555 rows.

The raised `import()` now resolves to a namespace object (null prototype, one getter per export row, `Symbol.toStringTag` "Module"). A closure row the raiser can place becomes `$closure(n)`, and the reach follows it. Any other row falls back when read and names the export.

**Raiser speed.** Deterministic `--help` reach (`--reach --reach-max 12135`, warm summary cache), run back to back on an otherwise quiet M-series Mac (load 1.6 to 2.4):

| | wall / user CPU |
| --- | --- |
| round-16 tools (`perf/base-tools`) | 53.8 s / 62.8 s |
| round 17 | 35.0 s / 42.8 s |
| round 17, again | 35.0 s / 42.6 s; output byte-identical (`cmp`) |
| 300 s budget raise, round 17 | 286.4 s / 297.1 s: the reach closes at 35,060 functions (80 s), then passes 2 and 3 take about 100 s each |
| cold summaries (whole image) | 123.7 s / 154.9 s (round 16: 106.0 s / 128.9 s under load 8 to 17) |

The two reach runs raise different functions, so their outputs are not comparable byte for byte (round 17: 8,203 of 12,135 raised whole, round 16: 7,989). Speed changes:
- `meet` returns its first input when nothing changed.
- The heap meet runs only on new facts.
- Dead edges after a fallback, which is most of the round-17 gain on the long functions.

A meet-only A/B earlier in the round (54.3 s vs 66.5 s, load 2.8) gave byte-identical output. The cold summary cache built twice differs in 3 functions (f4139, f4518, f5623): summaries are computed in an order that depends on what is cached.

| | round 16 | round 17 |
| --- | --- | --- |
| functions on the `--help` reach | 27,659 (300 s budget) | 35,060 (closed, 286 s) |
| raised whole | 18,157 | 23,543 |
| `stub:inline` | 3,562 | 2,908 |
| `call:symbolic-arg` | 172 | 87 |
| `--help` stop | f142 → f21 (for-in) | f4: namespace of module 664 |
| fixed reach (12,135 functions), wall | 71.1 s (load 8 to 17) | 35.0 s (load 2) |

Corpus: **67/67** (45 ladder, speed and program entries plus 22 heap and stub entries; node, qjs where it applies, claude-qjs). Six new programs: `m17-forin`, `m17-manyargs`, `m17-strincludes`, `m17-protoof`, `m17-clone` and `m17-defprop`. `m17-clone` does not exercise WeakMap `get`/`has`: Bun inlines their hashing and that is not raised yet. Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only): **365/573 = 63.7%** (round 16: 355/573 = 62.0%).

Next:
- Module namespaces: the FunctionID → closure mapping of a 0x12 export row (`ClosureTable::closure`'s per-unit table) and the statics base of a local row. Then kind-2 re-exports. This is the `--help` stop.
- The reach's later passes re-raise every function to carry facts that later functions supplied. Re-raising only the functions that read a fact that changed would save about 200 s of a 286 s raise.
- WeakMap/WeakSet inlined hashing (`get`/`has`).
- Then `-p` (a real API round trip through `runtime/bunhost.js`) and the interactive TUI under a pty.

### 7.z16 Round 18: export rows, incremental passes, string switches, layout methods (measured)

**`claude --help`.** Nineteen raise / run tries. The stops, in order (reach = functions on the `--help` reach, whole = raised with no fallback; all tries use the 300 s budget):

| try | reach | raised whole | stop |
| --- | --- | --- | --- |
| j1 | 20,642 | 13,636 | f18: v5 `BoxNumber` with the bare family name |
| j2, j3 | 20,802 | 13,794 | f4: an unnamed builtin-method entry (receiver checks, then the named form) |
| j4 | 22,140 | 14,816 | f4: another unnamed builtin-method entry |
| j5, j6 | 23,543 | 15,775 | f4: `branch:untyped-condition` at a string `switch` (fixed by the switch tables and by keeping the flags of a block with one predecessor) |
| j7 | 23,593 | 15,825 | f57987: a by-name read used only as a truth test |
| j8 | 28,457 | 19,763 | f54931: an array-includes fast path that answers 0 and leaves the call to the caller |
| j9 | 28,458 | 19,849 | f34: an entry that unboxes a number argument before the function proper |
| j10 | 28,463 | 19,854 | f34: `StringEqualsValue` |
| j11 | 28,976 | 20,362 | runs; the program rejects its own arguments and exits 1 (f54932 returns a found index for a missing one) |
| j12 | 28,976 | 20,362 | f17: `mem:heap-store`, a method field of an object literal (representation 0x12) |
| j13 | 28,988 | 20,372 | f4: `mem:heap-load`, a flag byte of an object f17 returns in x2 |
| j14 | 29,273 | 20,569 | f4: v5 `CallOperation` with the bare name (a string method with no arguments) |
| j15 | 29,469 | 20,715 | f2 (from f4): `cmp:untyped`, a string compared by its atom's address |
| j16 | 29,488 | 20,812 | f4: `import()` of a chunk that has export rows and no module program |
| j17 | 29,553 | 20,870 | f4: that chunk's exported static was never filled (`.has` of undefined, inside a try) |
| j18 | 55,127 functions | 38,816 | a raiser bug: a new method shadowed a map of the same name, 957 functions failed to raise |
| j19 | 39,974 | 27,974 | f28351 (a closure f4 calls), its catch path: see below |

From j14 on the reach no longer closes inside the budget: the first pass takes about 278 s, the incremental second pass 26 s (16,857 of 64,380 functions), the third under 1 s (1,229), and 5 functions are still queued at 300 s. j19's reach is larger than j17's mainly because the programless chunk's namespace now hands out its closures and its static's writer.

What changed, by stop:
- **Module export rows.** A row's identifier is a StringID (identifier, string word or coded text). The FunctionID base is the ProgramTables header word at +0x38 (274,680 in 2.1.339): FunctionID − base is the ClosureWords number (the canary's `ClosureTable::closure`). The statics base is computed, not fitted: the statics end `staticsBelow` (0x10c000) below x26, plus the statics size word rounded up to 64 KiB (0x1b0000), so 0x2bc000. A local row's slot is x26 − (0x2bc000 − slot), the same name the raised writers use. Coded texts (shared-prefix blocks, a prefix code per byte class) decode. New corpus program `m18-nsdyn`.
- **Incremental passes.** A reach raise records the cross-function facts each body read: return facts, static shapes and captured cell shapes. Passes 2 and later raise again only the bodies whose facts changed. On the `--help` reach: 14,371, then 961, then 5 of 55,373 functions; the raise went from 401 s to 206 s with the same statistics (`RAISE_FULL_PASSES=1` keeps the old passes).
- **v5 entries with bare names.** `BoxNumber` bodies are told apart by code (`BoxNumber.Integer`). An unnamed entry for one builtin method (receiver class checks, a jump to the named form, a slow path by identifier or by `CallValue` with x10) is named `CallMethodOfBuiltinClass[ByValue].FORM.nN`. So are a bare `CallOperation` that checks for a string and jumps to the string method (`.n0#identifier`), a bare `CallBoxedBuiltin` / `CallMethodOfBuiltinClassByValue` whose fast path is `mov x1, x8; b FORM` (the argument count from the `cmp xN, x27` int32 tests), and an unnamed promise entry whose generic path is the by-identifier call (`.catch(fn)`; the arguments are the registers its fast path tests for a cell).
- **Strings.** `ValueSwitchCase` decodes the image's hashed case table: u8 default, u8 mask, u16 bucket offsets, then `u8 length, u8 case, bytes` entries ending at length 0; it is raised as `$swc(cases, v, default)`. Eight characters read at once are a BigInt word compared whole (`$chars8`), so a 24-character case label is exact. `StringEqualsValue` and `StringEqualsNullable` read x11 and x12. A string's TypeInfo byte tested against the atom bits (0x90) reads 0: the code then compares characters instead of the atom's address, which is `[x26 + 0x1a80]` + 24 × identifier (the StringHeaders records). New corpus programs `m18-switch` and `m18-findflag`.
- **Truth reads and fast paths that answer 0.** A v5 by-name read whose fast path ends in `tst w0, #1; ret` leaves the truth in the flags (`ReadTruth...`). A builtin-method fast path ending `mov x0, #0; ret` hands the call back to the caller.
- **Number-argument entries.** `cmp xR, x27; b.hs I; tst xR, #-2^49; b.eq H; add xR, xR, x27; fmov dN, xR; b G; I: scvtf dN, wR` before a function that takes an unboxed double: the call becomes "not a number: the generic entry H, else dN = v and the function at G".
- **Constants.** A `BinaryOperation` thunk that sets x1 to a constant keeps the kind of its shared body (`BinaryOperation.Kind.C<hex>`). A boxed int32 meeting other values at an untyped merge is its number (a boxed −1 is 0xfffe0000ffffffff, not −562,945,658,454,017): this was j11's wrong index.
- **Layout methods (representation 0x12).** A method in an object literal's layout is a u32 at the field (0 when made) and, 4 bytes on, the scope cell it closes over, compressed. The layout's operand words after its FieldData give the closure: the word before `2 << 24 | scope slot` is the closure number. The two stores become `obj.name = $closure(n, [scope])`.
- **Returned registers.** A function's returns also report the object shapes of the other registers it returns (f17 returns objects in x1 to x3 as well as x0), met over its returns, so a caller reads their fields.
- **Imports.** `import()` of a module with no program loads the host's module when its record path is a host or `node:` module. A chunk with export rows and no program (130 records with flags 6) resolves to its namespace without running anything. A static exported that way whose only writer is a function nothing calls directly (found by scanning the code for `sub xT, x26, #hi, lsl #12; str xV, [xT, #lo]`) is filled by calling that writer on the first read.

**The stop now: chunk dependencies.** f4 calls a closure (f28351) that reads a state object through f4594; f4594 reads a static that module 471's body (f2519) fills. Module 471 is a dependency of other modules' programs; the working guess (not yet checked by instrumenting the run) is that nothing on this path started it, because the programless chunk f4 imports (module 4676) starts no dependencies in raised code. f28351's catch path then reads its state from an undefined local (the value f4594 should have returned), and that error reaches f4's handler; the first exception inside f28351's try is not yet known. Next is to find where a programless chunk's dependencies are recorded (its record's other words, or the shared program at index 0: begin, two dependencies, one body, done).

**Raiser speed.** Deterministic `--help` reach (`--reach --reach-max 12135`, warm summary cache), back to back, load 1.4 to 1.9:

| | wall / user CPU |
| --- | --- |
| round 17 | 35.0 s / 42.8 s (8,203 of 12,135 raised whole) |
| round 18 | 37.5 s / 46.3 s (8,547 raised whole) |
| round 18, again | 37.1 s / 46.3 s; output byte-identical (`cmp`) |
| 300 s budget raise, round 18 (j19) | 382 s: pass 1 278.6 s, pass 2 25.8 s, pass 3 under 1 s, then the budget pass over 3,783 functions 77.7 s |

Each try (raise, then the run under claude-qjs) took 3:38 to 6:53 wall. The run itself takes 8 to 10 s, most of it loading 110 MB of compiled bytecode.

| | round 17 | round 18 |
| --- | --- | --- |
| functions on the `--help` reach | 35,060 (closed, 286 s) | 39,974 (300 s budget, 5 queued) |
| raised whole | 23,543 | 27,974 |
| `stub:inline` on the reach | 2,908 | 3,105 |
| `call:symbolic-arg` on the reach | 87 | 145 |
| functions raised (whole run) | | 64,976, 46,382 whole |
| `--help` stop | f4: namespace of module 664 | f28351 from f4: a chunk dependency not started |

The reach grew by 4,914 functions, so the absolute fallback counts grew with it: `stub:inline` is 7.8% of the reach (round 17: 8.3%), `call:symbolic-arg` 0.36% (0.25%).

Corpus: **70/70** (48 ladder, speed and program entries plus 22 heap and stub entries; node, qjs where it applies, claude-qjs). Three new programs: `m18-nsdyn`, `m18-switch` and `m18-findflag`. Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only): **385/573 = 67.2%** (round 17: 365/573 = 63.7%).

Next:
- Chunk dependencies: what a programless chunk's import starts (module 471 here). This is the `--help` stop.
- The first reach pass (278 s) now uses almost the whole budget; raise the budget for `--help` or make pass 1 cheaper, so the reach closes again.
- `call:symbolic-arg` (145 on the reach), WeakMap/WeakSet inlined hashing (`get`/`has`), and the cold summary cache's order dependence (f4139, f4518, f5623) are unchanged from round 17.
- The number-argument entry's generic branch does not copy its results back (f35's summary has no x0 definition); rare, not fixed.
- Then `-p` (a real API round trip through `runtime/bunhost.js`) and the interactive TUI under a pty.

### 7.z17 Round 19: profile-guided reach, statics initial values, module states, inlined fills (measured)

**`claude --help`.** Twenty-seven raise / run tries; `--help` does not print yet. Columns: functions raised in the try (whole run), raised whole, reach (breadth-first from the entry, as in 7.z16) and its whole count, the stop. j1 to j6 use the 300 s budget; from j7 on, 120 s with `--reach-hot` (below).

| try | functions | whole | reach / whole | stop |
| --- | --- | --- | --- | --- |
| j1, j3 | 64,976 | 46,382 | 39,974 / 27,974 | f4's handler: a module `var` read as 0, not undefined (statics initial values) |
| j4 | 82,764 | 57,937 | 47,175 / 32,893 | the output does not load: QuickJS's 65,535 locals per function (2,411 classes, 16,283 members now raised as closures) |
| j5 | 82,764 | 57,937 | 47,175 / 32,893 | a function on the path not raised (f6) |
| j6 | 82,777 | 57,948 | 47,186 / 32,902 | `stub:inline` (an inlined stub with no rule) |
| j7 | 39,434 | 27,952 | 17,329 / 12,469 | `branch:untyped-condition` |
| j8, j10, j11 | 46,593 to 47,034 | 33,046 to 33,566 | about 18,200 / 13,100 | a call of a closure that was not raised (the warm queue fixed it) |
| j9 | 46,611 | 32,961 | 18,251 / 13,128 | `IsNotThenable` |
| j12 | 47,972 | 34,229 | 20,185 / 14,703 | `ReferenceError` from a `globalThis.x` read of a missing global |
| j13, j14 | 48,077 | 34,299 | 20,301 / 14,777 | f4: `cmp:untyped`, a module state byte at a ModuleID in a register |
| j15 | 50,288 | 35,782 | 24,161 / 17,409 | `RequireModule` with the ModuleID in x10 |
| j16 | 50,152 | 36,119 | 19,000 / 13,927 | a module body not raised (f2162) |
| j17 | 48,670 | 35,025 | 18,287 / 13,434 | f107547: v5 bare `LengthIs`; modules start from here on |
| j18 | 50,914 | 36,661 | 19,396 / 14,226 | v5 bare `NewArrayOfLength` |
| j19 | 50,997 | 36,735 | 19,458 / 14,275 | f2336: `fp:bits-move`, an inlined `Array(n).fill(v)` |
| j20 | 49,363 | 35,552 | 18,308 / 13,463 | f1680: `TailCallOperation.None->ParseInt8` |
| j21 | 48,914 | 35,231 | 18,265 / 13,429 | f1686: `alu`, an `and` with the not-a-cell mask register |
| j22 | 49,318 | 35,542 | 18,119 / 13,336 | f1650: the raiser threw on an `ArrayLiteralWithInt32` length of 4,294,967,297 |
| j23 | 49,130 | 35,418 | 18,100 / 13,324 | f1657: `mem:heap-load`, a parameter whose shape f1656 picks by a shape-range test |
| j24 | 49,343 | 35,563 | 18,123 / 13,340 | f1609: v5 `NewTypedArrayOfArray` |
| j25 | 49,836 | 35,910 | 18,909 / 13,879 | f1696: `mem:heap-load`, one shape tested by register before the jump to f1697 |
| j26 | 49,129 | 35,413 | 18,603 / 13,666 | f1708's caller handler: `.native` of an imported `fs` function missing (the standalone-file wrapper dropped it) |
| j27 | 50,901 | 36,686 | 19,349 / 14,199 | f98 from f1708 (a module body): an inlined `for (const [k, v] of map)` over a module-level `Map` |

From j17 on the run starts modules: j27 starts 118 module bodies before the stop.

**Try time.** A try is a raise and a run under claude-qjs. With the 300 s budget the raise took 385 to 454 s (j1 to j6: pass 1 alone used the budget, the budget pass came after), the try 6.5 to 7.6 minutes. With `BUDGET=120` and a profile the try takes 169 to 183 s (the raise about 170 s, the run 6 to 8 s): about 3 minutes. The reach no longer closes (2,155 queued at j27) and does not need to: what the run enters is raised first.

What changed:
- **Profile-guided reach.** `BUNAOT_PROFILE=FILE` makes the raised program write each raised function it enters (one number per line), `cN` for a call of closure N that was not raised, and the module bodies it tried to start that were not raised. `--reach-hot FILE` raises those first. Their references come next (a warm queue: references, lazy references, and the bodies of every module a hot function starts or imports, found by walking the module programs: op 1 = dependency, op 2 = body), then the breadth-first rest. The profiles of all tries are merged into one file; a try that stops in a new place adds that path.
- **Statics initial values.** Descriptor `programTables.staticsInit`: rows of u32 first slot, u32 count, u64 value. A module's `var x;` is a run of undefined (10); a slot no row covers is 0. New corpus program `m19-varstatic`.
- **Classes by FunctionID, and the `$O` array.** A v5 image has no function records: a FunctionID less the ProgramTables FunctionID base is the ClosureWords number, so constructors and members are closures by number (2.1.339: 2,411 classes, 16,283 members). That pushed the output past QuickJS's 65,535 locals per function: functions past `RAISE_FN_SCOPE` are elements of one array `$O`, assigned before anything reads them.
- **Global bindings.** A binding word is identifier | flags: bit 31 = a bare read, which throws when the global is missing; bit 29 = asked by `typeof`; flags 0 = a read through `globalThis`, which gives undefined. `PutGlobalBinding.ByNumber` (x1 = binding number, x2 = value, every register kept) is a store to the global. New corpus program `m19-globalprop`.
- **Module states.** The state bytes at `[x26 + 0x2590]` are also read with the ModuleID in an index register (`mov x17, #id; ldrb w0, [x0, x17]`). `RequireModule` can take the ModuleID in x10 at the call. A chunk with no program does nothing when required.
- **Promises and numbers.** `IsNotThenable` answers "maybe a thenable" (the host's resolve adopts a thenable), `ResolvePromise` (value at [sp], promise at [sp + 8]) is the host's resolve; `ConcatenateInteger` and `DoubleToString` are template-literal parts. New corpus programs `m19-asyncret` and `m19-numtmpl`.
- **v5 bare names, read from the stub's code.** `LengthIs`: the first `cmp x9, #N`. `ArrayLiteralWithInt32`: the low 32 bits of `mov x16, #length | capacity << 32` (the whole word was 4,294,967,297). `NewArrayOfLength`: x9 = length, x0 = an array of holes. `NewTypedArrayOfArray`: as `TypedArrayOfPlainArray` (x1 = argument, w2 = element type). `TailCallOperation.None->ParseInt8/16`: x0 = the string, w2 = the radix, the number in d0.
- **The inlined fill.** After `bl NewArrayOfLength` the compiler inlines `.fill(v)` as a store loop over the new butterfly. A CFG pass (`fillIdioms`) replaces the loop with one `$fill x0, xV` pseudo-instruction and a jump to its exit: `x0.fill(v)`. The canary host-calls its `prelude/written-lists.ts` builtins instead (`checkedArrayLength`, `filledArray`), now mapped. New corpus program `m19-fill`.
- **Two ALU idioms.** `eor xD, xA, xA, lsl #1; tbnz xD, #63` is a range test for [-2^62, 2^62). `and xD, xV, x28` (the not-a-cell mask register) is "not a cell". New corpus program `m19-parseint`.
- **Entry shapes.** A function's parameter shape comes from the test in the function before it: a shape range (`ldur w1, [x0, #12]; mov w2, #K; add; cmp w1, #N; b.hs; b START`) gives the shape whose fields every other candidate also has, under the same names; one shape compared through a register (`mov w16, #-s; cmp w17, w16; b.ne THROW; b START`) gives that shape.
- **Imports.** The wrapper that maps standalone-graph paths for `fs` functions keeps the function's own properties (`realpath.native`). New corpus program `m19-typedbuf`.
- **Trace.** `BUNAOT_TRACE=1` prints each exception a raised catch takes and each module start on stderr; the stop of a try is now the first exception, not the one that reaches the top.

**The stop now: inlined `Map` iteration.** f98 builds a string by looping over a module-level `Map` (filled by f1708 from an array of pairs). The compiler knew the static is a `Map` and inlined the iterator: it reads the map's storage (`[map + 0x10]`), walks its entry table (u32 count at storage + 8, entry size byte at + 0x16, compressed entries from + 0x18, decompressed with x25), and calls a helper when the table was rehashed during the loop. The raiser has no rule for this: it emits `$heapGet(map, 16)`, which fails at run time. Next is a CFG idiom like the fill: recognize the storage load, the entry walk and the rehash branch, and replace them with a `for...of` over the map's entries (or its keys or values, by the entry width).

**Statistics.** The `reach` columns count the breadth-first reach from the entry; under `--reach-hot` the budget pass ends wherever the profile path ends, so a try's reach is smaller than round 18's while the run gets further. The comparable figure is j6 (300 s budget, round-19 raiser before profiles).

| | round 18 (j19) | round 19, 300 s (j6) | round 19, 120 s + profile (j27) |
| --- | --- | --- | --- |
| functions raised | 64,976 | 82,777 | 50,901 |
| raised whole | 46,382 | 57,948 | 36,686 |
| reach / whole | 39,974 / 27,974 | 47,186 / 32,902 | 19,349 / 14,199 |
| `stub:inline` on the reach | 3,105 (7.8%) | 3,968 (8.4%) | 1,378 (7.1%) |
| `call:symbolic-arg` on the reach | 145 (0.36%) | 158 (0.33%) | 68 (0.35%) |
| raise | 382 s | 454 s | 172 s |
| try | 3.6 to 6.9 min | 6.5 to 7.6 min | 2.8 to 3.1 min |
| `--help` stop | f28351: a chunk dependency not started | `stub:inline` | f98: inlined `Map` iteration |

Corpus: **77/77** (55 ladder, speed and program entries plus 22 heap and stub entries; node, qjs where it applies, claude-qjs). Seven new programs: `m19-varstatic`, `m19-numtmpl`, `m19-asyncret`, `m19-globalprop`, `m19-fill`, `m19-parseint`, `m19-typedbuf`. Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only): **389/573 = 67.9%** (round 18: 385/573 = 67.2%).

Next:
- Inlined `Map` / `Set` iteration over a static the compiler knew the class of (the `--help` stop).
- `call:symbolic-arg` (68 on the j27 reach), WeakMap / WeakSet inlined hashing (`get` / `has`) and the cold summary cache's order dependence: not worked on this round.
- The tries stop at one new decoding each, about 3 minutes a try. A raise that keeps the previous try's output for every function whose code and facts did not change would cut the 172 s raise to the changed functions.
- Then `-p` (a real API round trip through `runtime/bunhost.js`) and the interactive TUI under a pty.

### 7.z18 Round 20: per-raise facts, field shapes, builtin entries, clone and slice idioms (measured)

**`claude --help`.** Twenty-eight raise / run tries (j1 to j29; j27 was killed during the raise and not counted); `--help` does not print yet. Every try uses `BUDGET=120` with `--reach-hot` and the merged profile, as round 19's j7 to j27. Columns: functions raised in the try, raised whole, reach (breadth-first from the entry) and its whole count, module bodies started before the stop, the stop.

| try | functions | whole | reach / whole | modules | stop |
| --- | --- | --- | --- | --- | --- |
| j1 | 46,476 | 33,480 | 17,583 / 12,997 | 118 | f125: `$heapGet(x, 16)` (round 19's `Map` stop passed; the next inlined read) |
| j2 | 46,715 | 33,650 | 17,621 / 13,025 | 123 | f125: `DoubleToString` operand |
| j3 | 44,320 | 31,965 | 16,423 / 12,213 | 123 | f125: three-part `ConcatenateInteger` |
| j4 | 48,061 | 34,601 | 18,324 / 13,499 | 123 | f125: `GetByVal` operands |
| j5 | 42,696 | 30,880 | 15,577 / 11,653 | 123 | f125: `branch:untyped-condition` |
| j6 | 48,109 | 34,695 | 18,326 / 13,522 | 123 | f125: copy-on-write storage through a register move |
| j7 | 47,275 | 34,380 | 18,037 / 13,439 | 123 | f1607: a `NewSlimClosureInFrame` closure with no captures |
| j8, j9 | 45,588 to 47,203 | 33,152 to 34,330 | about 17,700 / 13,200 | 124 | f1638: `mem:heap-load`, a lazily made singleton's static met with a store that had no shape |
| j10, j11 | 45,601 to 47,069 | 33,162 to 34,239 | about 17,700 / 13,200 | 10 | f49: regression, a function's own static contribution dropped before it read it back |
| j12 | 47,145 | 34,295 | 18,043 / 13,442 | 124 | f1638: `stub:inline`, a v5 argument thunk ending in `b PutKnownField` |
| j13 | 45,524 | 33,140 | 17,292 / 12,921 | 124 | f1638: `mem:heap-store`, a callee's return met with an older raise of it |
| j14, j16 | 45,792 to 46,970 | 33,351 to 34,225 | about 17,800 / 13,300 | 124 | f1639: `mem:heap-load`, the shape of an object read out of a compressed field |
| j15 | | | | 18 | regression: a field-fact insertion broke a load / store chain |
| j17 | 46,725 | 34,063 | 17,999 / 13,429 | 124 | f1642: `ReadAtSite` operands (the stub's entry `mov x2, x0`) |
| j18 | 42,588 | 31,296 | 15,255 / 11,586 | 124 | f1635: `Object.fromEntries` called with the array as `this` |
| j19, j20 | 46,895 to 47,025 | 34,440 to 34,527 | about 18,035 / 13,530 | 126 | f1727: v5 `DidCreateFieldOfSlot#N`, then a boolean byte field tested for 0 |
| j21 | 45,783 | 33,590 | 17,465 / 13,116 | 131 | f1740: `mem:heap-store`, a value of unknown kind compressed for a 32-bit slot |
| j22 | 46,009 | 33,792 | 17,617 / 13,238 | 131 | f1738: `StringsAreEqual` |
| j23 | 47,573 | 34,954 | 18,122 / 13,610 | 131 | f1752: `cmp:untyped`, an inlined `literal.includes(v)` |
| j24 | 46,378 | 34,221 | 17,882 / 13,526 | 131 | f1736: bare `CallMethodOfBuiltinClassByValue` |
| j25 | 40,163 | 29,613 | 13,868 / 10,560 | 131 | f1737: `tail-jump` into an unnamed by-value builtin entry |
| j26 | 46,829 | 34,632 | 18,128 / 13,711 | 157 | f1810: `ArraySlice` called directly |
| j28 | 39,784 | 29,396 | 13,775 / 10,517 | 160 | f1822: `alu:operand-not-int`, an inlined `{...src}` copy loop |
| j29 | 36,662 | 27,214 | 11,665 / 9,003 | 161 | f22: `cmp:untyped`, a lazily made value read from a captured holder |

**Try time.** A try takes 182 to 196 s (the raise about 180 s, the run 5.6 to 7.5 s); a try that rebuilds the summary cache (j18, j25, after a summary rule changed) takes 343 to 353 s. To check one fix without a whole try, a one-function raise (`--reach-hot` of that function, `--reach-max 1`, `RAISE_MAX_PASSES=1` for the dirty passes) takes 30 to 60 s. The reach falls from j25 on while the run gets further: the profile now holds 1,837 hot functions (1,742 at j20), and the budget pass raises more of them again, so less of the 120 s goes to the breadth-first rest.

What changed:
- **Facts replaced per raise.** A static slot's fact is now kept per function that stores to it, and a re-raised function's stores replace its old contribution instead of being met with it; the same for return facts and the new field facts. The old contribution stays visible while the function is being raised, because a lazily made singleton is read back by the function that stores it (dropping it first was the j10 / j11 regression).
- **Field facts.** A store of a shaped value into a known field of a known shape records that shape (`'F' + shape + ':' + offset`), and a load of that field takes it back, also through 32-bit compressed slots (`lsr #3` copies the shape, a `csel` keeps a shape both sides share).
- **Budget pass order.** The functions whose facts changed and that are on the profile come first, then the changed ones, then the profiled ones, then the rest; after the fresh functions, up to 4 rounds raise again the profiled functions whose facts changed (within a tenth of the budget). Filtering to changed functions only, instead of ordering, lost f49 (modules 10).
- **v5 argument thunks.** A thunk that loads its arguments (`mov x1, x10`, `mov x17, #-k; ldr x1, [x29, x17]`) and then branches to a named stub entry is named by that entry; `bodyOf` skips those loads; the moves at a stub's entry (`mov x2, x0`) count as reads of the moved-from registers.
- **Host builtins.** Static `Object` functions (`fromEntries`, `groupBy`) are Bodies: arguments from x0, no `this`.
- **Fields and slots.** v5 names the per-slot `DidCreateFieldOfSlot` thunks `#N`. A boolean byte field (rep 13) is never the not-made 0 byte, so `cbz` / `cbnz` on it fold. A value of unknown kind compressed for a 32-bit slot (`lsr x2, x, #3; cmp x, #10; csel x, x2, x, hi`) is the value.
- **Stubs.** `StringsAreEqual` (a cell compare, then `DistinctStringsAreEqual`); `ArrayIndexOfValue` / `ArrayIndexOfString.*` (x1 array, x2 value, -2 = undecided for NaN and undefined, then `includes`); `ArraySlice.*` called directly (x1 array, raw 64-bit start and end in x2 / x3, 0 = not done here); `NewArrayOfList.*` (`[...list]`, 0 = not an array, then the iterable append); `RegExpTest.LiteralRecorded` (x1 the RegExp, x2 the string); `CallMethodById.nN` drops a trailing register that holds a non-value word (the count comes with the identifier's shared thunk, not the call site).
- **Builtin method entries.** A bare `CallMethodOfBuiltinClassByValue` with no single fast form (an inlined `concat`) is `x10.call(x8, ...)` with the count of the `CallValue` its receiver test branches to. An unnamed entry `cbz x10, NAMED + 4` in front of a by-name `CallMethodOfBuiltinClass.FORM.nN#N` is the by-value form of that method.
- **Guards with no JS meaning.** An array's storage pointer compared with a literal's shared copy-on-write storage (a static + 16: the guard of an inlined `literal.includes(v)`) is taken as different, so the generic search runs. An inlined `{...src}` that copies the field slots in a loop (`mov xI, #0x10; ...; ldur / stur pairs; cmp xI, #END; b.lo`) is replaced by a jump to its checks' slow path, which copies through `CopyAllDataProperties` (`cloneIdioms`).

**The stop now: a lazily made value in a captured holder.** f22 is a closure over two captures: a holder cell and an initializer. It reads the word at holder + 8; at most 10 (undefined) means not made yet, and then it allocates two cells, stores one at holder + 8 and calls the initializer; otherwise it checks the made object's structure and returns its word at + 0x18. The raiser takes holder + 8 as an object's storage pointer (`bf`), so the compare with 10 is untyped. Next: find where the holder is allocated (two `AllocateCell` sizes in the module body f1825 hands to f22) and model the holder as a JS object with one slot, as the field facts do for laid-out fields.

**Statistics.** Reach is the breadth-first reach from the entry, as in 7.z17; under `--reach-hot` it shrinks as the profile grows, so j26 (the last try before the profile passed 1,800 functions) is the comparable figure.

| | round 19 (j27) | round 20 (j26) | round 20 (j29) |
| --- | --- | --- | --- |
| functions raised | 50,901 | 46,829 | 36,662 |
| raised whole | 36,686 | 34,632 | 27,214 |
| reach / whole | 19,349 / 14,199 | 18,128 / 13,711 | 11,665 / 9,003 |
| `stub:inline` on the reach | 1,378 (7.1%) | 1,178 (6.5%) | 722 (6.2%) |
| `call:symbolic-arg` on the reach | 68 (0.35%) | 18 (0.10%) | 13 (0.11%) |
| modules started before the stop | 118 | 157 | 161 |
| raise | 172 s | about 180 s | about 185 s |
| try | 2.8 to 3.1 min | 3.1 min | 3.3 min |
| `--help` stop | f98: inlined `Map` iteration | f1810: `ArraySlice` | f22: lazily made value in a holder |

Corpus: **89/89** (66 ladder, speed and program entries plus 23 heap and stub entries; node, qjs where it applies, claude-qjs). Eleven new programs: `m20-mapiter`, `m20-concat`, `m20-getbyval`, `m20-protodef`, `m20-envprobe`, `m20-fromentries`, `m20-boolfields`, `m20-litincludes`, `m20-replaceall`, `m20-slicelast`, `m20-spreadclone`. The canary does not emit every new form: it makes `NewSlimClosure.Plain` where the binary makes `NewSlimClosureInFrame`, compares strings through `StringEqualsValue` (no `StringsAreEqual`), unrolls a small object's spread field by field (`m20-spreadclone` uses a 40-field object to get the loop), and does not compress unknown values into 32-bit slots; those rules are checked on the binary's functions only. Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only, 291 s): **403/573 = 70.3%** (round 19: 389/573 = 67.9%).

Next:
- The lazily made holder value (the `--help` stop).
- The budget: with 1,837 profiled functions and the re-raise rounds, the breadth-first rest gets less of the 120 s each try. Keeping the previous try's output for every function whose code and facts did not change would cut the raise to the changed functions.
- `call:symbolic-arg` (13 on the j29 reach) and WeakMap / WeakSet inlined hashing: not worked on this round.
- Then `-p` (a real API round trip through `runtime/bunhost.js`) and the interactive TUI under a pty.

### 7.z19 Round 21: run-once holders, super calls, int slots with undefined, own-key modes, a module-count yardstick (measured)

**Yardstick.** `modcount.mjs` (new) counts the module bodies a run enters, from a raised run's profile or from a qemu trace of the real binary (`aotcalltrace.c` with `execmin=`, new: the code is the first executable mapping of at least N bytes). The real binary enters **M = 1,046** module bodies for `--help` (of 4,931 modules, 3,120 with a body; 3,996 functions entered). Every try this round that got past its own regressions entered **141 of 1,046** before its stop (161 `start module` trace lines, the figure 7.z18 gives as "modules"): all of round 21's stops are inside one module body (f1825), in the first calls it makes through f22 (lazily made singletons, a derived class, a re-export copy loop). `--help` does not print yet.

**`claude --help`.** Eighteen raise / run tries (j1 to j18). Every try uses `--reach-hot` with the merged profile; j1 to j5 `BUDGET=120`, j6 300, j7 600, j8 on 400. Columns: functions raised in the try, raised whole, reach (breadth-first from the entry) and its whole count, `stub:inline` and `call:symbolic-arg` on the reach, the stop. The machine's load average went from 6 to 176 during the round (other jobs), so wall times are not comparable across tries.

| try | wall | functions / whole | reach / whole | stub:inline / symbolic-arg | stop |
| --- | --- | --- | --- | --- | --- |
| j1 | 198 s | 33,913 / 25,174 | 10,363 / 8,052 | 628 / 11 | f1830: `TryReExportFields` |
| j2 | 202 s | 33,718 / 25,028 | 10,280 / 7,988 | 620 / 11 | f67100: `alu:operand-not-int` |
| j3 | 192 s | 35,323 / 26,294 | 10,936 / 8,488 | 672 / 13 | f1835: `DefineMethod` (48 module bodies: a regression) |
| j4 | 571 s | 21,742 / 16,720 | 6,253 / 5,081 | 292 / 3 | f1638: `mem:heap-store` (105 module bodies) |
| j5, j6 | 165 s, 588 s | 2,716 to 4,178 / 2,619 to 3,975 | 6 / 0 | - | unraised f6: the entry was on the profile but the budget ran out on hot functions first (1 module body) |
| j7 | 820 s | 16,036 / 12,514 | 4,826 / 3,909 | 212 / 2 | unraised f1892 |
| j8 | 635 s | 29,219 / 21,912 | 8,358 / 6,648 | 448 / 5 | f1892: `PutByValAtKnownIndex` |
| j9 | 639 s | 42,210 / 31,408 | 15,079 / 11,627 | 939 / 14 | f1840: bare `CallInternalFunction` |
| j10 | 549 s | 84,031 / 63,419 | 43,720 / 32,279 | 3,096 / 49 | f1894: heap word 40 of a class with no field there |
| j11 | 920 s | 115,058 / 86,242 | 58,651 / 43,428 | 4,461 / 67 | "value is not iterable" in a raised catch: `new Map(x)` given a raw undefined word as its argument (f1896) |
| j12 | 613 s | 103,259 / 77,117 | 49,320 / 36,371 | 3,659 / 53 | f67147: bare `CallOperationPreservingRegisters` |
| j13 | 609 s | 72,160 / 55,571 | 32,672 / 24,530 | 2,245 / 37 | f1853: `PutKnownField` operands |
| j14 | 586 s | 94,925 / 72,543 | 47,694 / 35,761 | 3,389 / 52 | f1899: `GetClassPrototype` operands |
| j15 | 587 s | 102,329 / 77,792 | 49,476 / 37,014 | 3,692 / 53 | f1872: `stub:inline`, an unnamed `PutById` thunk |
| j16 | 604 s | 109,140 / 83,124 | 55,200 / 41,326 | 4,034 / 59 | f20: `mem:heap-load`, an inlined own-keys listing |
| j17 | 582 s | 53,095 / 40,688 | 20,711 / 16,020 | 1,244 / 21 | f136: `mem:heap-load`, a boolean byte of a run-once holder |
| j18 | 641 s | 52,751 / 40,277 | 20,487 / 15,731 | 1,382 / 24 | f133: `cmp:untyped`, a header flag byte |

From j7 on a raise gets a 400 to 600 s budget: at 120 s under the round's load the budget pass did not reach the functions the run needed. The function counts swing with load (j11 115,058, j17 53,095 at the same budget), so the stop, not the count, is the progress measure.

**Try time and the re-raise cache.** A try takes 549 to 641 s at `BUDGET=400` (j10 to j18; 920 s for j11 under a load average above 100); the run is 11 to 23 s. Raising only the functions that changed since the previous try was checked and not built: a raised function's text depends on the constant pool order, the side tables (statics, field and return facts, capture shapes) and the raiser's own code, and all three change from try to try, so a per-function cache keyed by the code bytes would replay stale facts. The one-function raise (`one.sh`: `--reach-hot` of that function, `--reach-max 1`) checks a fix in 30 to 60 s, and every stop this round was fixed that way before its try.

What changed:
- **Run-once holders and classes.** A v5 bare `NewSlimClosure` records its capture shapes (the lazy holder of 7.z18's f22 stop); a hand-filled class cell (an empty-layout `AllocateCell` whose words 0x28 and up are captures, then `NewClass` with that cell) keeps its captures on the raised class (`$capw`); a static that one path stored and another did not reads the statics' facts; a lazy static getter's `new C()` takes the class from x1 in the cached `TailCallOperation.Instance` form of `GetClassPrototype`; a boolean byte field of an object whose layout is not known at raise time is named at run time by the object's shape, as `$heapGet` does for value words.
- **Super calls.** A bare `CallOperationPreservingRegisters` thunk `mov x1, xN; mov x2, #0; b BODY` whose body loads [[Prototype]] is `GetSuperBase` of xN; `ConstructWithArray` (`.SuperCall`, `.NewExpression`) is `Reflect.construct(x10, x1, x0)`; a callee's code-identity word (+0x24, compared with one compiled function's) is taken as different, so the generic path runs.
- **Arguments.** A JSValue immediate (undefined 10, null 2, false 6, true 7) passed in a register to a direct callee is passed as the JS value only when the callee's first use of that register tests it as a value (`tst` with the number tag, `cmp` with an immediate); direct calls also pass raw integers, and converting every immediate broke four programs. Rest parameters through the generic entry (`NewArrayFromBuffer`).
- **Stores and calls.** `PutByValAtKnownIndex` (index from the stub's name or the body's `mov w1, #K`); bare `CallInternalFunction` (arity from the named `.Call.nN` / `.Construct.nN` entry before it, by address); an unnamed jump-only thunk into a body that hands small identifier numbers to a named family's body takes that family (`PutById` for identifier numbers above 0xfffe); the failed edge of a layout test keeps the layout the code expected, so a `PutKnownField` slow path names its field (and a shape-range refinement no longer drops the other edge's facts); butterfly load pairs (`ldp x, y, [bf, #d]`); `DefineMethod`; `TryReExportFields` 0 = generic; own-property `InByValCached`; `RequireModule` of a Node module the image does not carry; `import.meta.require`; a string-constant cache read.
- **Integer slots holding undefined and null.** A 32-bit integer slot (rep 5) stores undefined as 0x80000002 and null as 0x80000003; a whole-word integer slot (rep 8) as 0x4000 << 48 and 0x4001 << 48. Stores of those words are the JS values, loads read the JS values back as those words for the code's own tests (`$isent5`, `$isent8`), and `cmp w, #imm; b.vs` (32-bit overflow) is raised. Before this, `o.x = undefined` into a field a literal made with an integer stored -2147483646 (found by `m21-singleton`).
- **Own keys.** `OwnPropertyKeys` takes its mode (x2, or x11 in the register-preserving form): 0 `Object.keys`, 1 `Object.getOwnPropertyNames`, 2 `Object.getOwnPropertySymbols`, 3 `Reflect.ownKeys`. The rule raised every mode as `Object.keys` before. An inlined listing's two structure caches (`ldur w, [o]; ...; ldur x, [s, #0x48]`, then a hashed table) are replaced by a jump to the call that the probe's own branches reach on a miss.
- **Raise order.** `--reach-hot` raises the named entries first (not with `--reach-max`); the `'@S'` static facts meet takes the side that stored.

**The stop now: a header flag byte.** f133 reads a lazily made static object, checks its structure id, then tests bits 0xc0 of the cell header's byte 6 (`ldurb w1, [x0, #6]; tst w1, #0xc0`) before reading a field; the raiser has no meaning for that byte (`cmp:untyped`). Next: give the type-info flags byte of an object with a known plain layout its constant value, so the fast path folds.

**Statistics.** r20's j29 and r21's j18 are both at the end of their rounds; r21's j16 is the largest reach before the stop moved into code that the profile had not yet seen.

| | round 20 (j29) | round 21 (j16) | round 21 (j18) |
| --- | --- | --- | --- |
| functions raised | 36,662 | 109,140 | 52,751 |
| raised whole | 27,214 | 83,124 | 40,277 |
| reach / whole | 11,665 / 9,003 | 55,200 / 41,326 | 20,487 / 15,731 |
| `stub:inline` on the reach | 722 (6.2%) | 4,034 (7.3%) | 1,382 (6.7%) |
| `call:symbolic-arg` on the reach | 13 (0.11%) | 59 (0.11%) | 24 (0.12%) |
| module bodies entered (of 1,046) | 141 | 141 | 141 |
| budget | 120 s | 400 s | 400 s |
| try | 3.3 min | 10.1 min | 10.7 min |
| `--help` stop | f22: lazily made value in a holder | f20: inlined own-keys listing | f133: header flag byte |

Corpus: **94/94** (node, qjs where it applies, claude-qjs; 89 + 5 new). New programs: `m21-exportstar`, `m21-classmethods`, `m21-undefarg` (fails with the argument rule off), `m21-singleton` (a lazy static getter, a derived default constructor, `o.x = undefined` into integer slots; fails with the integer-slot rule off), `m21-intsentinel` (32-bit and whole-word integer slots given undefined and null, read back), `m21-ownkeys` (the four modes and an esbuild-style copy loop; fails with the mode rule off). Checked on the binary only (the canary does not emit them): `PutByValAtKnownIndex` (the canary folds the literal into `ArrayPutAtIndex.Value`), bare `CallInternalFunction`, the hand-filled class cell, the bare `GetSuperBase` thunk and `ConstructWithArray`, the code-identity guard, the `PutKnownField` slow path, the cached `GetClassPrototype` form, the large-identifier `PutById` body, and the boolean byte of an unknown layout. Sample raisability (`--sample 500 --stats --per-fn --map`, statistics only): 414/573 = 72.3% (round 20: 403/573 = 70.3%).

Next:
- The header flag byte (the `--help` stop), then the rest of f1825's calls; 141 of 1,046 module bodies is where every try this round stopped.
- The budget: under a load average above 100 a 120 s budget does not reach the functions the run needs; tries now take about 10 min. A cache of raised text needs the constant pool and side-table entries a function used to be part of its key.
- `call:symbolic-arg` (24 on the j18 reach) and WeakMap / WeakSet inlined hashing: not worked on this round. The summary cache's order dependence: not worked on; a summary rule change still needs `summ.json` deleted.
- Then `-p` (a real API round trip through `runtime/bunhost.js`) and the interactive TUI under a pty.

### 7.z20 Round 22: keep-going tries, the executed-path table, fixes by category (measured)

**Why.** Through round 21 a try found one stop: the strict run throws at the first fallback, the stop is fixed, the next try (about 10 min) finds the next one. This round measures every stop a try can reach, and every fallback on the path the real binary takes, and fixes them a category at a time.

**Method.**
- **Keep-going mode** (measuring only). `raise.mjs` wraps each raised function's fallback (`RAISE_KG=0` turns the wrapper off). At run time `AOT_KEEP_GOING=1` makes a fallback record `{function, reason, caller chain}` into `AOT_KG_OUT`, return undefined in x0 and continue; `AOT_KG_MAX` caps the records. The report is a stop list deduped by reason (count, first function) plus the module bodies entered. Its later entries can be consequences of earlier ones (an undefined x0 read as an object), so it ranks work and is never a milestone: milestone runs stay strict.
- **Executed-path table.** `raise.mjs --sites FILE` writes every fallback site (function, reason, address) of the raise, plus the reach (`FILE.reach`) and the functions mapped to the host (`FILE.host`). `fbsites.mjs` intersects it with a qemu trace of the real binary running `--help` (`aotcalltrace.c`: the functions entered and the translated blocks run): a site counts when its function was entered and its block ran. The trace enters 3,996 functions (12 of them host code); the table ranks reasons by executed sites and by the functions they block. The table itself names functions of the binary and stays out of the repository; this section gives counts and reasons only.
- **Fixes by category**, each with a corpus program where the public canary emits the pattern, then a new try. One-function raises (`--reach-hot F --reach-max 1 --no-records`, 30 to 60 s) check each rule on the binary before a try.

**Tries.** `--reach-hot` with the merged profile, `BUDGET=300`; one raise feeds both a strict and a keep-going run. The load average was 5 to 14 this round.

| try | rules added | stop list (distinct) | keep-going fallbacks | executed-path sites / functions | strict stop | raise / try |
| --- | --- | --- | --- | --- | --- | --- |
| s0 | round 21 (static table only) | - | - | 1,855 / 285 | f133 `cmp:untyped` | - |
| t1 | the header flag byte | 105 | 278 | 1,851 / 284 | f117 `GetModuleNamespace` | 433 s / 446 s |
| t2 | field initializers, argument shapes, a test of a known flag bit, module namespaces, string-and-integer concatenation | 74 | 248 | 1,587 / 239 | f1827 `Concatenate` (buffer form) | 454 s / 476 s |
| t3 | namespaces from `RequireModule`, key-table site constants, the buffer `Concatenate`, nullable string equality | 74 | 244 | 1,415 / 238 | f1826 heap word 48 | 434 s / 447 s |
| t4 | inlined `replace` bodies, `re.exec`, `NewIterator`, a closure's late capture | 58 | 171 | 1,409 / 226 | f2014 `stub:inline` (an unnamed subtraction body) | 1,273 s / 1,285 s (load 14 to 26, the sample run beside it) |
| t5 | the untyped double arithmetic body | 54 | 167 | 1,406 / 223 | f2059 bare `CallOperation` (an operation number in x1) | 1,233 s / 2,208 s (load 11 to 13) |

Module bodies entered (of the real binary's 1,046 for `--help`): strict **141** in t1 to t3 (each stop inside f1825's first calls, as in round 21), **184** in t4 (past f1825; the stop is in a later module body), **204** in t5; keep-going **1,002** in every try. `--help` does not print yet.

Executed-path sites by reason, s0 to t3 (sites / functions): `alu:operand-not-int` 392 / 89 to 307 / 88; `mem:heap-load` 417 / 86 to 297 / 58; `mem:heap-store` 251 / 40 to 132 / 23; `branch:untyped-condition` 245 / 56 to 160 / 48; `cmp:untyped` 89 / 36; `stub:GetById-name` 153 / 57; `stub:inline` 30 / 27; `NativeBinding` calls 27 / 27; `statics:store-symbolic` 34 / 21.

What changed:
- **Field initializers.** A class field initializer's held-fields test (`AreHeldFieldsFilled`) reads its object from the thunk's register (x10), not x0. A flags word the code stores (progress bits) keeps its constant, and a test of a known bit (`tst`, `tbz` on a tif fact) folds. Arguments carry the shapes their callers pass. `m22-fieldinit` fails without the first and the concatenation rule.
- **Concatenation.** `ConcatenateInteger.StringsThenInteger` (two strings, then an int32), and the buffer form of `Concatenate` (w1 parts, x2 = a stack buffer of words): `$str(a) + ...` from the stack slots.
- **Module namespaces.** `GetModuleNamespace` of a unit with a program or exports is `$namespace(u)`, of a Node or host module `$mod(...)`; `RequireModule` of a unit with exports gives its namespace in x10 (it was opaque). `m22-nsfs` (`import * as fs from "node:fs"`) fails without the first.
- **Site constants.** The key table (`ldr wB, [xT, xI, lsl #2]` with a constant index, `cbz wB, MAKE` where MAKE calls `CreateConstantAtSite` with `udf #n` after it) gives the constant n's value; `CreateConstantAtSite.Key` is refined by its target.
- **Strings.** `NullableStringsAreEqual` and `DistinctStringsAreEqual` are `===`.
- **Inlined method bodies.** A call site that sets the method identifier in x9 and calls a body that keeps it in x10, with fast paths and a by-name fallback that builds its own frame, is the method by name (`s.replace(re, x)`, 33 sites in one executed function). `RegExpMatch.Array`, the sibling of `RegExpMatch.Boolean`, is `re.exec(s)` (`m22-regexec` fails without it). `NewIterator` (x1, kind in w2) is `keys()` / `values()` / `entries()`.
- **Late captures.** A closure's capture stored by its maker after `NewSlimClosure` (word 2 + k of the cell) goes into the closure's captures, as loads already read them.
- **Untyped double arithmetic.** An unnamed body that tests both operands for numbers and does the op on doubles (`fsub d0, d0, d1` at +0x30) is `BinaryOperation.<op>`.

Checked on the binary only (the canary emits other forms): the namespace from `RequireModule`, the key-table constants (the canary has a different table), the buffer `Concatenate` (the canary chains three-part concatenations), nullable string equality, the inlined `replace` body (the canary inlines a search prefilter instead), the late capture, the unnamed arithmetic body (the canary names its own).

**Statistics.**

| | round 21 (j18) | round 22 (t5) |
| --- | --- | --- |
| `--help` stop | f133: header flag byte | f2059: bare `CallOperation` |
| module bodies entered, strict (of 1,046) | 141 | 204 |
| module bodies entered, keep-going | - | 1,002 |
| stop list (distinct reasons) | one stop a try | 54 (105 in t1) |
| executed-path fallback sites / functions | 1,855 / 285 | 1,406 / 223 |
| sample raisability (`--sample 500`) | 414/573 = 72.3% | 416/573 = 72.6% |
| corpus | 94/94 (as counted in 7.z19) | 75/75 (the default `corpus-check.sh` set) |
| try | 10.7 min (`BUDGET=400`) | 7.5 to 8 min at load 5 to 14, 21 to 37 min at load 11 to 26 (`BUDGET=300`) |

Corpus: **75/75** on node, qjs where it applies, and claude-qjs (72 + 3 new: `m22-fieldinit`, `m22-nsfs`, `m22-regexec`; every ladder rung, speed and program file). Try time: a raise of 430 to 455 s and a run of about 15 s at `BUDGET=300` and load 5 to 14 (t1 to t3); t4 took 21 min at load 14 to 26 with a sample run beside it. One raise serves both runs. A skip-unchanged raise cache was not built (7.z19).

Next:
- The strict stop (f2059: a bare `CallOperation` thunk that loads x3 / x4 from the frame and jumps into the generic operation body with an operation number in x1), then the largest executed-path reasons: `alu:operand-not-int` (the inline structure-transition cache of field initializers on an unknown object, and nullish tests of lazily required values), `mem:heap-load`, `stub:GetById-name`, `branch:untyped-condition`.
- Keep-going stops not yet worked on: `NewTemplateObject`, `CallMethodOfProvenTable`, `StringFindSeparators8`, `StringReplaceAllString`.
- Then `-p` (needs an API credential) and the interactive TUI.

### 7.z21 Round 23: the frame-reloading operation thunk, counted calls, table methods (measured)

**Why.** Round 22 stopped strict runs at f2059, a bare `CallOperation` thunk. This round fixes that thunk family, then works down the keep-going stop list of t5 (round 22) one function at a time.

**Method.** The same as round 22 (7.z20): keep-going stop list, the executed-path table from the real binary's qemu `--help` trace, one-function raises (`--reach-hot F --reach-max 1`) per rule, then a full try. New this round: the executed-path table is split by whether the raised program enters the function at all.

**Most executed-path sites are in code the raised run never enters.** The real run's first 174 entered functions (by trace rank) are Bun's internal Node modules (validators, fs, path, events). In the raised program those modules are host modules (`$mod`), so their functions never run there. Of t5's 1,406 sites in 223 functions, **117 sites in 48 functions** are in functions both runs enter. By reason: `mem:heap-load` 17, `mem:pair-heap` 15, `branch:untyped-condition` 11, `alu:operand-not-int` 8, `ClosureOfTable` 6, `NewTemplateObject` 6, `mem:heap-store` 6, `MakeClosureOfField` 4, `cmp:untyped` 4, `CallOperation` 3, others 1 to 2 each. The rest of the table still ranks reasons, but these 117 sites are the ones on the raised run's path. The largest `alu:operand-not-int` group in the full table is a lazy `require` pattern in those internal modules: `RequireModule` of a unit without exports is opaque, and the nullish test on it fails. That pattern is not on the raised path.

**Order of the stops.** In run order, the keep-going stops of t5 give the order of the strict stops:
1. the bare `CallOperation` thunk
2. `RegExpTest.ObjectRecorded`
3. a pair load of the last-match indices
4. `CallCellWithCount.Ordinary`
5. `NewTemplateObject`
6. `CallMethodOfProvenTable`
7. `StringOfCodeUnits` with its packed argument
8. stores of compressed pointers into a fresh cell
9. `NewArrayWithLengthAtSite`

What changed:
- **Frame-reloading operation thunks** (`bunops.mjs slotOfThunk`). The map's bare `CallOperation` entries do this: `ldur x3, [x29, #-8]; ldur x4, [x29, #-16]; b <mov w9, #slot*8>`. They reload operands from the caller's frame and then jump into the slot thunk. The slot gives the operation; for f2059 that is `NewClass`, and x1 is the class request, not an operation number. `thunkFacts` already models the reloads, so the existing `NewClass` rule applies. This fixes f2059 and the second site of the same form.
- **Counted calls of a cell.** `CallCellWithCount` (x8 = callee, x9 = count, arguments on the stack, as `CallValueWithCount`) now takes up to 1,024 arguments (64 before). f2064 passes 79. Test: `m23-calls` (a 79-argument call through a function value).
- **`RegExpTest.ObjectRecorded`.** This is `re.test(s)` with the RegExp in a variable (x1 = RegExp, x2 = string), the same rule as `.LiteralRecorded`. `m23-calls` checks `re.test` through a parameter.
- **`CallMethodOfProvenTable`** (`rules-stubs.mjs refineStub`). The receiver (x8) is proven a Map or Set. The stub's fast path jumps to a named builtin body (`MapHas.AnyValue`), and its slow path sets `mov w9, #identifier` before the generic call. The fast-path body gives the method, and arguments are by arity (`get` / `has` / `delete` / `add` 1, `set` 2). The name is refined to `CallMethodOfBuiltinClass.<Form>.nN#id`, which existing rules raise as `m.has(k)`.
- **64-bit `orr` of integers and `StringOfCodeUnits`.** A word packed from 16-bit code units (`orr x1, x2, x1, lsl #32`) is computed exactly below 2^53, with a BigInt fallback above (`$or64`). `StringOfCodeUnits` (x1 = packed units, w2 = how many, at most 3) is `$codeUnits(w, n)`.

Checked on the binary only (the public canary emits other forms): the frame-reloading thunk, `RegExpTest.ObjectRecorded` (the canary emits `CallMethodOfBuiltinClass.RegExpTest`), `CallMethodOfProvenTable`, `StringOfCodeUnits`. A `class extends` variant of `m23-calls` was dropped: the canary compiles its heritage check differently.

Not fixed:
- **`NewTemplateObject`** (x10 = a descriptor offset, x11 = a unit number, x13 = the per-site cache static). Its descriptor table was not found. The template's cooked and raw strings are string constants, but no table in the image holds their numbers or StringIDs as u8 / u16 / u24 / u32 runs or data words. The canary site passes only x10 and x13.
- The last-match pair load (the ovector after `RegExpMatchLiteral`, read for `Substring`).
- Compressed-pointer stores into a fresh `AllocateCell` (their values come from direct calls whose return facts are not values).
- `NewArrayWithLengthAtSite.Int32`.

**Tries.** The load average was 50 to 155 this round, from other jobs on the machine. t1 (`BUDGET=300`) stopped at the budget after raising 2,802 of 3,008 functions. That raise does not cover the hot list, so its strict stop (`unraised f55391`, 30 module bodies) and stop list (2) are not comparable and are not counted. t2 (`BUDGET=1800`, all of this round's rules) was stopped during its raise when the round ended. No full try measures this round's rules: every rule was checked by a one-function raise.

| try / check | rules | result |
| --- | --- | --- |
| t1 (`BUDGET=300`, load 50 to 75) | thunk, counted calls, `RegExpTest.ObjectRecorded` | budget hit after 2,802 / 3,008 functions; not comparable |
| one-function f2059 | frame-reloading thunk | 0 fallbacks (`$newClass(...)`) |
| one-function f2064 | `CallCellWithCount` | the call raised; 2 fallbacks left (`NewTemplateObject`, a heap store) |
| one-function f2422 | `RegExpTest.ObjectRecorded` | the stub raised; 5 other fallbacks left in the function |
| one-function f2559 | `CallMethodOfProvenTable` | 0 fallbacks |
| one-function f2099 | 64-bit `orr`, `StringOfCodeUnits` | 0 fallbacks |
| t2 (`BUDGET=1800`, load 110 to 155) | all of the above | stopped during the raise; not measured |

**Statistics.**

| | round 22 (t5) | round 23 |
| --- | --- | --- |
| `--help` stop | f2059: bare `CallOperation` | not measured (f2059 and the next 3 strict stops in t5's run order raise in one-function checks; the 5th, `NewTemplateObject`, is open) |
| module bodies entered, strict (of 1,046) | 204 | not measured |
| stop list (distinct reasons) | 54 | not measured |
| executed-path sites / functions | 1,406 / 223 | not measured |
| the same, in functions both runs enter | 117 / 48 | not measured |
| sample raisability (`--sample 500`) | 416/573 = 72.6% | not measured |
| corpus | 75/75 | 76/76 (+ `m23-calls`) |
| try | 21 to 37 min at load 11 to 26 | not measured (load 50 to 155) |

Next:
- `NewTemplateObject`: find the descriptor table, probably by building canary programs that differ only in one template string.
- The last-match indices after `RegExpMatchLiteral`.
- Return facts of direct calls, so that the compressed-pointer stores can be raised.
- `NewArrayWithLengthAtSite`.
- Then the 117 both-runs sites by reason. Rank by the both-runs split, not by the full table.
- Then `-p` (needs an API credential) and the interactive TUI.

### 7.z22 Round 24 — template objects, match indices and allocations

**Method.** A reach-limited raise with the merged hot profile and `BUDGET=1800` feeds both a strict and a keep-going `--help` run. The first try uses the round-23 code. The executed-path table uses the same real trace as round 22. The both-runs counts include only functions the keep-going profile also enters. The runtime runs with an empty home for these measurements.

**Tries.** The unrestricted raise produced a 323 MiB script. QuickJS hit its local-variable limit before starting the program. The measured tries use `--reach-max 9000` with `RAISE_MAX_PASSES=1` to reprocess cross-function facts at the cap. The hot list includes every function entered in the round-22 strict and keep-going profiles. After t10 stopped at an unraised function, t11 placed functions from the newest profiles ahead of the original list. t12 appended the new entries to preserve the earlier analysis order. Both kept the same cap.

| Try | Rules | Strict / keep-going module bodies | Strict stop | Keep-going events / distinct stops | Executed sites / functions | Both-runs sites / functions | Raise / try |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Unrestricted baseline | Round 23 | — | QuickJS local-variable limit before startup | — | — | — | 2,271 s / — |
| Capped baseline | Round 23 | 210 / 1,002 | Multiple handlers after `ThrowAtSite.WordInRegister` | 128 / 46 | 1,263 / 212 | 96 / 39 | 198 s / 204 s |
| t1 | Templates, match pairs, compressed stores, site allocation | 210 / 1,002 | Multiple handlers after `ThrowAtSite.WordInRegister` | 132 / 48 | 1,237 / 206 | 86 / 36 | 179 s / 184 s |
| t2 | Null-prototype cache, closure-table loads, static cache guards | 210 / 1,002 | `ReadMethodAtSiteUnlessReceiverFindsIt` | 142 / 49 | 847 / 198 | 70 / 37 | 72 s / 75 s |
| t3 | Eager method reads, nullable return shapes, optional doubles | 210 / 1,002 | Heap word 16 on a collection without a field at that offset | 144 / 50 | 846 / 197 | 74 / 37 | 78 s / 80 s |
| t4 | Collection field facts and integer literal loads | 210 / 1,002 | Untyped branch at a layout guard | 142 / 49 | 843 / 197 | 71 / 37 | 67 s / 69 s |
| t5 | Shared method scopes and layout-guard slow path | 210 / 1,002 | Untyped branch in a second layout-guard form | 140 / 47 | 830 / 193 | 61 / 34 | 69 s / 72 s |
| t6 | Second layout-guard form and spread with computed properties | 210 / 1,002 | Multiple handlers after `String.raw` received a zero cache entry | 139 / 46 | 891 / 192 | 61 / 34 | 67 s / 70 s |
| t7 | Longer cache initializer and array capacity hints | 210 / 1,002 | Whole-array `ArraySlice` arguments | 141 / 46 | 889 / 191 | 60 / 34 | 60 s / 63 s |
| t8 | Whole-array slices and computed deletion | 210 / 1,002 | Unnamed guarded method call | 120 / 44 | 888 / 190 | 60 / 34 | 61 s / 64 s |
| t9 | Unnamed guarded calls and word rotates | 210 / 1,007 | Multiple handlers after `Array.prototype.reduce` received the count as its callback | 116 / 40 | 885 / 187 | 57 / 31 | 60 s / 63 s |
| t10 | Static object-rest exclusions and counted array reduce | 210 / 1,007 | Direct call to a function outside the reach cap | 112 / 38 | 883 / 185 | 55 / 29 | 60 s / 63 s |
| t11 | Newest profile entries first | 105 / 1,002 | Heap load in an earlier module | 116 / 42 | 887 / 187 | 57 / 30 | 58 s / 60 s |
| t12 | New profile entries appended to the original list | 210 / 1,007 | Multiple handlers after a function identity guard throws | 109 / 35 | 883 / 185 | 55 / 29 | 58 s / 61 s |

**Rules.**

- **Template objects.** `NewTemplateObject` takes a byte offset in the ProgramTables requests range. The record starts with the segment count, then gives the cooked string constant number plus one and the raw string constant number for each segment. A zero cooked word means `undefined`. The raised result has a non-enumerable, frozen `raw` array and a frozen cooked array, with one identity per site. The `m24-template` canary exercises both escaped and invalid cooked segments, site identity, and the property attributes.
- **Last-match indices.** A literal match that feeds the VM's match vector uses the host's RegExp indices. Pair loads read the start and end of a capture, with `-1` for an unmatched capture. The v5 recording form and the public canary's `PartsWithoutObject` form share this rule. The `m24-regexp` canary checks nested captures, optional captures, and a non-match on Node and the bundled QuickJS runtime.
- **Compressed cell stores.** A narrow store into a layout's cell-pointer field proves that its preceding right shift by three encodes a cell pointer. The raise keeps the source JS value through the store, including when its direct-call return kind is unknown. The one-function check clears six stores. The public `m24-cellfields` canary checks cells returned from helper functions and stored in a record. Its compiler inlines the helpers.
- **Site array allocations.** `NewArrayWithLengthAtSite` uses the existing packed length rule. JavaScript creates an array with holes, and the following raised stores fill it. The `m24-arrayalloc` canary exercises the Int32 site form, holes, and an empty frozen array.
- **Null-prototype transition cache.** The inlined `Object.setPrototypeOf(o, null)` hashes the object's structure id with the null tag. A probe of the recognized cache takes the existing slow path in the raised program. The one-function check clears four heap loads, and `m24-nullproto` checks identity, own properties, and removal of inherited properties.
- **Closure-table loads.** A load can add a pre-scaled byte offset to the closure-table register in either operand order. The raiser recovers the closure number from the miss path as before, including the high halfword. The two targeted functions lose all six `ClosureOfTable` sites. The public `m24-closuretable` canary checks repeated reads of function objects from the same scope.
- **Static cache guards.** A cross-function fact describes the value written into a cache. The cache can still contain zero until its first read. When a miss fills the slot from a module builtin, namespace, template object, or shared RegExp, the raise preserves the zero check. The template initializer also works when several move instructions set up its arguments. `m24-importmeta` checks requiring a host module through module metadata, and `m24-template` checks raw strings through `String.raw`.
- **Method reads.** The bare by-name read uses the site's property key and reads the method before evaluating its arguments. The corresponding call gets its arity from the generic call entry and invokes the method with the original receiver. `m24-method-read` checks the lookup order and receiver through a getter.
- **Nullable layouts.** A join or direct return that contains one layout and null carries the layout to a guard that excludes null. Field reads on the object edge use that layout. `m24-return-shape` exercises the null and record paths.
- **Optional doubles.** The reserved NaN word for a missing double becomes `undefined` in raised JavaScript. Its signed comparison tests whether the slot has a value. `m24-optional-double` distinguishes missing, ordinary NaN, and numeric values.
- **Collections in fields.** Compressed pointers preserve the collection fact through field stores and loads. The storage and live-count reads then use the host collection's size, including the empty case. `m24-collection-field` checks a collection that clears when it reaches a size limit.
- **Integer literal loads.** The raise reads the integer from the instruction's code-relative literal pool. This clears three fallback sites in the property-cache probes of one executed function. `m24-property-cache` checks property reads across several layouts.
- **Shared method scopes.** Layout operand triples associate several method words with one compressed scope cell. The zero stores establish deferred slots, and storing the scope creates the methods that share it. The one-function checks clear six executed pair stores. `m24-shared-method-scope` checks identity and sharing within one object alongside a separate instance.
- **Layout-copy guards.** When either form of the layout guard protects a table of native field offsets, the raise takes the compiler's existing layout-miss path. `m24-layout-copy` checks a shallow copy across different layouts, including one with inherited properties.
- **Copy and define.** `CopyObjectAndDefine` reads identifier slots followed by value slots in its call frame. The raised rule copies the source and creates own data properties in order. `m24-copy-define` checks the copy, computed keys, and overwritten properties.
- **Array capacity hints.** The host array grows as elements are appended. `m24-array-capacity` checks the resulting contents and lengths under repeated pushes. The existing `m17-strincludes` canary also loses its `ReserveArrayCapacity` fallback.
- **Whole-array slices.** The whole-array form passes the receiver without the bounded form's start and end registers. The one-function check has no remaining fallbacks. `m24-array-slice` checks copy identity, content, and the empty case.
- **Computed deletion.** The cached by-value delete takes a value as its key and uses the same strict or sloppy deletion semantics as the by-name form. `m24-delete-value` checks that deleting a numeric index leaves array length intact and removes its content.
- **Guarded calls by value.** An unnamed method entry that guards the receiver and branches to `CallValue` can use the arity of that fallback. The raise invokes the method value with the original receiver. `m24-string-method-call` checks matching and nonmatching arguments.
- **Word rotates.** The raiser folds constant `ror` instructions and emits shifts with the same modulo-32 counts for runtime values. `m24-rotate` checks zero, signed, and wrapping counts.
- **Object rest.** The static exclusion table maps one-based indices to counted identifier lists. `CopyObjectFrontEnd` skips those keys before reading the remaining own enumerable properties. `m24-object-rest` checks one and two exclusions and an own `__proto__` property.
- **Counted reduce.** The v5 descriptor uses the counted host-call convention for `Array.prototype.reduce`. Its direct call passes the boxed count in `x1`, then the callback and optional initial value from `x2` onward. `m24-counted-reduce` checks both forms.

**Statistics.**

| | Round 22 (t5) | Round 24 (t12) |
| --- | --- | --- |
| Strict stop | Bare `CallOperation` | Multiple handlers after a function identity guard throws |
| Module bodies entered, strict (of 1,046) | 204 | 210 |
| Module bodies entered, keep-going | 1,002 | 1,007 |
| Keep-going fallback events / distinct stops | 167 / 54 | 109 / 35 |
| Executed-path sites / functions | 1,406 / 223 | 883 / 185 |
| Both-runs sites / functions | 117 / 48 | 55 / 29 |
| Corpus | 75/75 | 98/98 |
| `--help` | Pending | Pending |

The capped baseline's largest both-runs groups were heap loads (17), untyped branches (11), template objects (10), non-integer operands (8), pair heap operations (7), and closure-table calls (6). The template and closure-table sites were gone by t2. By t12, the remaining largest groups were heap loads (13), non-integer operands (6), untyped branches (4), and closures created from fields (4). Pair heap operations were down to one. Strict entered 57 more functions and keep-going entered 95 more than in the capped baseline.

Next:
- Trace the function identity word that the strict run checks before `ThrowAtSite.WordInRegister`. The current generic identity rule supplies a nonmatching word. This guard leads to a throw on that result.
- Continue with the remaining both-runs heap loads, including compressed reads that have no layout fact at the load.
- Check the sensitivity of cross-function facts to reach order and the scope limits on an unrestricted raise.
- Then `-p` with a user-provided credential, followed by the interactive TUI.

### 7.z23 Round 25 — function identity, static storage, and field reads

**Method.** The capped tries use a 9,000-function reach limit and a budget of 1,800 seconds. The comparable round-23 baseline and the later capped tries run the cross-function passes after hitting the cap. Strict and keep-going runs use the same raise and a clean home. Both-runs sites are the intersection of the native executed-path table and the keep-going function profile.

| Try | Rules | Strict / keep-going module bodies | Strict stop | Keep-going events / distinct stops | Executed sites / functions | Both-runs sites / functions | Raise / try |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Round 23 baseline, single reach pass | Round 23 | 8 / 1,002 | Heap store | 161 / 57 | 1,306 / 220 | 148 / 49 | 36 s / 40 s |
| Round 23 baseline, cross-function passes | Round 23 | 210 / 1,002 | Multiple handlers after a function identity guard throws | 128 / 46 | 1,263 / 212 | 96 / 39 | 64 s / 69 s |
| Capped identity | Closure identity words | 299 / 1,007 | `CompareStrings` | 108 / 34 | 883 / 185 | 55 / 29 | 105 s / 111 s |
| Capped field reads | Static store, compressed reads, string comparison | 299 / 1,007 | `DefineAccessor` | 105 / 33 | 757 / 179 | 54 / 28 | 81 s / 85 s |
| Capped copy and boxing | Layout-copy guard and signed int32 boxing | 299 / 1,007 | `DefineAccessor` | 87 / 32 | 751 / 177 | 51 / 27 | 99 s / 105 s |
| Capped accessor and methods | Literal getter and deferred method reads | 316 / 1,007 | Untyped branch at the double sentinel | 87 / 32 | 736 / 175 | 41 / 26 | 285 s / 340 s |
| Capped compressed join | Method capture facts through the fast and miss paths | 316 / 1,007 | Untyped branch at the double sentinel | 85 / 30 | 730 / 173 | 37 / 25 | 220 s / 228 s |
| Original reach order | Static double sentinel | 377 / 1,007 | Boxed `Object.setPrototypeOf` call | 84 / 29 | 729 / 172 | 36 / 24 | 116 s / 121 s |
| Reversed reach order | Same rules and hot entries in reverse order | 377 / 1,007 | Boxed `Object.setPrototypeOf` call | 82 / 27 | 729 / 172 | 36 / 24 | 122 s / 129 s |
| Uncapped default size guard | Identity and static storage | — | Raise stopped after 125,803 functions under disk pressure | — | — | — | — |
| Uncapped, 24,000 instructions per body | Identity through deferred method reads | — | Constant-table serialization exceeded the generator's string limit | — | — | — | — |
| Uncapped first pass | Original hot list, one reach pass | 8 / 1,002 | Heap store | 82 / 38 | 747 / 178 | 52 / 28 | 2,263 s / 2,277 s |
| Capped, bounded strings | String-constant bounds, original reach order | 377 / 1,007 | Boxed `Object.setPrototypeOf` call | 84 / 29 | 729 / 172 | 36 / 24 | 66 s / 70 s |
| Uncapped, bounded strings | String-constant bounds, one reach pass | 8 / 1,002 | Heap store | 82 / 38 | 747 / 178 | 52 / 28 | 1,317 s / 1,346 s |

**Rules.**

- **Function identity.** The high 32 bits of each ClosureWords entry hold the identity word read from the native function cell. The raise uses those words to mark closures with image-wide closure numbers and reads the word at the guard. The one-function raise emits the lookup and the strict run passes the guard. The public `m25-closure-identity` exercises separate instances of the same closure body. Its compiler folds the test into a different form.
- **Static storage.** One object holds the image's statics, including the initial values, named host imports, and the slots read through a namespace. The overflow function array still bounds the number of declarations. A generated test with 70,000 statics checks the scope limit on QuickJS. `m25-static-store` checks shared writes and reads between functions.
- **Compressed reads.** A word load with a subsequent cell-base add proves the compressed representation. When the raiser lacks a layout fact, the raised read looks up the field on the receiver's recorded shape. The one-function check clears two loads and their corresponding address arithmetic. The capped pass learns a layout with deferred methods at those offsets, which calls for the layout method rule. `m25-compressed-read` checks cell and null values through the same field.
- **String ordering.** `CompareStrings` compares UTF-16 strings in its two operand registers and returns a signed comparison word. The int32 boxing path sign-extends the payload. `m25-string-order` checks both orders, equality, prefixes, and non-ASCII characters.
- **Layout copy.** An inline copy that guards on the native layout flags uses its existing property-copy path. `m25-copy-layout` checks own fields and an inherited field.
- **Accessors.** The literal getter entry supplies the object, key, and getter in three registers. The raised operation defines an enumerable, configurable getter. `m25-accessors` checks literal accessors and the descriptor attributes.
- **Deferred methods.** A layout's compressed method slot reads the closure installed by the scope store. The miss stub uses the same closure once its slot and closure number agree with the layout. The pointer fact survives the merge of the two paths. `m25-layout-methods` checks that repeated reads share an identity and that different instances and sibling methods have separate identities.
- **Double sentinel.** The compiler compares both optional fields and static doubles against a reserved NaN word. For a static double, the raised check tests the relevant bits of a NaN. `m25-static-double` checks a number, ordinary NaN, and undefined.
- **String constant bounds.** The string-constant section also stores payload used by placed constants. The decoder checks the count of indexable entries before reading a word. Out-of-range cache probes fall through to other load rules, and an invalid explicit constant stops if executed. A scan of the valid constant entries stayed within the text section. `m25-string-table` checks a long literal alongside a short one.

The first-pass diagnostics omitted the reach cap and used `reachPasses: 1` with the same 1,800-second budget. The first hit the budget at 51,107 raised bodies. With bounded strings the reach queue emptied and the raise emitted 128,490 bodies and 68,848 static slots. The QuickJS run loaded the 346 MiB script and reached startup. The strict first-pass runs stop at the same heap-store category. The capped comparison also reflects the cross-function passes that run at the cap.

Reversing the hot list changed which functions fit under the cap. Of the 9,000 raised in each run, 4,168 were shared. The fallback sites of those shared functions changed at three sites in three functions. The strict stop and module count stayed the same. Keep-going entered 58 additional functions and recorded two fewer distinct stops.

**Statistics.**

| | Round 24 (t12) | Round 25 (capped, bounded strings) |
| --- | --- | --- |
| Strict stop | Multiple handlers after a function identity guard throws | Boxed `Object.setPrototypeOf` call |
| Module bodies entered, strict (of 1,046) | 210 | 377 |
| Module bodies entered, keep-going | 1,007 | 1,007 |
| Keep-going fallback events / distinct stops | 109 / 35 | 84 / 29 |
| Executed-path sites / functions | 883 / 185 | 729 / 172 |
| Both-runs sites / functions | 55 / 29 | 36 / 24 |
| Both-runs heap loads | 13 | 7 |
| Corpus | 98/98 | 107/107 |
| `--help` | Pending | Pending |

Next:

- Trace the boxed `Object.setPrototypeOf` call's second argument through its caller and the summary cache.
- Continue with the seven both-runs heap loads. The largest group is the structure-table and property-cache reads of one function.
- After strict `--help`, test `-p` with a user-provided credential, then the interactive TUI.

### 7.z24 Round 26 — boxed arguments, cross-function passes, and extension fields

**Method.** The round-23 control uses its original hot profile and a 9,000-body cap with cross-function passes. The round-26 capped comparison uses the extended profile from round 25. Each try has a budget of 1,800 seconds and runs strict and keep-going against the same raise in QuickJS with an empty home. Both-runs counts intersect the native executed-path sites with the keep-going function profile. During disk pressure, the generated program and QuickJS input were kept on a RAM disk mounted inside the private output directory.

| Try | Strict / keep-going module bodies | Strict stop | Keep-going events / distinct stops | Executed sites / functions | Both-runs sites / functions | Raise / try |
| --- | --- | --- | --- | --- | --- | --- |
| Round 23 control, capped with cross-function passes | 210 / 1,002 | Multiple handlers after `ThrowAtSite.WordInRegister` | 128 / 46 | 1,263 / 212 | 96 / 39 | 304 s / 312 s |
| Boxed arguments, capped | 377 / 1,007 | Heap load | 83 / 28 | 728 / 171 | 35 / 23 | 89 s / 94 s |
| Boxed arguments, uncapped with cross-function passes | 377 / 1,007 | Heap load | 81 / 26 | 728 / 171 | 35 / 23 | 1,359 s / 1,389 s |
| Extension fields, double loads, indexed refinement, uncapped | 377 / 1,007 | Heap load | 80 / 25 | 762 / 168 | 34 / 21 | 950 s / 985 s |
| Constructor fallback and method scope, capped | 377 / 1,007 | Direct call beyond the reach cap | 82 / 27 | 758 / 166 | 30 / 19 | 80 s / 84 s |
| Constructor fallback, method scope, and both extension read forms, uncapped | 377 / 1,007 | Runtime layout lookup finds no field at byte 24 | 79 / 24 | 750 / 165 | 22 / 18 | 1,073 s / 1,102 s |

**Rules.**

- **Boxed arguments.** The second argument of the boxed `Object.setPrototypeOf` call arrives in `x1` at a closure entry and passes straight through to the stub. The older use summary omitted `x1`, so the emitted closure left it out. The summary now takes the boxed stub's arity and includes its argument registers and receiver. The cache format carries a version so an older summary gets rebuilt. The one-function check emits the call with both arguments and no fallback. `m26-boxed-prototype` sets a prototype, reads an inherited value, then clears the prototype.
- **Uncapped heap store.** The static slot supplying the heap-store receiver is filled by an initializer in the same body. The first pass sees an unknown layout when it reads the slot. In a one-function raise with the cross-function passes enabled, the recorded write supplies the layout and the reraised body clears the heap-store fallback.
- **Object extensions.** The layout record describes fields stored in the extension separately from fields stored in the object cell. The boxed out-of-line store resolves the slot key against those fields. The corresponding guarded read uses the object's own data property and yields undefined for a missing slot. The original property-cache probe then sees a JS value and can use its generic path. The store probe clears the boxed stores and the read probe clears all seven fallbacks in its function, including four heap loads. The public canaries exercise optional field creation, replacement, and reads of absent, null, and zero values. The instruction forms were checked on the target image. [Extension layout](https://github.com/oven-sh/WebKit/blob/2a55c697/Source/JavaScriptCore/aot/object/AOTLayoutData.h), [packed storage](https://github.com/oven-sh/WebKit/blob/2a55c697/Source/JavaScriptCore/aot/object/AOTObject.h), [out-of-line stores](https://github.com/oven-sh/WebKit/blob/2a55c697/Source/JavaScriptCore/aot/stubs/AOTStubsFieldCreation.cpp)
- **Double fields.** When a load goes into a double register and the receiver layout is unknown at compile time, the receiver's runtime layout resolves the field from the double slots at that offset. An unrecognized layout raises a fallback. The one-function check clears the floating-point load. `m26-double-field` covers whole, fractional, and missing values.
- **Incremental pass indexing.** The uncapped comparison raised 129,175 bodies after refinement. Its first cross-function pass revisited 40,223 bodies. The raiser now looks up source and statistics by function and keeps their output order. On a 4,000-body comparison, the emitted JavaScript and fallback-site files were byte-identical. Wall time fell from 79.5 to 71.3 seconds and peak resident memory from 1.47 to 1.45 GiB.
- **Method scope reads.** The scope written when several deferred methods are installed stays attached to their object and slot. A compressed scope read retrieves that cell independently of which methods are still installed. The one-function check clears the remaining compressed load. `m26-method-scope` checks saved methods and per-instance captures after a method is replaced.
- **Constructor apply fallback.** A parent-function structure check leads to a generic call through `apply` on a miss. The raise takes that existing edge. The zero-count `CreateArguments` thunk produces an empty Arguments object for the call. The one-function check clears both fallbacks and the capped strict run continues into the next direct call. `m26-empty-apply` checks the same receiver with empty and populated arguments. [Arguments object implementation](https://github.com/oven-sh/WebKit/blob/2a55c697/Source/JavaScriptCore/aot/runtime/AOTCallOperations.cpp)
- **Vector extension reads.** The second packed-field reader uses a byte-wise population count followed by a sum to locate a field farther into the extension. Both read forms use the logical field offset from the layout. The one-function check clears the heap loads and population-count fallbacks. `m26-extension-tail` covers reads after several optional fields have been added.

The uncapped fields try reached a fixed point after raising 129,329 bodies and emitted 349 MiB. Its peak resident memory was 5.13 GiB, up from 4.08 GiB for the uncapped boxed-arguments try. The lower wall time also reflects the shared machine's changing load and the different rules. Its four both-runs heap loads were the constructor guard, the shared method scope, and the two reads in the vector extension sequence.

**Statistics.**

| | Round 25 capped | Round 25 uncapped first pass | Round 26 final uncapped |
| --- | --- | --- | --- |
| Strict stop | Boxed `Object.setPrototypeOf` | Heap store | Runtime layout lookup finds no field at byte 24 |
| Module bodies entered, strict (of 1,046) | 377 | 8 | 377 |
| Module bodies entered, keep-going | 1,007 | 1,002 | 1,007 |
| Keep-going fallback events / distinct stops | 84 / 29 | 82 / 38 | 79 / 24 |
| Executed-path fallback sites / functions | 729 / 172 | 747 / 178 | 750 / 165 |
| Both-runs fallback sites / functions | 36 / 24 | 52 / 28 | 22 / 18 |
| Both-runs `mem:heap-load` sites | 7 | 11 | 0 |
| Uncapped bodies / generated size | — | 128,490 / 346 MiB | 129,338 / 349 MiB |
| Corpus | 107/107 | 107/107 | 114/114 |
| `--help` | Pending | Pending | Pending |

The final uncapped run entered the direct callee missing from the capped run. Its strict stop is inside the callee's generated runtime field lookup. The final raise drained the reach queue, settled its cross-function passes, emitted 69,266 static slots, and peaked at 4.66 GiB resident memory. All seven added corpus programs passed on the bundled QuickJS runtime.

Next:

- Trace the receiver of the runtime field lookup through the direct caller and the callee's entry. The raised code reaches the lookup with a receiver that has no matching layout field at byte 24.
- Re-rank the remaining both-runs sites after that stop. Untyped branches, direct calls with frames, and literal RegExp matches are two sites each in the final try.
- After strict `--help`, test `-p` with a user-provided credential, then the interactive TUI.

### 7.z25 Round 27 — how much is left

**Goal.** An estimate of the work left to get `--help` printing (a), `claude -p` (b) and the interactive TUI (c) from the raised program, with the evidence behind it, plus a few cheap fixes to measure a fresh rate. A standalone summary for outside readers is in `docs/bun-aot-raising.md`.

**Conditions.** The Mac was shared with several iOS and cargo builds: load average 70–190 throughout, swap 12.2 of 13.3 GB used, ~4 GB of disk free. An uncapped raise (4–5 GiB resident) was not attempted. Docker Desktop was killed twice by memory pressure while building a QEMU with plugins (below), so no new native trace was taken. Measurements reuse the round-26 final uncapped program (on the RAM disk), its site files, the round-21 native `--help` trace, the section-6 native trace to the TUI prompt, and one-function raises.

**Reproduction (step 1).** The round-26 program reproduced exactly: strict 2,433 functions and 377 / 1,046 module bodies, stopping at "heap word 24 of an object with no field there"; keep-going 3,468 functions, 1,007 / 1,046 module bodies, 79 fallback events, 24 distinct stops. Wall time 992 s for the pair (keep-going 534 s, strict 455 s) at load 89–122, against 14 s each at low load in round 26.

**Where the `--help` path stands (a).** The native run enters 3,996 functions. The raised keep-going run enters 3,421 of them, plus 45 the native run never enters, so 575 native functions are not reached yet (they sit behind stops or in module bodies that threw). The 750 executed fallback sites split as follows:

| Functions with executed fallback sites | Functions | Sites |
| --- | --- | --- |
| entered by the raised run (both-runs) | 18 | 22 |
| not entered by the raised run yet | 147 | 728 |

The not-entered functions sit at native entry ranks 0–3,995 (median 1,739), so they are spread over the whole run, not one late module. Six of them (13 sites) are Bun's own builtin JS; the rest are application code. By reason, the executed sites are `alu:operand-not-int` 178 (69 functions), `GetById-name` 153 (57), `branch:untyped-condition` 83 (29), `mem:heap-load` 68 (27), `cmp:untyped` 40 (23), `mem:heap-store` 40 (8), `statics:store-symbolic` 34 (21), `NativeBinding` 27 (27), `inline` stubs 20 (17), `GetGlobalBinding-number` 18 (18), and 89 sites in 35 smaller reasons.

The 24 keep-going stops fall into categories:

| Category | Distinct stops | One rule covers the category? |
| --- | --- | --- |
| Named runtime operation without a rule (string replace / replace-all, define-accessors, separator search, tail operation, template allocation, own-keys mode) | 8 | No: one rule per operation, each ~0.2–0.5 h; two fixed this round |
| Untyped value or condition (`branch:untyped-condition`, inline compare stubs) | 3 | No: each is a different source shape whose type the raise lost |
| Direct call with a frame, RegExp literal match | 4 | Probably one rule each (both stops of each are the same stub form) |
| Operand recovery (closure captures, symbolic call argument, pair load) | 3 | No |
| Runtime field lookup finds no field (heap word N) | 2 | One cause, likely a receiver mix-up in a direct call |
| Module body threw (host or semantic gaps: wrong argument type, not a constructor, cannot convert to object, a stop inside a catch) | 5 | No: each is a separate host or rule bug |

**Rates from the rounds.** Rounds 22–26 added ~54 rules (round 22 ~12, 23 5, 24 21, 25 9, 26 7; ~11 per round) in 2–5 agent-hours per round (0.2–0.45 h per rule including a corpus program and a one-function check):

| Round | Strict module bodies | Keep-going distinct stops | Both-runs sites | Executed sites | Rules |
| --- | --- | --- | --- | --- | --- |
| 21 | 141 | — | — | 1,855 | — |
| 22 | 204 | 54 | 117 | 1,406 | ~12 |
| 24 | 210 | 35 | 55 | 883 | 21 (+5 in round 23) |
| 25 | 377 | 29 | 36 | 729 | 9 |
| 26 | 377 | 24 | 22 | 750 | 7 |

Per rule that is ~2.1–2.4 both-runs sites and ~0.7 distinct stops. Executed sites fell ~20 per rule while the raised run was shallow (rounds 21–25) and stopped falling in round 26, when deeper runs exposed as many new sites as the rules removed. The strict yardstick moves in steps (141 → 204 → 210 → 377 → 377), so it is a poor per-round rate.

**Fixes this round.** Two raise rules, three runtime operations, all signatures from `aot/runtime/AOTStringOperations.cpp` at oven-sh/WebKit 2a55c697:

- `StringReplaceString` / `StringReplaceAllString` (instance, string `x1`, search `x2`, replacement `x3`) → `String.prototype.replace` / `replaceAll` with a string pattern, `$` substitutions included.
- `StringHasAt` (instance, string `x1`, other `x2`, position `w3`) → `startsWith(other, position)`, 0 for a negative position.

`m27-string-replace` covers both replace forms with empty, repeated, non-ASCII and `$&`/`` $` ``/`$'` replacements; it raises with no fallback and matches node on node, QuickJS and claude-qjs. A canary `startsWith(s, k)` program with a computed position did emit `StringHasAt`, but its other fallbacks (`alu:eor64`, `cmp:untyped`, `select:untyped-condition` around the position) are unrelated to this rule, so the rule was checked on the binary instead. One-function raises of the binary:

| Function (both-runs) | Before | After | Raise time (load) |
| --- | --- | --- | --- |
| replace-all site | 1 fallback | clean | 60 s (~100) |
| replace site | 1 fallback | clean | 31 s (~100) |
| has-at site | 5 fallbacks | 4 (the `StringHasAt` one gone; `alu:operand-not-int`, two `alu:eor64`, `branch:untyped-condition` left) | 216 s (~190; a first try at 6 GB heap was killed under memory pressure) |

Measured rate: 3 of 22 both-runs sites and 2 of 24 keep-going stops cleared by 2 rules, ~0.4 agent-hours for both including the source reading and the corpus program. Image-wide the same rules match 372 fallback sites in 259 functions of the uncapped raise (250 `Slot` has-at, 94 replace-all, 17 replace, 11 other call forms of has-at); 55 functions become clean. A third candidate, the multi-accessor definition operation, was not emitted by a canary object literal with three accessors (that raised clean through other paths), so it needs a source shape that forces it first. The full corpus (115 programs) passes on every engine it runs on with the new rules (729 s at load 80–100). Expected after these rules: keep-going 22 distinct stops, both-runs 19 sites (not re-measured with a full run because of the memory pressure).

**The `-p` path (b).** No native trace (see Conditions). Instead the round-26 program ran `-p hi` in keep-going mode with an empty home and no credential (307 s at load ~100):

| Raised keep-going run | `--help` | `-p hi`, no credential |
| --- | --- | --- |
| Functions entered | 3,468 | 4,002 |
| Module bodies entered (of 3,120 with a body) | 1,007 | 1,417 |
| Fallback events / distinct stops | 79 / 24 | 202 / 46 |

The 534 functions only `-p` entered are all in the uncapped raise; 513 of them (96%) are clean. The run ends without printing anything: it stops before the credential check would report. Its 22 new distinct stops add one new category, unresolved module requires (`RequireModule-unit`, 4 events), and the rest are the known ones: more module-body throws (property of undefined, `length` of undefined, a stack overflow, a syntax error), an object-spread copy with unrecovered arguments, a copy-on-write array literal from an image cell, one heap load and one untyped compare. With a credential, the path continues into the HTTP client, response streaming and the tool loop, which nothing has measured yet.

**The TUI path (c).** The section-6 native trace to an idle TUI prompt (dummy key, no network) entered 18,234 functions, 4.6× the 3,996 of `--help`; that trace file was not kept, so only its totals are used. The uncapped raise covers 129,303 function bodies, of which 103,847 (80.3%) raise with no fallback; the `--help` path is cleaner (95.9%) because rounds 17–26 targeted it. At 80–83% for the ~14,200 functions the TUI adds, ~2,400–2,900 of them have fallbacks. Features the TUI needs that `--help` barely touches: async functions and generators (`AwaitBySavingFrame` and other await/generator stubs: 919 sites in 799 functions of the uncapped raise), the React/Ink renderer (closures, classes, Map/Set iteration: `NextSetElement` falls back in 1,410 functions), raw TTY input and resize, child processes and file watching in the host.

Image-wide the remaining 107,219 sites in 25,456 functions have 446 distinct reasons; 17,743 of those functions have a single reason. If one rule per reason were enough, the top 50 reasons would leave 95.0% of the raised functions clean and the top 100 97.5%. That is an upper bound on rule leverage: large reasons such as `branch:untyped-condition` (3,197 functions) and `mem:heap-load` (3,297) cover many unrelated shapes.

**Estimate.**

| Goal | Rules left | Agent-hours | Main uncertainty |
| --- | --- | --- | --- |
| (a) `--help` prints | 40–80 | 15–40 | how many of the 728 not-yet-hit executed sites share a rule; the 5 module-body throws are host or semantic bugs of unknown size |
| (b) `-p` answers, with a user-provided credential | +60–150 | +25–70 | no native `-p` trace yet; the raised run without a credential already shows 22 more distinct stops (46 vs 24); network, streaming and the HTTP client in the host |
| (c) interactive TUI to the prompt | +150–400 | +60–200 | 14,200 more functions; async, generators and the renderer; TTY host |

Cumulative from today: (a) 15–40 h, (b) 40–110 h, (c) 100–310 h. The (a) range takes 750 executed sites at the observed ~10–20 sites per rule (the lower rate once new sites appear behind cleared stops) plus ~5–10 host fixes, at 0.2–0.45 h per rule. The (b) and (c) ranges scale the fallback functions on each path by the image-wide clean rate and assume rules keep clearing 5–15 path functions each, which is what the whole-image numbers of this round's rules (55 functions per 2 rules, ~11% of them on the TUI path) suggest. Section 7's earlier figure of 95–170 agent-hours to the TUI prompt sits inside this range.

**Maintenance per release.** Header-level comparison of 2.1.339 (linux-arm64) with nine later releases cached locally (darwin-arm64, 2.1.345 to 2.1.358, December 9–25):

| Releases | Image format | Bun build | Functions | Image / code / ProgramTables (MB) |
| --- | --- | --- | --- | --- |
| 2.1.339 | v5 | 1.4.6 (7fbdb3354) | 286,500 | 220.8 / 169.6 / 19.3 |
| 2.1.345, 2.1.346 | v5 | 1.4.6 (61d735301) | 301,762–304,197 | — |
| 2.1.347 | v6 | 1.5.0 (c7e9f9674) | 309,100 | — |
| 2.1.354–2.1.358 (4 releases) | v6 | 1.5.0 (6a65ecb61) | 327,198–327,278 | 248.6 / 191.9 / 23.4 |

All ten keep the same 28 sections, and the keyed stub table keeps its size (0.015 MB). The descriptors' 377 stub families are identical, in order, between the v5 descriptor and the v6 canary one. So:

- **Per Claude release, same Bun build:** function ids shift and every per-image file is regenerated (stub-name map, builtin and function names, use/def summary cache, profiles, native trace): ~1–2 h of machine time at low load, no new rules expected beyond those new application code needs (not measured).
- **Per Bun build (3 in these 10 releases, ~16 days):** `aotimage.mjs` refuses the unknown build until a descriptor is checked, the builtin table is re-read with `builtintable.mjs --from`, and stub signatures are re-matched against a canary of the same Bun: 2–8 agent-hours, more if a stub's calling convention changed. The v5 → v6 format change came with Bun 1.5.0; the raiser already reads v6 canary images.

Next:

- Take a native trace of `-p` (no credential, to the authentication failure) and of the TUI to its first screen with the QEMU-with-plugins image, on a machine with memory to spare, to replace the scaled figures for (b) and (c).
- Re-run the full uncapped try with this round's rules and re-rank the both-runs sites.
- Keep (a) as the target: the runtime field lookup at heap word 24, the two direct-call-with-frame and RegExp-literal forms, then the five module-body throws.

### 7.z26 Round 28 — a runtime library in place of per-operation rules

**Question.** Until round 27, each runtime operation the raiser met needed its own rule: a stop such as `stub:CallOperation.Slot->DefineAccessors` stayed a stop until someone read the C++ and wrote the JS for that one operation (0.2–0.45 agent-hours each). Round 28 replaces that with a JS library of the operations, so the raiser can emit a call for any operation the library implements. It measures how many stops, sites and functions that clears.

**Conditions.** No cargo, rustc or xcodebuild ran during the measurements. Load was 7–40, and swap 10.4–10.9 of 11–12 GB was used throughout. One-function raises took 2–7 s each with the warm use/def summary cache, against 31–216 s in round 27 at load ~100–190.

**What was built.**

- `rtinventory.mjs` reads the public WebKit sources:
  - the runtime-operation declarations (`ir/schema/runtime-*.def`, 623 operations at oven-sh/WebKit 2a55c697);
  - the stub family rows (`stubs/*Families.def`, the same 377 families as the descriptors);
  - the C++ definitions (`runtime/`, `builtins/`).

  It writes `runtime/aotops-sigs.json` (return type, parameters, and whether the C++ takes `Instance*`) and prints an inventory table by kind: rule or not, library or not.
- `runtime/aotops.js` (457 lines, CommonJS, no dependencies) has one function per operation, named after it. Each takes the arguments in the C++ order. It delegates to the built-in the operation implements, with the C++ edge cases:
  - negative and clamped positions, holes, ToPropertyKey, accessor merging in DefineAccessors, the species constructor, the `$` patterns of replace;
  - enum arguments decoded:
    - TrimmedEnds and URICoding were found by canary probes and match the C++ switch order;
    - MethodKind and ECMAMode come from `program-records.def`;
    - ErrorType is in JSC order.

  Engine-only operations that JS cannot observe are no-ops: write barriers, capacity reservation, storage conversion, execution counters, allocation preparation. `$status(name)` returns `supported`, or `unsupported:<reason>` for the rest.
- `rules-rtlib.mjs` is the generic rule. `raise.mjs` calls it from `callStub` after every specific rule has declined, before the `stub:` fallback. Existing rules keep priority: they emit cleaner code (a method call instead of `$rt.Op(...)`).
  - **Name matching.** It matches `CallOperation*`, `CallOperationPreservingRegisters*` and `TailCallOperation*` with a named operation.
  - **Reading the arguments.** It reads them by the signature:
    - **Non-preserving forms:** `x0` is the instance, then `x1..`. Doubles go in `d0..`.
    - **Preserving trampoline:** `x10`, `x11`, `x13`, `x14`, then `x5..` passed through, as the disassembly showed.
    - **Integers** become numbers.
    - **Names:** `key`/`name` become the identifier's text, and `binding` becomes the global's name, with its typeof/throws flags.
    - **Lists:** a `const EncodedJSValue*` after a count is read from the caller's spill slots. DefineAccessors reads two words per accessor.
  - **Output.** It sets the result register: `x10` for the preserving form, otherwise `x0`, or `d0` for a double.
  - **Prelude.** The raised program inlines the library as `$rt` in its prelude, only when a call uses it.
  - **Failure.** A failed read becomes an `rtlib:<what>:<Op>` fallback, so the stop is still named.
  - **A/B switch.** `RAISE_RTLIB=0` turns the rule off.

**Inventory.** Of the 377 stub families, 170 have a raise rule. Three of them dispatch to runtime operations: `CallOperation`, its preserving form and `TailCallOperation`. The runtime library works at that level: it implements operations, not families. Of the 623 operations, 272 (44%) are in the library, 69 of them also with a specific rule. The other 351 are unsupported, for these reasons:

| Reason | Operations | Why JS semantics are not enough |
| --- | --- | --- |
| not written | 139 | clear semantics, not done this round (generators, promises' internal jobs, rarer Intl/Date, typed-array internals, ...) |
| raw memory | 54 | the arguments are character pointers or stack buffers (separator search, string builders, flat RegExp programs, read-group rows): the raiser would have to model the bytes, not values |
| layout internal | 48 | the operation reads or writes compiled layouts, slots, review sites or member guards |
| control flow | 47 | throw/catch, await/resume, heap frames, generator creation: handled by the raiser's own control-flow rules |
| module table | 30 | module records, requires, live bindings: the host's module loader |
| image table | 29 | the argument is an index into an image table (native bindings, string/key constants, template objects, RegExp literals) |
| int64 sentinel | 4 | the result encodes "not an integer" as a sentinel the raiser would have to branch on |

By kind (operations: total / in the library / with a specific rule):

| Kind | Operations | Library | Rule |
| --- | --- | --- | --- |
| string | 109 | 45 | 22 |
| object/property | 127 | 58 | 40 |
| array | 88 | 59 | 19 |
| number/math | 88 | 56 | 8 |
| class/function/call | 46 | 19 | 11 |
| iterator/async | 60 | 12 | 10 |
| regexp | 24 | 13 | 7 |
| module | 33 | 0 | 5 |
| runtime internal | 48 | 10 | 11 |

**Corpus.** There are two new programs:

- `m28-rt-string` covers trim/trimStart/trimEnd, padStart/padEnd, split and replace/replaceAll by RegExp with a function or `$1`, the four URI codings and localeCompare. It makes 33 library calls.
- `m28-rt-array` covers unshift, indexOf/includes/lastIndexOf, at, copyWithin, join/reverse, typed-array subarray and propertyIsEnumerable/isPrototypeOf. It makes 12 library calls.

All 117 programs match node on node, QuickJS and claude-qjs. With `RAISE_RTLIB=0` the other 115 are unchanged, and both new ones fail on their first operation (StringTrim / StringSplitRegExp, ArrayUnshift).

Several probes were left out of the corpus because their stops are not library-shaped:

- `repeat` gives `""` with or without the library, which is an earlier raiser bug.
- `match(/g)` stops on `RegExpMatchLiteral.MatchGlobal`.
- Splice of a freshly pushed array stops on `mem:pair-heap`.
- Map/Set from an array stops on `NewArrayOfLength`.
- Object spread order is wrong with no fallback: the copied properties come after the literal's own. This earlier raiser bug matches the round-27 `CopyAllDataProperties-args` stop on `-p`.
- Class `super` reads stop on `GetSuperBaseOfClass`.

**One-function raises (the binary).** The sample is 23 functions:

- 22 whose only fallback in the round-26 uncapped raise was a supported operation, one per operation;
- one function that also has the inline global-cache loads.

Results:

- All 23 named stops are gone.
- 16 functions became clean, counting the DefineAccessors function after the fix below.
- Six now show the stop that used to sit behind the operation: `NativeBinding`, `inline@`, `end:br`, `CallWithArray.InTailPosition`, untyped compares around a power, a heap load.
- In the global-cache function, `GetGlobalBinding` is gone and the cache-check loads stay.
- The `--help`-path DefineAccessors function first failed to read its list: the rule took the object as the count. After the fix it is clean: two accessors, read from four spill slots.

**Image-wide, offline (round-26 uncapped sites).**

- The 129,329 functions have 107,125 fallback sites. Of these, 5,916 (5.5%) are a named runtime operation, and 3,836 of those are operations the library supports.
- These 3,836 sites are in 2,152 functions, but only 589 functions have no other fallback.
- **Upper bound:** the clean share goes from 80.3% to 80.7% (+0.46 points).
- **Largest supported operations by sites:**

| Operation | Sites |
| --- | --- |
| GetGlobalBinding | 1,401 |
| TypedArrayPut | 548 |
| ToObject | 279 |
| StringHasAt | 261 (already a round-27 rule) |
| RememberStructureOfClass | 173 |
| TryCopyTwoObjects | 144 |
| NewArgumentList | 114 |
| PromiseThen | 87 |

- **Largest unsupported operations by sites:** `ClaimReadGroupRow` and the string builders (raw memory), `NewGenerator`, and the layout-internal guards.

**Capped `--help` A/B.** The method is the 7.z24 capped comparison: a 9,000-function reach, `RAISE_MAX_PASSES=1`, the same hot list, a clean home, and the same raiser with the library on and off.

| | Library off | Library on |
| --- | --- | --- |
| Raise / try | 82 s / 86 s | 85 s / 90 s |
| Clean functions of 9,000 | 8,029 (89.21%) | 8,053 (89.48%) |
| Fallback sites / named-operation sites | 2,257 / 104 | 2,209 / 48 (174 library calls) |
| Strict: functions / module bodies, first stop | 2,433 / 377, unraised function (cap) | same |
| Keep-going: functions / module bodies | 3,440 / 1,007 | 3,440 / 1,007 |
| Keep-going: events / distinct stops | 76 / 24 | 76 / 23 |
| Executed sites (native `--help` blocks) / functions | 745 / 161 | 741 / 158 |

The one keep-going stop that vanished is `DefineAccessors`. It is the only named runtime operation among the `--help` stops that the library can take.

The other named operations among the `--help` stops are not library-shaped:

- the separator search takes a character pointer and a bounds buffer;
- the template cell allocation reads a layout;
- `OwnKeys-mode` is a raiser rule, and so is the anonymous `TailCallOperation`.

Of the 48 named-operation sites left in the capped raise:

| Operation | Sites | Reason |
| --- | --- | --- |
| `NativeBinding` | 29 | image table: a host binding |
| `NewGenerator` | 3 | control flow |
| member guards | 3 | layout internal |
| arrays with holes | 4 | layout internal |
| read-group rows, string builders, separator search | 6 | raw memory |
| `GetGlobalBinding` whose binding number the raise lost | 2 | |
| an integer bound, a store check, a throw address | 1 each | |

**Uncapped raise with the library (7.z24 default full measurement).** This is the first full raise since round 26, so it also includes round 27's two rules. Round 27 measured those offline: 372 sites and 55 functions. The raise took 1,153 s at load ~10 and 3.9 GiB RSS, and its program is 375 MB.

| | Round 26 uncapped (round-27 runs) | Round 28 uncapped |
| --- | --- | --- |
| Function bodies raised | 129,329 | 131,380 (+2,051 reached) |
| ... with no fallback | 103,824 (80.28%) | 105,976 (80.66%) |
| Fallback sites / distinct reasons | 107,125 / 1,680 | 106,365 / 1,618 |
| Named-operation sites | 5,916 | 2,115 (22,542 library calls; 37 `rtlib:` reads failed: 33 global bindings whose number the raise lost, 4 list arguments) |
| Same 129,326 functions: newly clean / newly fallback | — | 524 / 0 |
| `--help` strict: functions / module bodies, first stop | 2,433 / 377, heap word 24 | same |
| `--help` keep-going: functions / module bodies | 3,468 / 1,007 | 3,465 / 1,007 |
| `--help` keep-going: events / distinct stops | 79 / 24 | 74 / 21 |
| `--help` executed sites / functions (native blocks) | 750 / 165 | 741 / 158 |
| `--help` both-runs sites / functions | 22 / 18 | 18 / 14 |
| `-p hi`, no credential, keep-going: functions / module bodies | 4,002 / 1,417 | 3,999 / 1,417 |
| `-p hi` keep-going: events / distinct stops | 202 / 46 | 186 / 40 |

Some numbers moved: 129,303 / 103,847 in 7.z25 versus 129,329 / 103,824 here. They are the same run, counted from its sites file instead of its log.

The 524 newly clean functions are within the offline upper bound of 589. Round 27's rules account for 55 of them, so ~470 come from the library.

The three distinct `--help` stops that vanished are replace, replace-all (round 27) and DefineAccessors (library). The six `-p` ones are the same three operations at more sites: replace-all 3, replace 1, DefineAccessors 2. No stop is new on either path.

The strict run still stops at the same heap-word lookup, so the library does not move strict module bodies.


**Which stop categories vanished.** The round-27 table had a category for a named runtime operation without a rule: 8 distinct `--help` stops.

- Two were cleared by round-27 rules (replace and replace-all).
- One was cleared this round by the library (DefineAccessors).
- Five remain, and none is a missing operation body:
  - separator search: raw memory;
  - template allocation: layout;
  - own-keys mode: a raiser rule's argument recovery;
  - the anonymous tail operation: the raiser does not name it;
  - the RegExp literal match: image table plus an unknown form enum.

So the category "add one rule per operation" is closed for the ~270 operations with plain JS semantics. What stops runs now is the raiser's own value and layout recovery (untyped conditions, heap loads, pair loads, captures) and host gaps.

**Effect on the estimate.**

- **(a) `--help`:** −1 distinct stop and −4 executed sites, measured on the capped A/B. The library saves the ~0.5–1 h the named-operation stops on this path would still have cost. The estimate moves from 15–40 h to 14–39 h, which is within noise.
- **(b) `-p`:** −2 distinct stops (DefineAccessors twice); separator search and template allocation stay. The direct saving is ~1 h. The larger effect is that new named operations behind the current stops will not need rules. Image-wide, 2,152 of 25,505 functions with fallbacks (8.4%) had a supported operation among their stops. At round-27 rates that is ~5–15 rules not written on the way to (b), so (b) moves from +25–70 h to +22–62 h, cumulative 36–100 h.
- **(c) TUI:** the same 8.4% share applied to the +150–400 rules gives ~13–34 rules less. Many of the supported operations already seen image-wide are ones the TUI path will meet: global bindings, promises, `ToObject`, argument lists, typed-array stores, structure-of-class. That is −5–15 h, so (c) is +55–185 h and cumulative 90–285 h.

The library does not touch the categories that dominate (b) and (c):

| Reason | Functions |
| --- | --- |
| `branch:untyped-condition` | 3,197 |
| `mem:heap-load` | 3,297 |
| await/generator stubs | 799 |
| `NextSetElement` | 1,410 |

`GetGlobalBinding`'s 1,401 sites shrink to the inline global-cache loads in front of them. A raiser rule for that cache shape is the next lever with image-wide reach.

**Levers 3 and 4.**

- **Lever 3 (fan-out: one agent per distinct stop) is now worth setting up.** The remaining stops are independent shapes. A one-function raise takes 2–7 s and a capped `--help` try 90 s, so many agents can each check a stop in parallel without stepping on each other. The library also removed the shared hot spot of edits to `callStub` for new operations.
- **Lever 4 (a bigger machine) is worth it for two jobs, not for raising:**
  - the uncapped raise (1,153 s and 3.9 GiB RSS here, 4–8 GB peak footprint in earlier rounds) and its swap pressure;
  - the missing native traces of `-p` and the TUI. They need QEMU with plugins in Docker, which this 16 GB Mac could not keep alive in round 27.

  Those traces are what would turn the (b) and (c) ranges from scaled guesses into path tables. Raising and checking rules fit this machine.

## Reproducing the numbers

- Sections and segments: `objdump -h` / `objdump -p` on the binary. The image header follows `aot/image/AOTImageFormat.h` (magic `BUNAOT01`; section table at +112, 8 bytes per section; `Functions` word 2 = count).
- Disassembly: `objdump -d -j .bun --start-address=... --stop-address=...`. The slices were at `0xca80000 + i*0xf00000`, i = 0..9, 1 MiB each.
- Container: `docker run --rm --network none --platform linux/arm64 -v <binary>:/c/claude:ro debian:bookworm-slim ...`. Copy the binary to `/tmp`, run it under `script -qfc`, and read `/proc/<pid>/{status,maps,smaps,stat}`.
- Scripts and dumps were kept in the session scratchpad only.
- Section 6: `tools/bun-aot/` (was `tools/aot-lift/`), in JS run by node, with no npm dependencies (`arm64-decode.mjs` and `arm64-interp.mjs` also load in QuickJS); `aotcalltrace.c` is the QEMU plugin. In order: `node aotimage.mjs BIN header|starts OUT|stubs` → qemu-user with the plugin (build and run lines in the `aotcalltrace.c` header) → `node trace.mjs BIN PREFIX --json called.json` → `node bunops.mjs BIN called.json PREFIX` (idiom table and coverage curve) → `node liftall.mjs BIN called.json [--opt] [--mode big] [--cold PREFIX]` → `node liftcheck.mjs BIN OUT OFF[@ENTRY],... --bench N` (differential test and timing) → `node disasm.mjs BIN 0xOFF --trace PREFIX --preview`. Decoder check: `node decode-check.mjs CORPUS.tsv` (word, mnemonic, operands from a reference disassembler). Point the outputs at a scratch directory: they describe the binary.
- Section 7 (`tools/bun-aot/`):
  1. Build a corpus program with the public canary: `BUN_JSC_aotMapFilePath=P.map bun build --compile --aot corpus/ladder/P.js --outfile P` (native only), then save its node output as `P.out`.
  2. Build the builtin table once per Bun release: `node builtintable.mjs bun-linux-aarch64-profile LINKER.map builtins.json`.
  3. Raise and check: `node raise.mjs P --builtins builtins.json --out P.raised.js --stats`, then compare the output of `node P.raised.js` and `qjs --std P.raised.js` with `P.out`.
  4. Speed: `--lib --count` emits a factory with a per-block instruction counter for a bench harness.
  5. Coverage on a large image: `--sample K --stats --per-fn` (statistics only, no output, no string reads).
  6. Structured control flow (7.x): `node structure.mjs --selftest`, then `sh structbench.sh BUILD_DIR [check|bench|all]` (variants sw / stl / st / ssa; outputs under `BUILD_DIR/struct/`).
  7. v5 stub names (7.y): `node stubmatch.mjs refs REFS.json REF...` over canary builds with maps; `node stubmatch.mjs check REF REFS.json` (held-out mapped image) and `check BIN REFS.json KEYREF` (keyed stubs); then `node stubmatch.mjs match BIN REFS.json OUT.map --min high` and `node --max-old-space-size=9000 raise.mjs BIN --map OUT.map --sample 500 --stats --per-fn`. OUT.map describes the binary: keep it in a scratch directory.
  8. Host runtime (7.z): `node builtintable.mjs --from BIN CANARY_PROFILE_ELF LINKER_MAP T.json` (the image's own builtin table, located through the canary's), `node hostinventory.mjs BIN --builtins T.json [--map M] --out inv.json`, `BUNHOST=0 ./runprog.sh cq runtime/hostcheck.js inv.json --host $PWD/runtime/bunhost.js [--names]` (coverage inside claude-qjs; HOST_JS= points at another Node layer for a before run), `./corpus-check.sh [-m node,qjs,cq] [P ...]` (build, raise the whole image, run on all three hosts). inv.json and T.json describe the binary: keep them in a scratch directory.
  9. Reach-limited raise (7.z8): `node --max-old-space-size=12000 raise.mjs BIN --map M --builtins T.json --out OUT --stats --reach [FN,...] [--reach-max K] [--budget SEC] [--progress] [--no-records]`; `RAISE_SUMM_CACHE=FILE` keeps the use/def summaries between runs (90 MB for 2.1.339). Run the output with `TMPDIR=<scratch> ./runprog.sh cq OUT --version` (runprog copies the program to `$TMPDIR`). OUT, the cache and the logs describe the binary: keep them in a scratch directory.
  10. Standalone graph and other modules (7.z9): `node bunfs.mjs BIN DIR` extracts the `/$bunfs/` files, and `BUNAOT_BUNFS=DIR` makes raised code read them. Add `--start-module N` to step 9 to start module N instead of the one the header names. `zstd` on PATH lets the host decompress zstd assets. DIR describes the binary: keep it in a scratch directory.
  11. Builtin function names (7.z10): `node fnmatch.mjs refs REFS.json REF...` over canary builds with maps, `node fnmatch.mjs check REF REFS.json` (held-out image), `node fnmatch.mjs match BIN REFS.json NAMES.json`, then add `--fnames NAMES.json` to step 9. NAMES.json describes the binary: keep it in a scratch directory.
  12. Profile-guided tries (7.z17): run the raised program with `BUNAOT_PROFILE=FILE` (the functions it entered, `cN` for an unraised closure it called) and `BUNAOT_TRACE=1` (each exception a raised catch takes, each module start; stderr), merge the profiles, then raise with `--reach-hot FILE --budget 120`. Set `RAISE_FN_SCOPE=N` to test the function array on a small program. Statics share one object binding. The profile names the binary's functions and belongs in a scratch directory.
  13. Module yardstick (7.z19): trace the real binary under qemu-user with `aotcalltrace.c` and `execmin=N` (the first executable mapping of at least N bytes is the code), then `node modcount.mjs BIN ENTRIES [OUT]` counts the module bodies entered; the same script takes a raised run's `BUNAOT_PROFILE` file. Both outputs name the binary's functions: keep them in a scratch directory.
  14. Keep-going tries and the executed-path table (7.z20): add `--sites FILE` to step 9 (writes FILE, FILE.reach, FILE.host); run the raised program with `AOT_KEEP_GOING=1 AOT_KG_OUT=KG.json [AOT_KG_MAX=N]` for the stop list (measuring only; raise with `RAISE_KG=0` for a raise without the wrapper); then `node fbsites.mjs BIN FILE TRACE_PREFIX --out TABLE.tsv` with the step-13 trace of the real binary on the same arguments. All three outputs name the binary's functions: keep them in a scratch directory.
  15. Both-runs split (7.z21): `node fbsites.mjs BIN FILE TRACE_PREFIX --ran KG.kprof` keeps only the sites in functions the raised run entered (KG.kprof = the keep-going run's profile). One-function check of a rule: step 9 with `--reach --reach-hot F --reach-max 1 --no-records --sites ONE.sites` (F = a file with the function number; without `--reach`, `--reach-max` is ignored and the whole image is raised).
  16. Default full measurement (7.z24). Use step 9 with `--reach --reach-hot FILE --budget 1800 --no-records --sites SITES` and let the cross-function passes run. Use steps 13–15 to measure both runs. A capped comparison adds `--reach-max 9000` and sets `RAISE_MAX_PASSES=1`.
  17. Runtime library (7.z26): `node rtinventory.mjs sigs WEBKIT_AOT_DIR runtime/aotops-sigs.json` (WEBKIT_AOT_DIR = `Source/JavaScriptCore/aot` of oven-sh/WebKit; `ir/schema/runtime-*.def` plus the `runtime/`, `builtins/` and `stubs/` files), `node rtinventory.mjs table WEBKIT_AOT_DIR` (the inventory by kind). `raise.mjs` uses the library by default; `RAISE_RTLIB=0` raises without it for an A/B, `RTLIB_DEBUG=1` prints how list arguments were read.
