# Raising Bun AOT machine code back to JavaScript

A summary for readers who have not followed the round-by-round log in
`docs/claude-aot-translation-feasibility.md` (section 7 and 7.z1-7.z26). Status as of December 2026.

## What Bun AOT is

`bun build --compile --aot` (public in the Bun 1.4.6 canaries, used by at least one large commercial CLI since
late 2026) does not ship JavaScript. It compiles the whole bundle ahead of time with a type-directed optimizing
compiler that lives in Bun's fork of JavaScriptCore (`Source/JavaScriptCore/aot/` in oven-sh/WebKit) and links
arm64 or x86-64 machine code into the executable as an "AOT image":

- a `BUNAOT01` header with a format version (v5 and v6 seen so far) and the Bun build string;
- ~28 sections: function starts, closure words, a stub blob shared by all functions, keyed stub addresses,
  `ProgramTables` (object layouts, allocation rows, constant data, builtin cells, module records), string tables;
- no bytecode, no deoptimization metadata, almost no position tables. A compiled function calls small "stubs"
  (inline bodies in the shared blob) and runtime operations through a slot table (`x0` = the instance, arguments
  from `x1`), and reads object fields at fixed offsets taken from layouts the compiler chose.

The executable still contains the JavaScriptCore runtime, so the program runs natively. What is gone is any
JavaScript a different engine could run.

## The approach

`tools/bun-aot/` raises the image back to ordinary JavaScript that runs on node or QuickJS, using only the
binary's own tables plus public Bun/WebKit source. It is a generic tool: nothing in it is specific to one program.

1. **Read the image.** `aotimage.mjs` parses the header and sections against a versioned descriptor
   (`bun-1.4.6-v5.json`, `bun-1.4.6-canary-v6.json`) and refuses an image it does not know.
2. **Name things.** A v6 image built with `BUN_JSC_aotMapFilePath` comes with a map of stub and function
   names. A v5 image or a shipped binary does not, so `stubmatch.mjs` names its stubs by matching instruction
   signatures against canary builds that do have maps (95.6% of static stub sites with high confidence on the
   large image), `builtintable.mjs --from` reads the image's own builtin table, `fnmatch.mjs` names Bun's
   builtin JS functions, and `bunfs.mjs` extracts the embedded `/$bunfs/` files.
