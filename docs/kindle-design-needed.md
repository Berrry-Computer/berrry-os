# Kindle Port: Design-Required Work

This doc separates Kindle work that can be directly ported from Android from
work that needs a product/runtime decision before implementation.

Direct-port work should stay in code and smokes:

```text
- Widget rendering API parity.
- Standard env.input.key/env.input.text names.
- OS-level JS keyboard overlay rendering.
- Route stack, Back, timers, env.state, child state, bounded env.fs.
- Home capability filtering when the capability is already known.
- KUAL/USBNet launch, stop, restart, install, logs, and recovery mechanics.
```

The items below need design because Android's implementation depends on OS
services that Kindle OS does not provide, or because the behavior is a Berrry OS
policy choice rather than a mechanical port.

## 1. Portable App Data Stores

Android status:

```text
- Some apps use env.state for small local state.
- Some apps read/write files through env.fs.
- Android-only provider helpers can read ContentResolver-style data.
- There is no single app-data contract for cross-runtime stores.
```

Kindle constraint:

```text
- No Android ContentResolver.
- Writes must stay bounded under /mnt/us/extensions/berrry-os/data or state.
- USB storage can expose files to the host while Berrry is not running.
- Flash wear and interrupted writes matter more than on Android.
```

Design decisions needed:

```text
+--------------------+------------------------------------------------------+
| Question           | Decision Needed                                      |
+--------------------+------------------------------------------------------+
| Store types        | JSON doc, append log, SQLite, or per-domain adapter? |
| Ownership          | One store per app, per domain, or shared services?   |
| Migration          | Version field, migration hooks, rollback behavior.   |
| Quotas             | Max bytes per app/domain and failure UX.             |
| Backup/export      | Host-visible export format and import validation.    |
| Concurrency        | Runner-only writes vs host edits while app is down.  |
| Privacy            | Whether stores are plain files or can be encrypted.  |
+--------------------+------------------------------------------------------+
```

Proposed direction:

```text
- Keep env.state for widget-local UI state.
- Add named domain stores for durable user data:
  env.store('notes'), env.store('todo'), env.store('settings'), etc.
- Start with JSON files plus atomic temp+rename.
- Move a domain to SQLite only after query shape or volume requires it.
- Never emulate Android URI/projection/selection APIs on Kindle.
```

Exit criteria:

```text
- Notes, Todo, Settings, and games no longer rely on ad hoc path conventions.
- Store migrations are testable on host.
- Kindle USBNet smoke can verify write, restart, read, export, and rollback.
```

## 2. Provider Fallbacks

Android status:

```text
- Apps can depend on JNI/framework services, ContentResolver, intents,
  network APIs, media, GPS, camera, phone, SMS, and platform permissions.
```

Kindle constraint:

```text
- No Android runtime.
- No camera, telephony, SMS, GPS, haptics, OpenGL, or Android media parity.
- Browser/WebKit/WPE and Android content-provider parity are explicitly
  postponed for this completion pass.
```

Design decisions needed:

```text
+--------------------+------------------------------------------------------+
| Area               | Decision Needed                                      |
+--------------------+------------------------------------------------------+
| Weather/map data   | Static curated data, USBNet fetch, or no app?        |
| Contacts/calendar  | Berrry local stores or hidden until provider exists? |
| Files/gallery      | Exact allowed roots and host import semantics.       |
| Dictionary         | Bundled local dictionaries vs network lookup.        |
| Agent apps         | KTerm/USBNet handoff vs native PTY dependency.       |
+--------------------+------------------------------------------------------+
```

Proposed direction:

```text
- Apps should ask env.capabilities and hide degraded controls themselves.
- Home should hide apps whose core job cannot work.
- Direct launch of hidden apps should route to app.kindle.unsupported@full().
- Provider modules should expose domain APIs, not Android-shaped APIs.
```

Exit criteria:

```text
- Every visible Kindle Home app has a capability note and smoke coverage.
- Hidden apps have a clear missing capability and a path to re-enable.
```

## 3. PTY And Terminal

Android status:

```text
- The Android app has native PTY support and a terminal widget designed around
  the Minimal Phone hardware keyboard and Android process model.
```

Kindle status:

```text
- KTerm exists as a separate Kindle app, but Berrry should not depend on KTerm
  UI for its own terminal.
- Kindle Berrry now has a native forkpty bridge in the runner.
- The existing app.terminal@full UI can start Alpine bash or the Codex terminal
  profile and renders inside the Berrry framebuffer.
- The Kindle terminal parser now handles UTF-8 cells, basic SGR attributes,
  alternate screen, DEC synchronized output, and common cursor/edit CSI needed
  for Codex's sign-in TUI. It is still not a complete terminal emulator.
- Kindle input is touch plus the Berrry JS keyboard overlay. The current shared
  keyboard uses physical-style rows, sticky Shift/Ctrl, ABC/123 symbol layers,
  Esc/Tab in the typing rows, Shift+Backspace for Delete, Hide, and a draggable
  joystick target for terminal arrows. Paging/scrolling remains a content swipe.
```

