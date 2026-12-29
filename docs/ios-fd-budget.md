# iOS: one process, one fd budget

Status (December 2026): steps 1, 2 and 3b are implemented; 2v and 2b are
not. Follows `87e485e` (watch fd cap for Claude runs).

```
done  fds command            hosts/ios/CommandFds.m      `fds`, `fds -l`
done  change journal         hosts/ios/ChangeJournal.m   Claude's fs.watch, 0 fds
done  Codex PollWatcher      codex-ios-embedded.patch    notify polls on iOS, 2 s
not   env.fs reports         (needs a BerrryHost hook)   the 2 s poll covers it
not   2v vfs write reports   tools/ios/vfs               outside writers: 2 s poll
not   2b shared kernel table                             not needed so far
```

Measured on the Mac Claude host, one recursive `fs.watch` of `os/` (310
directories): 256 fds before (the budget's 160 dirs + 96 files), 0 after; a
write from outside the run is seen after 1.8-2.1 s (was 0.26 s), writes the
run makes itself within ~50 ms.

## The problem

On iOS everything runs in the one app process: the widget engine, every
terminal tab, every Claude run (`hosts/ios/ClaudeHost`), every Codex run
(`CodexEmbedded.framework`, `hosts/ios/CommandCodex.m`), rg, git, curl. They
all draw on one `RLIMIT_NOFILE`. When it runs out, every `open`, `dup`,
`socket` and `pipe` in the app fails with EMFILE, the app's own included:
agent tools stop working, the terminal cannot spawn, file reads fail.

Seen in practice (iPad, December 2026): a ForthStation split pane with an
agent session plus the terminal's own session ran the app out of fds; even
`rg` and Read failed until a tab was closed or the app restarted.

Known fd consumers:

```
consumer                 how                                   scale
-----------------------  ------------------------------------  -----------------------
Claude fs.watch          ClaudeHost.m: O_EVTONLY fd + vnode    1 per dir + 1 per file
                         dispatch source per watched path       (capped, see below)
Codex file watcher       codex-file-watcher -> notify crate;   unknown; kqueue = 1 fd
                         on iOS notify's backend is kqueue      per file AND dir watched
Codex runtime            tokio, sqlite state_5, rollout        tens per run
                         JSONL, log files, pipes 0-2
terminal tabs            pipes per job, pty-like plumbing      a few per tab
engine hot reload        polling stamp (Runtime.m)             none
```

What `87e485e` already does for Claude: raises the soft limit to `OPEN_MAX`
at load, caps all Claude watch fds together at `WATCH_FD_CAP` (1024), gives
each run a JS budget (`files: 96, dirs: 160`), skips `.git`/`node_modules`,
and degrades to an inert watcher on EMFILE (Claude Code's `watchFile` poll
still sees edits). It caps the damage but does not share anything: two runs
over the same checkout hold two fds per directory.

Codex is untouched by that cap. Because notify's kqueue backend opens an fd
for every file it watches recursively, one Codex watch over a big tree can
use more fds than all the Claude runs together. This is the main suspect and
must be measured first (step 1).

## Goals

- A new agent session over the same checkout costs ~0 extra watch fds.
- Watching can never take the app to EMFILE: a global ceiling with headroom
  (e.g. stop handing out watch fds at 50% of the limit) for everything else.
- Running out of watches degrades to polling, never to an error.
- We can see who holds fds, on the device, without Xcode.

## Design

### 1. Measure: an `fds` command

A built-in iOS command (`hosts/ios/CommandFds.m`, registered with the other
`Command*.m`):

```
$ fds
open 1873 / limit 10240
 1214 vnode   /Documents/berry-os/...        (O_EVTONLY watches)
  402 file    /Documents/berry-os/os/...
  130 pipe
   61 socket
   ...
by dir (top 10):
  806 /Documents/berry-os/os/apps
  ...
$ fds --all      # every fd: number, type, path (F_GETPATH)
```

Implementation: loop `0..getdtablesize()`, `fcntl(fd, F_GETFL)` to see if it
is open, `fstat` for the type, `fcntl(fd, F_GETPATH)` for the path. No
private API. Also expose the count as `env.system.fds` (or a BCP
`system.fds` method) so `vibe-data --ios system fds` works from the Mac.

Use it to answer: with one Claude, one Codex, both, both idle vs. working,
how many fds and where.

### 2. Preferred: no kernel watches, an in-app change journal

Every writer that matters already runs in our process and through our I/O
layer, so we can see writes as they happen instead of asking the kernel:

```
writer                         path layer it already goes through
-----------------------------  ------------------------------------------
shell builtins, rg, git, curl  tools/ios/vfs/berrry_vfs_libc.c (WRAP1/WRAP2:
Codex, Fx                        open, unlink, rename, mkdir, rmdir, ...)
Claude (node.js shim)          ClaudeHost.m host fs calls (writeFile, ...)
widgets                        engine env.fs (Runtime.m host table)
```

Design:

- **Journal (app image):** `BerrryChangeJournal` in `hosts/ios/`, one per
  process. `berrry_fs_changed(path, kind)` with kind = write | create |
  remove | rename (old + new). It canonicalizes the path, coalesces repeats
  inside a short window (~50 ms), and fans out to subscribers on their own
  queues.
- **Reporting from tool images:** the vfs wrappers gain a hook. `open` with
  `O_WRONLY|O_RDWR|O_CREAT|O_TRUNC` remembers the fd; `close` of a
  remembered fd reports `write` (one event per save, not per `write()`).
  `unlink`/`rename`/`mkdir`/`rmdir`/`symlink`/`link`/`truncate`/`utimes`
  report directly. The hook is a function pointer the app hands each image
  (the same way `BerrryProcessAPI` reaches Codex), NULL = off, so Mac tests
  and probes are unchanged.
- **Reporting from the app:** ClaudeHost's fs calls and `env.fs.write` call
  `berrry_fs_changed` themselves.
- **Subscribers:** ClaudeHost's `watchStart(path)` becomes a journal
  subscription (path prefix, recursive or not), zero fds; node.js keeps its
  'change'/'rename' mapping and drops the per-file budgets. Codex's
  `codex-file-watcher` gets an iOS backend that subscribes through a host
  callback. The engine's hot reload can subscribe too (instant reload instead
  of the polling stamp).