3. **Raise.** `raise.mjs` decodes arm64 (`arm64-decode.mjs`, our own decoder, 0 mismatches over 690k distinct
   words), recovers structured control flow, tracks a type and value per register and stack slot, and replaces
   each recognized idiom with the JS it implements: tag checks become `typeof`, shape guards become property
   reads, stubs and runtime operations become the operation (`String.prototype.replace`, `Object.defineProperty`,
   an await, a generator step, ...), Bun's frame and register conventions disappear. Each rule is checked against
   the public source of the operation and a small program compiled with the public canary. A runtime operation
   with no rule of its own becomes a call into `runtime/aotops.js`, a JS library with one function per operation
   (272 of the 623 in WebKit's schema), its arguments read by the operation's public C++ signature
   (`rules-rtlib.mjs`, `RAISE_RTLIB=0` to turn it off).
4. **Fallback, never guess.** Anything not understood becomes a named fallback (`stub:X`, `mem:heap-load`,
   `branch:untyped-condition`, ...). In strict mode the first executed fallback throws; in keep-going mode
   (`AOT_KEEP_GOING=1`) it is recorded and the enclosing call returns, so one run lists many stops.
5. **Run.** The output runs on node, on QuickJS (`qjs`), or inside a host (`claude-qjs` in this repo) that
   supplies the Bun/Node APIs the program imports (`runtime/bunhost.js`).
6. **Measure against the real thing.** A QEMU user-mode TCG plugin (`aotcalltrace.c`) records which functions
   and blocks the real binary executes for a given command line; `modcount.mjs` turns that into the number of
   module bodies entered (the yardstick), and `fbsites.mjs` intersects the raise's fallback sites with the blocks
   that actually ran.

Ground truth is our own corpus: 117 programs in `tools/bun-aot/corpus/{ladder,speed,programs}/`, each compiled with the public
canary and checked byte-for-byte against node's output on node, QuickJS and the host runtime
(`corpus-check.sh`).

## What works (numbers)

On a 220 MB image with 286,500 compiled functions (format v5, Bun 1.4.6):

| | |
| --- | --- |
| Corpus programs that raise and match node on node, QuickJS and the host (round 28 full run) | 117 / 117 |
| Function bodies raised by a whole-program reach from the entry | 131,380 |
| ... of them with no fallback at all | 105,976 (80.7%) |
| Fallback sites left in the other 25,404 | 106,365 (2,115 of them a runtime operation the library cannot take) |
| Functions the real binary enters for `--help` | 3,996 (1,046 module bodies) |
| ... raised with no fallback | 3,826 of 3,984 (96.0%; 12 are host code) |
| Raised `--help`, strict: module bodies entered before the first fallback | 377 / 1,046 |
| Raised `--help`, keep-going: module bodies entered | 1,007 / 1,046 |
| Raised `--help`, keep-going: fallback events / distinct stops | 74 / 21 |
| Raised `-p`, no credential, keep-going: functions / module bodies / distinct stops | 3,999 / 1,417 / 40 |
| Raise time, whole reach, shared 16 GB Mac | ~1,000-1,400 s, 3.9-5.1 GiB RSS, 357 MiB of JS |
| Raised code speed vs the original JS, own programs | 1.3-4.5x slower (QuickJS: 50-150x faster than a per-instruction lift) |

`--help` does not print yet. Every remaining stop is a missing raise rule or a host gap, not an unknown format.

## How much is left (estimate, round 28)

Rates measured over rounds 22-27 (`docs/claude-aot-translation-feasibility.md`, 7.z20-7.z25):

- ~11 rules per round, at 2-5 agent-hours per round.
- 0.2-0.45 h per rule, including a corpus program and a one-function check.
- On the `--help` path, each rule cleared ~2 sites that the raised run actually hit, and ~0.7 distinct keep-going stops.
- Over the whole image, a rule clears tens to hundreds of sites. Round 27 wrote 2 rules: they cleared 372 sites in 259 functions and made 55 functions clean.

Round 28 (7.z26) replaced "one rule per runtime operation" with a library of 272 operations:

- **Whole image:** 3,800 named-operation sites are gone (5,916 -> 2,115) and ~470 more functions are clean.
- **Paths:** the gain is small. The only named operations among the path stops were three: replace and replace-all (round-27 rules) and the accessor definition (the library).
- **What remains:** what stops the paths now is the raiser's value and layout recovery and host gaps. Missing operation bodies no longer stop them.

| Goal | Functions on the path | Not raised clean today | Rules left | Agent-hours | Basis |
| --- | --- | --- | --- | --- | --- |
| (a) `--help` prints | 3,996 | 158 functions, 741 executed sites (18 hit by the raised run); 21 keep-going stops | 38-78 | 14-39 | executed-path table, keep-going stops, measured rule rates |
| (b) one-shot prompt mode (`-p`) answers, with a credential | ~6,000-10,000 (no native trace yet; the raised run without a credential enters 3,999 and 1,417 module bodies) | ~400-1,200 functions; 40 distinct stops already without a credential | +55-135 | +22-62 | raised keep-going run of `-p`, image-wide clean rate, network/streaming host work |
| (c) interactive TUI to the prompt | 18,234 (native trace) | ~2,500-3,000 functions (at 80-83% clean) | +135-365 | +55-185 | trace size, image-wide clean rate and reason Pareto, async/generator share |

Totals from today: (a) 14-39 h, (b) 36-100 h, (c) 90-285 h of agent time. Against round 27 (15-40, 40-110,
100-310), the library saves ~1 h on (a), ~4-10 h on (b) and ~10-25 h on (c).

- Basis of the saving: 8.4% of the functions with fallbacks had a supported operation among their stops, and those rules no longer have to be written.
- What the ranges depend on: how many new stops appear behind each cleared one, and how much host-runtime work (Node APIs, TTY, TLS, child processes) the later paths need.
- What the library does not touch: the largest categories, untyped conditions (3,197 functions), heap loads (3,297), await/generator stubs (799) and Set iteration (1,410).

The whole-image picture says the tail is long but not open-ended: if one rule per fallback *reason* were
enough, the top 50 reasons would make 95% of raised functions clean and the top 100 97.5%. They are not enough:
`branch:untyped-condition` or `mem:heap-load` cover many different source shapes, which is why the per-path
rates above are the basis of the estimate, not this curve.

Speed is a separate question: even fully raised, the code runs 1.3-4.5x slower than the original JS, so this is
a portability tool (run the program on an engine or CPU Bun does not support), not a way to make it faster.

## Maintenance cost per release

Measured on 10 consecutive releases of the same program over 16 days (December 2026):

- Every release is a new image: the function count grew 286,500 -> 327,278 and function ids shift, so the
  per-image data (stub-name map, builtin-name table, function profiles, use/def summary cache, the qemu trace)
  is regenerated. That is ~1-2 hours of machine time and no new rules, as long as the Bun build is unchanged.
- The Bun build changed 3 times in those 10 releases (two builds of 1.4.6, then two of 1.5.0); the image
  format went v5 -> v6 once. All images keep the same 28 sections; the keyed stub table kept its size, and the
  descriptor's 377 stub families are identical between the v5 descriptor and the v6 canary one. A new Bun build
  needs a descriptor check (`aotimage.mjs` refuses an unknown build), a fresh builtin table, and a re-check of
  stub signatures against a matching canary: estimated 2-8 agent-hours, more if a stub's calling convention
  changed.
- New application code on an unchanged Bun build mostly reuses rules; the share of new reasons per release is
  not measured yet.

## Reproducing with any Bun AOT binary

All tools are node scripts with no npm dependencies. Outputs that describe a third-party binary (maps, profiles,
raised code, traces) belong in a scratch directory, not in git.

```sh
cd tools/bun-aot
# 0. a canary Bun with --aot, and your own program for ground truth
BUN_JSC_aotMapFilePath=out/P.map bun build --compile --aot prog.js --outfile out/P
node raise.mjs out/P --map out/P.map --builtins builtins.json --out P.raised.js --stats
node P.raised.js; qjs --std P.raised.js            # compare with node prog.js

# 1. a binary without a map: header, names, builtins, embedded files
node aotimage.mjs BIN header
node stubmatch.mjs refs REFS.json CANARY_BUILDS...      # once per Bun release
node stubmatch.mjs match BIN REFS.json BIN.map --min high
node builtintable.mjs --from BIN CANARY_PROFILE_ELF LINKER_MAP BIN-builtins.json
node fnmatch.mjs match BIN FNREFS.json BIN-fnames.json
node bunfs.mjs BIN bunfs/

# 2. coverage on a sample, then a reach raise from the entry
node --max-old-space-size=9000 raise.mjs BIN --map BIN.map --builtins BIN-builtins.json --sample 500 --stats --per-fn
RAISE_SUMM_CACHE=summ.json node --max-old-space-size=12000 raise.mjs BIN --map BIN.map \
  --builtins BIN-builtins.json --fnames BIN-fnames.json --out OUT.js --stats --reach --no-records --sites SITES

# 3. run it: strict, then keep-going for the full stop list
BUNAOT_BUNFS=bunfs ./runprog.sh cq OUT.js --help
AOT_KEEP_GOING=1 AOT_KG_OUT=kg.json BUNAOT_PROFILE=kg.prof BUNAOT_BUNFS=bunfs ./runprog.sh cq OUT.js --help

# 4. the native yardstick: qemu-user with plugins (Debian's qemu-user is built without them)
#    Dockerfile: debian:trixie-slim + gcc libglib2.0-dev ninja-build python3-venv flex bison;
#    QEMU 10.0.3 ./configure --target-list=aarch64-linux-user --enable-plugins --disable-system; make; make install
node aotimage.mjs BIN starts starts.bin
qemu-aarch64 -plugin ./libaotcalltrace.so,codesize=0x...,execmin=0x8000000,starts=starts.bin,out=t BIN --help
node modcount.mjs BIN t.entries
node fbsites.mjs BIN SITES t --ran kg.prof --out table.tsv

# 5. one rule at a time: a canary program that emits the stub, then a one-function raise of the binary
./corpus-check.sh PROGRAM
echo FN > one.hot   # --reach is needed: without it --reach-max is ignored and the whole image is raised
node raise.mjs BIN ... --reach --reach-hot one.hot --reach-max 1 --no-records --sites one.sites
```

The full step list (17 steps, with the environment variables each script reads) is at the end of
`docs/claude-aot-translation-feasibility.md`, "Reproducing the numbers".
