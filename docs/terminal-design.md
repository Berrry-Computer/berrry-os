# Terminal Emulator Design Doc

Berrry OS terminal app: a built-in terminal emulator that can run bash, git, and Claude Code on the Minimal Phone.

> **Historical design.** Written for Android's original JavaScriptCore runtime
> (`hosts/android/jni/terminal.c`, `jsc_bridge.c`), deleted in October 2026. The VT
> emulator and `env.term*` now live in the shared engine (`engine/terminal.c`),
> and Android's PTY spawn is `hosts/android/jni/pty_android.c`; see `architecture.md`.

## Goals

1. Full terminal emulator rendered in the 600×800 framebuffer
2. Run a real shell (bash) with coreutils, git, ssh, node
3. Run Claude Code (`claude`) as an interactive TUI session
4. Work with the Minimal Phone's limited keyboard (no arrows, no Tab, no Ctrl)

## Non-Goals

- Full Linux desktop environment
- GUI terminal features (splits, tabs, profiles)
- Color rendering (e-ink is monochrome — bold/normal distinction only)

---

## Architecture

```
┌──────────────────────────────────┐
│  app.terminal@full().js          │  Widget: lifecycle + input routing
├──────────────────────────────────┤
│  jsc_bridge.c (new functions)    │  termStart/termInput/termRender/termKill
├──────────────────────────────────┤
│  terminal.c + libvterm           │  PTY management + ANSI escape parsing
├──────────────────────────────────┤
│  forkpty() → bash                │  Child shell process
├──────────────────────────────────┤
│  Bootstrap prefix                │  /data/data/com.vibe.os/files/usr/
│  (bash, coreutils, git, node)   │  Termux-sourced ARM64 bionic binaries
└──────────────────────────────────┘
```

### Layer 1: PTY (terminal.c)

Use POSIX `forkpty()` (bionic, available since API 23) to spawn a shell:

```c
#include <pty.h>

static int master_fd = -1;
static pid_t child_pid = -1;

int terminal_start(const char *shell) {
    struct winsize ws = { .ws_row = 38, .ws_col = 75 };
    child_pid = forkpty(&master_fd, NULL, NULL, &ws);
    if (child_pid == 0) {
        // child
        setenv("HOME", PREFIX "/home", 1);
        setenv("PREFIX", PREFIX, 1);
        setenv("PATH", PREFIX "/bin:" PREFIX "/usr/bin:/system/bin", 1);
        setenv("TERM", "xterm-256color", 1);
        setenv("LANG", "en_US.UTF-8", 1);
        execve(shell, (char*[]){shell, NULL}, environ);
        _exit(127);
    }
    // parent: set master_fd non-blocking
    fcntl(master_fd, F_SETFL, O_NONBLOCK);
    return master_fd;
}
```

Integrate `master_fd` into the main `ALooper` via `ALooper_addFd()` so PTY output triggers a render without polling.

### Layer 2: Terminal Emulation (libvterm)