- **Writers we cannot see:** the Files app, iCloud/Share extension drops,
  anything outside the process. A cheap poll covers them: for each subscribed
  root, a stat walk of the tree every few seconds (the hot-reload stamp
  already does this for `os/`), only while someone subscribes, reporting
  through the same journal. Missing an external edit for a few seconds is
  fine; missing an in-app edit never happens.

Cost: zero watch fds for any number of agent sessions. Edge cases to cover:
writes via `mmap`, `fd`-relative calls (`openat` with a dir fd: resolve via
`F_GETPATH`), `rename` over an existing file (report both), libgit2's lock
file + rename dance (comes out as one rename, good), and writes from a
tool image built without the vfs wrappers (must be listed, and fall back to
the poll).

### 2b. Fallback: one shared kernel watch table

If the journal is not ready (or for paths outside the checkout), share the
kernel watches instead.

Move watch ownership out of each run into one process-wide table, used by
ClaudeHost and (step 3) by Codex:

```
BerrryWatchTable (hosts/ios/WatchTable.{h,m})
  path -> entry { fd, dispatch_source, subscribers: {token -> block} }

  token = BerrryWatchAdd(path, block)   // existing path: +1 subscriber, no fd
  BerrryWatchRemove(token)              // last subscriber: cancel + close
```

- Keyed by the canonical path (`realpath`), so `/Documents/berry-os/os` and a
  symlinked or `..` spelling share an entry.
- The vnode handler fans the flags out to every subscriber; ClaudeHost keeps
  posting them to its own JS loop as now (`emit:@"watch"`).
- The global ceiling moves here: `WATCH_FD_CAP` becomes a fraction of the
  current soft limit (`limit / 2`, at most 4096), checked when a new entry
  would open an fd. Subscribing to an existing entry always succeeds.
- `watchStart`/`watchClose` in ClaudeHost.m become thin wrappers; host exit
  removes all its tokens (as it cancels `_watches` today).
- node.js keeps its per-run budget, but it now limits *subscriptions*;
  repeats across runs are free.

Result: N Claude runs over berry-os cost what one costs.

### 3. Codex: stop recursive kqueue

Options, in order of preference:

a. **Route notify through the change journal** (or, failing that, the shared table). The Codex patch adds an iOS
   watcher backend for `codex-file-watcher` that calls a host function
   (`BerrryProcessAPI` already passes host callbacks into the framework) to
   subscribe paths in the shared table. Codex gets the same sharing and
   ceiling as Claude.
b. **PollWatcher on iOS.** In the patch, build `codex-file-watcher` with
   `notify::PollWatcher` (e.g. 2 s interval) under `cfg(target_os = "ios")`.
   Zero fds, a stat walk per interval; fine if the watched roots are small
   (skills dirs, config), costly if it is the whole checkout.
c. **Shrink what it watches.** If the roots turn out to be only
   `$CODEX_HOME` and skills directories, non-recursive watches of those
   roots may be enough.

Pick after step 1 shows what Codex actually watches (needs the source in
`build/codex-src`, see `tools/ios/build-codex-framework.sh`). (b) is the
smallest safe change and can ship first; (a) is the end state.

### 4. Degrade, don't fail

- Shared table full: Claude gets the inert watcher (as today), Codex's
  backend falls back to polling for that root.
- Log once per run (`watch budget used up, polling`), not per path.
- `fds` shows the table: entries, subscribers, refused requests.

## Rollout

```
step  change                                  where                      needs
----  --------------------------------------  -------------------------  ----------------
1     fds command (+ system.fds)              hosts/ios/CommandFds.m     iOS rebuild
2     change journal; ClaudeHost + env.fs     hosts/ios/ChangeJournal.m, iOS rebuild
      report and subscribe through it         ClaudeHost.m, node.js
2v    vfs wrappers report writes (tools,      tools/ios/vfs/*.c          tool + Codex
      Codex, Fx) + poll for outside writers                              rebuilds
3     Codex file watcher on the journal       codex-ios-embedded.patch   Codex rebuild
      (3b PollWatcher first if quicker)
2b    shared kernel table, only if needed     hosts/ios/WatchTable.m     iOS rebuild
```

Each step is independent and useful alone. Native code: build and test on
the Mac (`scripts/build-ios.sh`, NativeTests), not from the on-device agent.

## Tests

- NativeTests: two ClaudeHost runs watching the same tree open the fds of
  one (count via the `fds` helper before/after); closing one keeps the other
  firing; closing both returns to the baseline.
- Ceiling: fill the table to the cap, check a new path is refused, an
  existing path still subscribes, and `open()` elsewhere still works.
- Codex: a run in `/Documents/berry-os` stays under N fds (N from step 1).
- Manual: ForthStation split + terminal agent + a Codex tab on an iPad for
  ten minutes; `fds` stays flat.

## Until then

Quit agent sessions you are not using (exit, or Close tab; Hide keeps the
session running), or force-quit the app.
