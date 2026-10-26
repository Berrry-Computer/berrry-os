# Claude Sessions on the Home Screen — Design & Roadmap

The `app.claude@full()` widget surfaces real Claude Code sessions on home page -1.
It scans the on-device project directory, parses each session's first user
message as a title and the last timestamp as the date, and hands off the chosen
session id to `app.terminal@full()` via a small file. The terminal either
teleports to a live tab already running that session or opens a fresh tab and
types `claude --resume <id>`.

This doc captures where the design pinches and the bridge changes that would let
the next iteration relax those constraints.

## Current shape

```
┌──── app.claude@full() ────────────────────────┐
│  env.fs.readDir(.claude/projects/<cwd>/)      │
│  env.fs.readAbs(<id>.jsonl)  ── full file ──┐ │
│  parse first non-meta user msg → title       │ │
│  regex-scan for last "timestamp" → mtime sub │ │
│  cache in env.scratch('sessions')            │ │
│  tap → env.fs.write('.agent-handoff.json')   │ │
│         env.navigate('app.terminal@full()')  │ │
└──────────────────────────────────────────────┘ │
                                                 │
┌──── app.terminal@full() ──────────────────────┐│
│  every render: env.fs.read('.agent-handoff.json') ││
│  if non-empty:                                ││
│    if sessionTabs[id] alive → switch tab      ││
│    else: pick free slot, termStart, queue     ││
│      `claude --resume <id>` + 250ms timer     ││
│    write '' back to clear                     ││
└───────────────────────────────────────────────┘
```

## Update — wrapper dropped, launcher owns every id

The "tab/session inventory" problem below was originally going to need a `claude`
wrapper script to discover each running session's id. It doesn't. The CLI takes
`--session-id <uuid>`, so the launcher **mints** the id instead of discovering it:

- **New session:** launcher generates a uuid and hands off `NEW:<uuid>`; the
  terminal runs `claude --session-id <uuid>`. The resulting log is `<uuid>.jsonl`,
  so the on-disk filename matches the id the launcher already knows.
- **Resume:** hand off `<id>`; terminal runs `claude --resume <id>`.

In both cases the launcher records `sessionTabs[id] → tab` at spawn time and
teleports on re-tap; dead tabs are dropped lazily via `termAlive`. No wrapper,
no `.term-sessions/` markers, no output scraping. (Verified: claude 2.1.152
accepts `--session-id` and names the jsonl after it.)

The one case this does **not** cover: a session a user starts by typing `claude`
manually in a shell tab — the launcher never sees that id, so tapping the same
session from home spawns a duplicate. Accepted as an edge case; the dropped
wrapper was the only thing that would have caught it.

The fs additions below (`readDirStat`/`readHead`/`readTail`/`stat`/`unlink`)
landed and are now used by the session list (`readDirStat` for mtime sort,
`readHead` for the title). `unlink` is no longer needed for marker cleanup but
stays useful for deleting sessions.

## Known limitations & possible improvements (JS-only)

### Session list

- **Rescans on every widget open.** `env.scratch` clears when the widget is
  destroyed (back-out, hot reload). With 11 small sessions today the rescan is
  ~tens of ms; with hundreds it'll get noticeable. A small persistent cache at
  `vibe/data/claude-sessions-cache.json` keyed by filename would let us reload
  instantly and only rescan files whose content didn't match the cached size.
  Without `stat`, freshness is best-effort (see fs bridge changes).

- **Manually-started sessions aren't discoverable.** If you type
  `claude --resume <id>` yourself in a terminal tab, `sessionTabs` doesn't know
  about it. Tapping the same id from home opens a duplicate tab. Fixes need a
  way to learn which session is in each tab — see "Tab/session inventory" below.

- **No metadata beyond title + date.** The jsonl carries `cwd`, `gitBranch`,
  `version`, message counts. Showing branch as a subtitle (or grouping by it)
  is a small extension once we have those fields parsed.

- **Title quality.** Currently the first non-meta `user` content line, trimmed
  to 80 chars. Slash-commands like `/clear` still slip through if the next user
  turn is a short noun phrase. A bit more filtering (skip messages under N
  chars, prefer the first message with a question mark or imperative verb)
  would tighten this.

- **No refresh control.** Pull-to-refresh or a small reload glyph in the header
  would let the user force a rescan without backing out and re-entering.

- **No close/delete.** Long-press to delete a session (removes the jsonl) or
  to clear a stale `sessionTabs` entry.

### Resume hand-off

- **Single-shot file, no TTL.** `app.claude.init` clears the handoff, and the
  terminal consumes on read. But if the user taps a session, the file gets
  written, and then they hit Back before the terminal renders, the file
  lingers. Next bare-terminal launch will trigger an unintended resume.
  Mitigation: prefix the file with a write-time millis timestamp and ignore
  payloads older than ~5 seconds.

- **"+ New session" doesn't actually run `claude`.** The button currently just
  opens a fresh terminal. Treating an empty (but present) handoff as "type
  `claude\r` in a new tab" would close the loop. Needs a sentinel value
  (e.g., literal string `NEW`) since "empty string" already means "consumed".