Design decisions needed:

```text
+--------------------+------------------------------------------------------+
| Area               | Decision Needed                                      |
+--------------------+------------------------------------------------------+
| Process model      | Preserve or kill tab shells across runner restart?   |
| Shell path         | BusyBox ash, Alpine bash, or configurable default.   |
| Environment        | PATH, HOME, TERM, locale, and extension root.        |
| Parser             | Incrementally port Android parser, or use libvterm. |
| Keyboard           | Repeat, selection, clipboard, URL/search modes.      |
| Lifecycle          | What happens on Back, Home, crash, stop, update.     |
| Security           | Whether apps can start arbitrary processes.          |
| Persistence        | Scrollback/session restore across runner restart.    |
+--------------------+------------------------------------------------------+
```

Proposed direction:

```text
- Keep KTerm as an external rescue/development tool.
- Keep Berrry PTY as a native Kindle service inside the runner.
- Use Alpine in an ext4 image as the default shell backend when installed.
- Gate Terminal in Home behind env.capabilities.terminal.
```

Exit criteria:

```text
- Terminal can run a shell, echo input, handle Esc/Tab/arrows, resize, and die.
- Berrry stop/restart cleans up child processes or clearly preserves them.
- USBNet smoke can run a deterministic command and verify screen output.
- Alpine shell wrapper can run node, npm, rg, git, curl, and tmux.
```

## 4. Advanced Keyboard Policy

Implemented direct-port baseline:

```text
- Kindle runner maps kbd:* hits to standard key names.
- input.keyboard@medium() is OS-level chrome rendered by the runner.
- Text, number/symbol mode, Shift, Ctrl, Backspace, Delete via Shift+Backspace,
  Enter, Escape, Tab, Hide, and a joystick hit target are available to all apps.
- Terminal maps joystick drags to arrow keys and Ctrl-latched printable keys to
  terminal control chords without dedicated Ctrl-C/Ctrl-D buttons.
```

Design decisions still needed:

```text
+--------------------+------------------------------------------------------+
| Area               | Decision Needed                                      |
+--------------------+------------------------------------------------------+
| Selection          | Whether Berrry has global text selection handles.    |
| Clipboard          | Local Berrry clipboard vs no clipboard on Kindle.    |
| Field navigation   | Global Tab order or per-widget policy only.          |
| Keyboard hiding    | Escape, swipe-down, outside tap, or visible button.  |
| Layout variants    | Text, number, terminal, URL, search, multiline.      |
| Accessibility      | Minimum key size, repeat, high-contrast state.       |
+--------------------+------------------------------------------------------+
```

Proposed direction:

```text
- Keep the keyboard embeddable as a normal JS widget.
- Mount it only at the Berrry OS layer for text entry.
- Add mode-specific rows only when an app requests a mode with
  env.showKeyboard(mode).
- Do not embed private keyboards inside each app.
```

Exit criteria:

```text
- Notes and inputField users share the same keyboard.
- Terminal mode can add Ctrl/Esc/Tab layers without forking app code.
- Keyboard dismissal is consistent and smoke-tested.
```

## 5. Lifecycle, Recovery, And Update Policy

Direct implementation exists for start/stop/restart over KUAL/USBNet, but the
daily-use policy is still a design choice.

Design decisions needed:

```text
+--------------------+------------------------------------------------------+
| Area               | Decision Needed                                      |
+--------------------+------------------------------------------------------+
| Watchdog           | Restart automatically or stay dead after a crash?    |
| Amazon handoff     | Finish Codex/watchdog smokes, then default booklet.  |
| Screen recovery    | Failure-only refresh/inversion escalation policy.    |
| Updates            | In-place rsync, versioned bundle, or rollback slots. |
| State migration    | When installers may rewrite state/schema files.      |
| Logs               | Retention size, user-visible import, crash bundles.  |
+--------------------+------------------------------------------------------+
```

Proposed direction:

```text
- Keep development workflow manual and transparent.
- For daily use, add versioned extension bundles and one rollback slot.
- Preserve user state by default; destructive cleanup must be explicit.
- Keep the KUAL/USBNet stop path boring: no `eips -c` banner, restore the saved
  appmgr context/view, then full-refresh the panel.
- Promote the registered Berrry launcher booklet after Codex and repeated
  launch/return/watchdog tests pass. Home and Terminal already launch/stop
  through appmgr like KUAL on the Paperwhite 5 test device.
```

Exit criteria:

```text
- User can update, roll back, stop, restart, and import logs without SSH.
- A bad render cannot leave the Kindle stuck on an inverted white screen.
- Booklet lifecycle can stop the framebuffer runner and return to Amazon UI
  without the raw recovery shim.
```

## Explicitly Postponed

These are out of scope for the current Kindle completion pass:

```text
- Browser/WebKit/WebView/WPE.
- Android ContentResolver/content-provider parity.
- Android JNI/framework parity as a requirement for app completion.
- Camera, phone, SMS, GPS, haptics, OpenGL, and Android media parity.
```