[libvterm](https://www.leonerd.org.uk/code/libvterm/) — pure C, ~8K lines, no dependencies, MIT licensed. Parses all ANSI/xterm escape sequences into a cell grid.

- Grid size: **75 columns × 38 rows** (600px ÷ 8px/char = 75 cols, 760px ÷ 20px/row = 38 rows, reserving 40px for status bar)
- Feed PTY output bytes via `vterm_input_write()`
- Read cell grid via `vterm_screen_get_cell()` for rendering
- Damage callbacks track which cells changed — only redraw dirty regions (critical for e-ink)
- Scrollback: 500 lines via `vterm_screen_set_scrollback()` — scroll with SYM+U/SYM+M

E-ink simplification: ignore color attributes entirely. Render bold as the existing font bold weight (or slightly larger size). Invert colors for cursor position.

### Layer 3: Rendering

All rendering happens C-side for performance. A single `env.termRender()` JSC call triggers:

```c
void terminal_render(VibeApp *app) {
    int offset_x = g_bridge->draw_offset_x;
    int offset_y = g_bridge->draw_offset_y;

    for (int row = 0; row < term_rows; row++) {
        for (int col = 0; col < term_cols; col++) {
            VTermScreenCell cell;
            VTermPos pos = { .row = row, .col = col };
            vterm_screen_get_cell(screen, pos, &cell);

            if (!cell_is_dirty(row, col)) continue;

            char ch = cell.chars[0] ? cell.chars[0] : ' ';
            int x = offset_x + col * CELL_W;
            int y = offset_y + row * CELL_H;

            // Clear cell background
            fb_fill_rect(app, x, y, CELL_W, CELL_H, is_cursor(row, col) ? BLACK : WHITE);
            // Draw character
            font_render_char(app, ch, x, y + CELL_H - 4,
                             is_cursor(row, col) ? WHITE : BLACK, TERM_FONT_SIZE);
        }
    }
    clear_dirty();
}
```

Cell dimensions: `CELL_W = 8`, `CELL_H = 20` (8×20 monospace grid). Uses existing `font_render_text` infrastructure. Need to add a `font_render_char` for single-character rendering efficiency, or render one-char strings.

### Layer 4: JSC Bridge Functions

New functions added to `jsc_bridge.c`, exposed on the `env` object:

| Function | Signature | Description |
|----------|-----------|-------------|
| `env.termStart(shell)` | `(string) → void` | forkpty + exec shell, init libvterm |
| `env.termInput(text)` | `(string) → void` | Write bytes to master_fd |
| `env.termSpecial(name)` | `(string) → void` | Send escape sequence: "up", "down", "left", "right", "tab", "home", "end", "pgup", "pgdown" |
| `env.termCtrl(char)` | `(string) → void` | Send Ctrl+char: termCtrl("c") sends 0x03 |
| `env.termRender()` | `() → void` | Read vterm screen, blit to framebuffer |
| `env.termResize(cols, rows)` | `(int, int) → void` | ioctl TIOCSWINSZ + vterm resize |
| `env.termKill()` | `() → void` | kill child, close fd, free vterm |
| `env.termAlive()` | `() → bool` | Check if child process is still running |

### Layer 5: JS Widget

```javascript
// app.terminal@full().js
const CTRL_MAP = {
    c: '\x03', d: '\x04', z: '\x1a', l: '\x0c',
    a: '\x01', e: '\x05', r: '\x12', u: '\x15',
    w: '\x17', k: '\x0b', p: '\x10', n: '\x0e',
};

const NAV_MAP = {
    h: 'left', j: 'down', k: 'up', l: 'right',
    u: 'pgup', m: 'pgdown',
};

module.exports = {
    init(env) {
        initState(env, { symHeld: false, started: false });
        // Detect available shell
        const shell = env.fileExists
            ? '/data/data/com.vibe.os/files/usr/bin/bash'
            : '/system/bin/sh';
        env.termStart(shell);
        env.state.started = true;
    },

    render(ctx, env) {
        const key = env.input.key;
        const text = env.input.text;

        if (!env.termAlive()) {
            ctx.fillStyle = 'black';
            ctx.font = FONT.body;
            centerText(ctx, '[process exited — press Enter to restart]', 400, 600);
            if (key === 'Enter') env.termStart('/system/bin/sh');
            return;
        }

        // SYM key acts as Ctrl/Nav modifier
        if (key === 'Sym') {
            env.state.symHeld = true;
        }

        if (env.state.symHeld && key && key !== 'Sym') {
            env.state.symHeld = false;
            const lower = key.toLowerCase();
            if (NAV_MAP[lower]) {
                env.termSpecial(NAV_MAP[lower]);
            } else if (CTRL_MAP[lower]) {
                env.termInput(CTRL_MAP[lower]);
            }
        } else if (key === 'Enter') {
            env.termInput('\r');
        } else if (key === 'Backspace') {
            env.termInput('\x7f');
        } else if (key === 'Escape') {
            // Double-tap Escape = back to launcher
            // Single Escape = send to terminal
            env.termInput('\x1b');
        } else if (text) {
            env.termInput(text);
        }

        // C-side renders the terminal grid directly to framebuffer
        env.termRender();

        // Status bar at bottom
        ctx.fillStyle = 'black';
        ctx.font = FONT.small;
        const status = 'SYM+H/J/K/L=←↓↑→  SYM+Space=Tab  SYM+C=^C';
        centerText(ctx, status, 780, 600);
    },

    destroy(env) {
        env.termKill();
    }
};
```

---

## Input Mapping

The Minimal Phone has no arrow keys, Tab, or Ctrl. The **SYM key** becomes the terminal modifier.

### SYM + Key Combos

| Combo | Terminal Action | Byte/Sequence |
|-------|----------------|---------------|
| SYM + H | Left arrow | `\x1b[D` |
| SYM + J | Down arrow | `\x1b[B` |
| SYM + K | Up arrow | `\x1b[A` |
| SYM + L | Right arrow | `\x1b[C` |
| SYM + U | Page Up | `\x1b[5~` |
| SYM + M | Page Down | `\x1b[6~` |
| SYM + Space | Tab | `\x09` |
| SYM + C | Ctrl+C (interrupt) | `\x03` |
| SYM + D | Ctrl+D (EOF) | `\x04` |
| SYM + Z | Ctrl+Z (suspend) | `\x1a` |
| SYM + A | Home (Ctrl+A) | `\x01` |
| SYM + E | End (Ctrl+E) | `\x05` |
| SYM + R | Ctrl+R (reverse search) | `\x12` |
| SYM + W | Ctrl+W (delete word) | `\x17` |
| SYM + P | Ctrl+P (prev history) | `\x10` |
| SYM + N | Ctrl+N (next history) | `\x0e` |

HJKL for navigation (vim-style). Most commonly needed Ctrl combos covered.

### SYM Key Detection

The SYM key (AKEYCODE_SYM / keycode 63) needs to be exposed to JS. Currently `input.c` may not pass it through. Required change: track SYM key state in `input.c` and expose as `env.input.sym` (boolean) or treat it like the Alt modifier.

### Escape Key Conflict

Escape currently triggers `env.back()` (return to launcher). In terminal mode:
- Single Escape → send `\x1b` to PTY
- Double-tap Escape (within 300ms) → exit to launcher
- Or: SYM + Escape → exit to launcher

---

## Userland Bootstrap

### Prefix Structure

```
/data/data/com.vibe.os/files/usr/
├── bin/        bash, git, ssh, scp, node, npm, npx, claude
│               coreutils: ls, cat, grep, sed, awk, find, etc.
├── lib/        libncurses, libreadline, libcrypto, libssl, libgit2
│               node_modules/ (global)
├── etc/        ca-certificates, terminfo, profile, bashrc
├── share/      terminfo database, git templates
├── tmp/
└── home/       user home directory
    ├── .bashrc
    ├── .claude/  (Claude Code config)
    └── projects/ → symlink to /sdcard/vibe/projects/ or similar
```

### Package List

Core (~80MB compressed, ~250MB extracted):

| Package | Why |
|---------|-----|
| bash | Shell |
| coreutils | ls, cat, cp, mv, rm, mkdir, chmod, grep, sed, awk, etc. |
| findutils | find, xargs |
| diffutils | diff (needed by git) |
| less | Pager |
| git | Version control |
| openssh | SSH for git remotes |
| openssl | TLS for HTTPS |
| ca-certificates | Trust roots |
| ncurses | Terminal database + library |
| readline | Line editing in bash |
| nodejs (18+) | Claude Code runtime |
| npm | Package manager for Claude Code install |

### Bootstrap Flow

First launch of terminal app:

1. Check if prefix exists (`/data/data/com.vibe.os/files/usr/bin/bash`)
2. If not, show setup screen:
   ```
   Terminal Environment Setup

   This will download ~80MB of tools
   (bash, git, node, claude-code)

   [Setup via WiFi]    [Setup from SD card]
   ```
3. **WiFi path:** Download `bootstrap-aarch64.tar.gz` from GitHub release, extract to prefix
4. **SD card path:** Read from `/sdcard/vibe/bootstrap-aarch64.tar.gz` (pre-loaded via `adb push`)
5. GitHub release URL: `https://github.com/<owner>/vibe-os/releases/download/bootstrap-v1/bootstrap-aarch64.tar.gz`
5. After extraction, run: `npm install -g @anthropic-ai/claude-code`
6. Create default `~/.bashrc`:
   ```bash
   export PREFIX=/data/data/com.vibe.os/files/usr
   export HOME=$PREFIX/home
   export PATH=$PREFIX/bin:$PATH
   export TERM=xterm-256color
   export EDITOR=nano  # or vi if available
   # export ANTHROPIC_API_KEY=sk-ant-...
   ```

### Sourcing Binaries

Use Termux's prebuilt ARM64 packages from `https://packages.termux.dev/apt/termux-main/`. These are `.deb` files containing binaries compiled against Android's bionic libc.

Build script to assemble the bootstrap tarball:
1. Download required `.deb` packages + dependencies
2. Extract with `dpkg-deb -x`
3. Rewrite hardcoded `/data/data/com.termux/files/usr` paths to our prefix using `sed` on text files and `patchelf --set-rpath` on ELF binaries
4. Strip debug symbols to reduce size
5. Package as `bootstrap-aarch64.tar.gz`

Alternative: use Termux's own package name (`com.termux`) so paths match without patching. This is hacky but eliminates the prefix rewriting problem entirely. Decision: **start with path rewriting**, fall back to package name trick if rewriting proves too fragile.

### Permissions

Add to `AndroidManifest.xml`:
```xml
<uses-permission android:name="android.permission.INTERNET" />
```

Already have storage permissions for `/sdcard/` access.

---

## Claude Code Specifics

### Requirements Satisfied

| Claude Code Needs | How We Provide It |
|---|---|
| Node.js 18+ | Termux `nodejs` package in bootstrap |
| Interactive PTY | forkpty() + libvterm, TERM=xterm-256color |
| Subprocess spawning (bash, cat, grep, git) | All in bootstrap prefix PATH |
| File read/write | Direct filesystem access |
| HTTPS to api.anthropic.com | openssl + ca-certificates in prefix |
| Terminal UI (ink/React) | libvterm parses all ANSI escape sequences |
| Screen size detection | ioctl TIOCGWINSZ returns 75×38 |

### Setup

After bootstrap:
```bash
npm install -g @anthropic-ai/claude-code
export ANTHROPIC_API_KEY=sk-ant-...
cd /sdcard/berry-os/
claude
```

Claude Code can then edit widget JS files directly on the device.

### E-ink Considerations

Claude Code's TUI uses:
- Cursor movement, screen clearing — handled by libvterm
- Bold/dim text — render as bold/normal weight
- Colors (syntax highlighting) — ignore, render all as black on white
- Spinner animations — these will look bad on e-ink but are functional
- Full-screen alternate buffer — libvterm supports this

The main UX concern is e-ink refresh latency during Claude Code's streaming output. Mitigation: batch render updates (only redraw every 100ms or on idle), and use the device's partial refresh mode if available via the Minimal Phone's refresh service.

---

## Implementation Plan

### Phase 1: Bare Shell (1-2 days)

Files to create/modify:
- `hosts/android/jni/terminal.c` / `terminal.h` — forkpty, read/write, libvterm integration
- `hosts/android/jni/Android.mk` — add terminal.c and libvterm sources
- `hosts/android/jni/jsc_bridge.c` — add termStart/termInput/termRender/termKill/termSpecial/termCtrl
- `vibe/android/eink/minimal_phone/apps/system/terminal@full/index.js` — widget
- Download and add libvterm source to `hosts/android/jni/libvterm/`

Test with `/system/bin/sh` (always available, no bootstrap needed).

### Phase 2: Input Polish (1 day)

- Expose SYM key state from `input.c` to JS
- Implement SYM+key combos for arrows, Ctrl, Tab
- Escape double-tap detection
- Status bar showing available shortcuts

### Phase 3: Bootstrap (1-2 days)

- Build script to assemble bootstrap tarball from Termux packages
- First-launch setup UI in the terminal widget
- Download/extract logic in C (libcurl or raw sockets, or shell out to busybox wget)
- Default `.bashrc` and environment setup

### Phase 4: Claude Code (1 day)

- Verify Node.js works in prefix
- Install and test Claude Code
- Tune render batching for e-ink during streaming output
- Document setup steps

---

## Device Findings (tested on device)

- **Kernel:** Linux 5.10.233, Android 12, aarch64
- **RAM:** 5.6GB total, ~4GB available — plenty for Node+Claude Code
- **Storage:** 109GB total, 103GB free
- **CPU:** ARM Cortex-A55 (multi-core)
- **SELinux:** Enforcing
- **Termux:** Installed but prefix inaccessible (permission denied from other apps)
- **System shell:** `/system/bin/sh` (mksh), toybox 0.8.9 (basic coreutils)
- **No system:** bash, git, node, python

### Critical: SELinux Exec Constraint

Our app runs as `untrusted_app` (SELinux context `u:r:untrusted_app:s0`).
Termux runs as `untrusted_app_27` because it targets SDK 27.

**The difference matters:** `untrusted_app` (targetSdk 28+) **cannot** exec binaries from its own app data dir on Android 10+. `untrusted_app_27` (targetSdk ≤28) **can**. This is the W^X (write xor execute) restriction added in Android 10.

Our current build: `--target-sdk-version 34` in `Makefile`.

**Solutions (pick one):**

1. **Lower targetSdkVersion to 28** — Gets us `untrusted_app_27` context, exec works. Tradeoff: lose newer API behaviors, Google Play would reject (but we don't use Play).
   - Change `--target-sdk-version 34` → `--target-sdk-version 28` in Makefile
   - This is what Termux does. It's the proven path.

2. **Use `app_process` to exec** — Android's `app_process` can run code in app context. Complex, fragile.

3. **Use `/data/local/tmp/`** — Exec works there from adb shell, but our app process may not have access under SELinux.

4. **Embed an interpreter instead of exec** — Run a JS/WASM shell instead of native bash. Would lose the ability to run git/node natively.

**Recommendation:** Option 1 (lower targetSdk to 28). Termux has validated this approach for years. We don't distribute via Play Store, so there's no policy issue.

---

## Open Questions

1. **SYM key detection** — Does `input.c` currently see AKEYCODE_SYM events? Need to verify and expose to JS.
2. **Prefix path rewriting** — How fragile is rewriting Termux paths in ELF binaries? May need testing. Fallback: use `com.termux` as package name.
3. **Confirm exec with targetSdk 28** — Lower targetSdk, rebuild, and verify exec from app data dir works.
4. ~~**Bootstrap hosting**~~ — GitHub release on the vibe-os repo.
5. **Font** — Current font may not be ideal at 8px cell width. May need a dedicated terminal font (e.g., bundled Terminus or Iosevka).