- **No status feedback while the 250 ms timer runs.** If the user hits keys
  before the queued `claude --resume` fires, their input races the queued
  command. Buffering user input until the queued write completes would prevent
  the rare interleaving artifact.

### Tab/session inventory

The most-wanted upgrade. Three plausible paths:

1. **Parse the PTY buffer.** `env.termGetLines(tab)` already returns the
   visible screen. Claude's TUI doesn't print the session id in the prompt,
   so this would need scrollback access or a side-channel.
2. **Hook script.** Ship a tiny shell function that exports
   `CLAUDE_SESSION_ID=<id>` whenever `claude` starts, and have the terminal
   read each tab's env (requires a native bridge — no JS access today).
3. **Filesystem signal.** Have `claude` (or a wrapper) write its session id to
   `vibe/data/.term-sessions/<tab-idx>.id` on start and delete on exit. The
   widget polls or watches that directory and rebuilds `sessionTabs` from it.
   Cleanest within the existing fs bridge — just needs `env.fs.unlink` so
   the wrapper can remove the file at session exit.

(3) is the smallest change and doesn't require any new C. We'd add a tiny
`claude` wrapper script that wraps the real `claude` CLI, writes the id when
the child reports it (Claude logs `Started session <id>`), and removes it on
exit.

## fs/bridge changes that would unlock more

Today the JS-side `env.fs` is read-heavy and stat-free. These additions would
remove most of the workarounds above:

| New API | Shape | Why |
|---|---|---|
| `env.fs.stat(absPath)` | `{size, mtime, isDir} \| null` | Sort sessions by mtime without reading the file. Cache invalidation by size+mtime. Detect stale handoff via mtime. |
| `env.fs.readDirStat(absPath)` | `[{name, size, mtime, isDir}, …] \| null` | One syscall pass for directory listing — avoids N stat calls. Drop-in for the readDir + per-file readAbs loop. |
| `env.fs.readHead(absPath, maxBytes)` | `string \| null` | Pull only the first ~4 KB to extract a title. Skips parsing 1.5 MB just to find the first non-meta user message. |
| `env.fs.readTail(absPath, maxBytes)` | `string \| null` | Pull only the last ~4 KB to grab the latest timestamp. Removes the full-file regex scan. |
| `env.fs.unlink(absPath)` | `bool` | Real deletion. Lets us drop "empty string == consumed" sentinels and cleanly remove handoff files, session-id markers (path (3) above), etc. |
| `env.fs.watch(absPath)` (optional) | hot-reload-style inotify | Refresh the session list automatically when a new jsonl appears. The native side already runs inotify for hot reload; extending it to a JS callback would let us drop polling everywhere. |

All five are small C additions in `jsc_bridge.c` (now `engine/fs.c`; this was
written against the deleted JSC runtime) (existing pattern: register
function in `register_fs_methods`, implement against POSIX `stat`/`unlink`/
`pread`/etc). None require changes to the rendering core.

### Cost estimates

- `stat` + `readDirStat`: ~50 LOC, no edge cases beyond errno handling.
- `readHead` / `readTail`: ~30 LOC each. `readTail` needs `fseek(SEEK_END)` +
  `fread`; clamp `maxBytes` to file size; return UTF-8-safe by truncating to
  the next codepoint boundary.
- `unlink`: ~15 LOC. Sandbox decision: do we allow it on arbitrary absolute
  paths the way `readAbs` does, or restrict to `DATA_DIR`? Probably mirror
  `readAbs` (no sandbox) for symmetry, with the same caveat in docs.
- `watch`: bigger. Could share the existing hot-reload inotify watcher;
  exposing it to JS needs a callback queue. Defer.

## What "real-time" would look like

If we built all of the above plus the wrapper-script inventory:

```
home page -1
  ├── readDirStat(.claude/projects/<cwd>/)         ← one syscall
  ├── for each *.jsonl missing-or-stale in cache:  ← bounded
  │     readHead(4k) for title, readTail(4k) for ts
  └── readDir(vibe/data/.term-sessions/)           ← which sessions are live

tap session X
  ├── if X is live in tab N → switch
  └── else → spawn + claude --resume X
            (wrapper writes vibe/data/.term-sessions/N.id = X on start)

tab exits
  └── wrapper unlinks vibe/data/.term-sessions/N.id
```

That gets us a session browser that's accurate, instant, and resumes a live
session into its existing tab whether the tab was started from the launcher or
from a manual `claude --resume` in the shell.

## File map

- `vibe/android/eink/minimal_phone/apps/system/claude@full/index.js` — widget
- `vibe/android/eink/minimal_phone/apps/system/terminal@full/index.js` — handoff consumer
- `vibe/data/.agent-handoff.json` — single-shot agent handoff JSON
- `~/.claude/projects/-storage-emulated-0-berry-os/*.jsonl` — Claude's own session log (read-only)
