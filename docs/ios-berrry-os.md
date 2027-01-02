# Berrry OS on iPad / iPhone

The initial native iOS port is an app, with a UIKit surface displaying the
same grayscale framebuffer and widget JavaScript as the Kindle host. It
requires iOS 16 or later. It includes a local command terminal inside the app;
it does not replace iPadOS.

## Shared field drag selection

After selecting a word, shared fields now extend the range by dragging from
inside the field. Pointer positions use cached grapheme caret stops; selection
can extend in either direction and recover after crossing a zero-width range.
Final-only drag events are handled. Stale layouts and gestures originating
outside the field do not change the range. Existing copy/cut/replacement/undo
operations use the resulting range. This adds canvas selection behavior, not
native UIKit selection handles.

The first UI attempt exposed a host routing gap: drag dispatch returned early
when the launcher did not request a repaint, preventing its embedded prompt
from receiving the gesture. Addressed child gestures now reach the child during
render without first triggering parent page navigation. Explicitly declined
gestures can bubble to the nav top.
`build/ios-field-drag-final.xcresult` performs hold → drag → Copy in the actual
agent prompt; `build/ios-field-drag-clipboard.json` verifies exactly `hello world`.
Shared field cursor/clipboard and agent-prompt regressions pass, as does the
native host suite in `build/ios-field-drag-host.log`. The signed build passes in
`build/ios-field-drag-final-device.log`. Temporary diagnostics were removed.

Multiline fields also cache one adjacent row above/below the visible viewport.
Continued dragging beyond an edge moves the selection into that row and reveals
it on redraw, allowing extension through text that was initially offscreen.
Ordinary taps still resolve only against visible rows. `field-cursor.cjs` checks
downward extension across an emoji cluster, upward extension to the beginning,
and exact copy/cut/undo results. Existing field and agent regressions, the host
suite (`build/ios-field-edge-drag-host.log`), and the signed device build
(`build/ios-field-edge-drag-device.log`) pass.

On iOS, `env.text.repeatDrag(delay)` lets the active gesture consumer request
another drag sample while the finger remains still. Shared multiline fields
request 120 ms repeats only beyond a scrollable edge. Each repeat must be
renewed by the consumer; returning inside, reaching the text boundary, release,
or cancellation stops it. Other hosts continue using incoming movement events.
The native tick regression in `build/ios-field-drag-repeat-host.log` checks
stationary repeats and stopping after both release and cancellation; shared
field tests check opting in and stopping on return/release. The signed build
passes in `build/ios-field-drag-repeat-device.log`. Physical-device edge-drag
verification remains open.

The complete simulator gesture is now verified in
`build/ios-field-edge-hold-cached.xcresult`: enter a 1,200-character prompt,
select its first word, drag beyond the visible rows, hold still for three
seconds, and Copy. The inspected screenshot shows the final visible rows
selected; `build/ios-field-edge-hold-clipboard.json` confirms all 1,200 bytes
after seeding the clipboard with different text. The earlier unoptimized run
also passed in `build/ios-field-edge-hold.xcresult`.

That test exposed costly repeated text measurements during long typing. Wrapping
now uses a bounded cache within each call, preserving exact measurements and
discarding them before any font/layout change. The regression verifies identical
source-preserving wraps, fewer than 30 measurements for the repeated-word fixture,
and fresh metrics on the next call. Host tests and the signed build pass in
`build/ios-field-wrap-cache-{host,device}.log`. That UI test still took about
85 seconds including typing and menu retries.

Each key was then rendered twice: once by the shared dispatcher and again by
`berrry_key`, which needed the second render only for the native `frame.begin` /
`frame.end` service hooks. The hooks now wrap every `render_frame`, `berrry_key`
no longer repaints, and with the UIKit keyboard active a `kbd:` hit no longer
forces an overlay frame, so a key the app ignores draws nothing. The host
regression in `build/ios-single-key-frame-host.log` checks one frame per handled
key, none per ignored key, and matched lifecycle hooks; the same UI test now
passes in about 54 seconds (`build/ios-single-key-frame.xcresult`). Long-input
latency remains an optimization target.

## Local JavaScript modules

`js file.mjs [args...]` and `js --module file.js [args...]` now evaluate ES
modules. Relative imports resolve against the importing file, with normalized
paths sharing one module instance per VM. Absolute local paths, dynamic import,
settling top-level await, and `import.meta.url` are supported. Modules use the
same explicit command host APIs, argv, environment and cancellation as scripts.
Bare package names, Node built-ins and network imports are rejected. Missing
files, rejected evaluation, and top-level await left pending with no runnable
jobs return a nonzero status. Ordinary `.js` files retain script evaluation.

`build/ios-js-modules-pending.xcresult` passes local-module tests through both
the serialized and isolated JS backends, plus the existing isolated child-command
contract regression. Coverage includes Unicode exports, normalized-path caching,
dynamic import, explicit `.js` module mode, arguments, module URLs and failure
cases. The signed device build passes in
`build/ios-js-modules-final-device.log`; physical-device execution is unverified.

## Pipeline startup dimensions

Structured pipelines now accept initial columns/rows and install them before
launching any stage. Managed JS passes its current dimensions when creating a
native/JS/WASM pipeline, eliminating the interval where a fast stage could read
the default 80×24 before the parent resized it. Existing callers keep that
default, and live resize forwarding continues unchanged.

All 39 command job tests pass in `build/ios-pipeline-initial-size.xcresult`.
The new pipeline test checks native and JS producers through downstream `cat`:
initial output must report 91×37, then output after resizing must report 132×45.
The signed device build passes in `build/ios-pipeline-initial-size-device.log`;
this is not physical-device execution evidence.

Isolated JS and embedded Fx jobs now also accept dimensions at creation. The
terminal's direct-argv and typed-command paths, and managed JS child execution,
use these entry points. Post-launch initial resize calls were removed; later
terminal changes still propagate through running child jobs. Legacy entry points
retain 80×24 defaults. This establishes job dimensions before execution, without
claiming full terminal-mode support in headless Fx.

All 41 command tests pass in `build/ios-embedded-initial-size.xcresult`, including
immediate dimension reads by both embedded/isolated runners and a JS child.
After removing redundant initial resize calls, targeted startup/live-resize and
terminal tests pass in `build/ios-embedded-size-final.xcresult`, including bundled
Fx startup, JS-to-Fx execution, cancellation and subsequent native execution.
The signed build passes in `build/ios-embedded-initial-size-device.log`.

Fx's command callbacks now snapshot the active agent job's dimensions and pass
them through size-aware C bridge entry points before launching either an
individual command or a metered/unmetered pipeline. The existing C ABI entry
points retain their 80×24 default. `build/ios-fx-child-size.xcresult` verifies
initial 113×42 dimensions through both single-command and pipeline C calls,
metered pipeline behavior, and the real JS → Fx → native-tool gateway fixture
with cancellation and recovery. The gateway fixture is a functional regression;
the exact dimension assertion is in the bridge test. The signed build passes in
`build/ios-fx-child-size-device.log`.

Fx now attaches each successful child handle to the agent job as its live size
source. Native/JS size reads follow that source under the job lock; no polling
timer is needed. The child retains the parent through its lifetime, cyclic links
are rejected, and detaching preserves the last inherited dimensions. Reaped
handles reject further attachment. This covers the host size API, not SIGWINCH
or a real PTY.
`build/ios-fx-live-size-active.xcresult` waits for a running JS tool's readiness
output before resizing its parent from 113×42 to 137×51, then verifies its next
read, both directly and through a pipeline. It also checks detachment, cycle
rejection and reaped handles. Native/JS live-size and Fx gateway cancellation/
recovery regressions pass in `build/ios-fx-live-size.xcresult`; the signed device
build passes in `build/ios-fx-live-size-device.log`. Exact dimensions are asserted
at the bridge; the Fx gateway test remains functional regression coverage.

## Notes Unicode touch selection

Notes double-tap, hold and word-snapped drag now use the shared `textWordRange`
helper, including the native iOS word/grapheme API, instead of ASCII `\w` scans.
Pointer-to-caret conversion considers complete graphemes. Word selection uses
the glyph under the finger separately from the nearest insertion stop, so a
press on a final letter's right half does not select the following space. Shared
fields received the same word-hit correction. Regression cases cover accented
Latin, Cyrillic and emoji, cut/undo, and drag across logical lines.

The initial UIKit test (`build/ios-notes-word-ui.xcresult`) completed its actions
but exact clipboard verification failed: the embedded Notes body had no hit zone,
so the hold did not reach its handler. The editor now registers its visible body
as `notes_editor_body`. The corrected run
`build/ios-notes-word-addressed.xcresult` copies exactly `café` from `café monde`;
`build/ios-notes-word-clipboard.json` records the byte comparison. This distinction
matters: successful UI actions alone did not prove selection worked.

Notes now also processes `drag.ended` so the final pointer endpoint updates the
range even without a preceding active sample. The real sequence hold → drag →
Copy passes in `build/ios-notes-drag-before-menu.xcresult`: the inspected screenshot
shows the range extended to both words, and
`build/ios-notes-word-drag-clipboard.json` verifies exactly `café monde`. Earlier
attempts to drag immediately after opening/copying through the native menu sent
no canvas touch events in the diagnostic trace. Waiting explicitly for the Copy
menu to disappear resolves that test sequencing issue. The post-menu hold →
drag → Copy sequence now passes in
`build/ios-notes-selection-20261017-002320.xcresult`, with exact clipboard bytes
checked in its sibling `.clipboard.json`. Reproduce with
`node tools/ios/test-notes-selection.mjs <booted-simulator-UDID>`; the wrapper
seeds a unique clipboard fixture before running, rejects skipped tests, and
requires exactly `café monde` afterward. Temporary gesture diagnostics were removed. The signed
device build passes in `build/ios-notes-touch-final-device.log`.

## Notes selection parity

Notes uses its own editor, so the shared-field selection work did not cover it.
Its input path now handles Shift-arrows and Shift-Home/End using the existing
selection, clipboard, replacement and undo model. Home/End move to the logical
line boundaries. Ordinary arrows collapse a selected range to the corresponding
edge instead of moving the cursor while leaving the old range selected.

Vertical movement now chooses a complete grapheme at the nearest measured visual
column and preserves that column through short rows, wrapped rows and Copy.
The cached column is discarded on edits, horizontal navigation, touch/drag or
mismatched text/position/width. `tools/ios/tests/text-editing.cjs` exercises the
actual Notes input path with emoji/combining clusters, forward/backward ranges,
copy/cut/undo, Home/End, soft wraps and preferred-column recovery.
The UIKit clipboard/undo sequence passes in `build/ios-notes-selection-ui.xcresult`
(the restored text screenshot was inspected), and the signed build passes in
`build/ios-notes-selection-device.log`. Physical Shift-key operation remains
unverified.

## Long-press word selection

Holding a shared text field selects the word at the touched caret stop. iOS
provides `env.text.wordRange(text,index)` using Foundation word boundaries;
punctuation/emoji outside a word selects its complete composed character. Older
hosts fall back to non-whitespace runs without splitting their supported grapheme
boundaries. The selected range uses the same Copy/Cut/replacement/undo behavior
as hardware-key selection. This does not add native drag handles or an automatic
floating edit menu; the keyboard's Edit menu supplies those actions.

`build/ios-word-selection-host.log` passes real native word/emoji boundaries and
existing field/clipboard regressions. Shared `field-cursor.cjs` covers hold,
replacement and undo. `build/ios-word-selection-ui.xcresult` performs an actual
long press in the agent prompt; the inspected screenshot highlights only `hello`
in `hello world`, and `build/ios-word-selection-clipboard.json` verifies Copy
returns exactly `hello`. The signed device build passes in
`build/ios-word-selection-device.log`.

Physical-device recheck on October 17: the iPad is enumerated by Xcode, but
`build/ios-physical-keyboard-current.log` reports it is locked before native tests
can launch. The owned attempt was terminated after its 180-second limit; no
hardware test pass is claimed. The paired iPhone also reports unavailable
developer disk-image services, so it was not used as substitute evidence.

## Partial field selection with a hardware keyboard

Shift-left/right extends or shrinks the shared field selection at grapheme
boundaries; Shift-Home/End extends to the field's start/end. The active end is
kept separate from the anchor so reversing direction behaves consistently.
Copy/Cut use only the selected range; typing, Paste, Backspace, Delete and
multiline Enter replace/remove that range. Undo restores text, cursor and range.
Rejected numeric edits retain the selection. The renderer highlights only the
selected spans in single-line and wrapped multiline fields. Unmodified arrows
collapse selection to its corresponding edge. Existing Select All still works.

The iOS hardware-key mapper emits explicit selection keys, which the shared
runner decodes. Terminal widgets send modified navigation escape sequences for
those keys instead of editing their output. `field-cursor.cjs` covers partial
ranges, Unicode clusters, editing, undo, highlighting and numeric rejection;
`field-clipboard.cjs` and agent prompt regressions pass. Terminal routing is
covered by `agent-terminal-handoff.cjs`. The actual native host key-decoding,
field cache and clipboard bridge pass in `build/ios-field-ranges-host.log`, and
six native keyboard tests pass in `build/ios-field-ranges-native.xcresult`.
The signed device build passes in `build/ios-field-ranges-device.log`.
UIKit clipboard and agent vertical-editing regressions pass in
`build/ios-field-ranges-ui.xcresult`; they check existing touch/input behavior,
not physical Shift-key injection. A final pressed-field contrast adjustment is
covered by the shared field regressions.

Shift-up/down now extends the range through the same visual-row layout used by
ordinary cursor navigation, preserving the preferred horizontal column through
short rows and Copy. Reversing direction shrinks back to the anchor. Stale layout
metadata cannot create a range. Shared regressions cover wrapped/offscreen rows,
Unicode graphemes, shrink-to-anchor, cut/undo and stale-layout rejection; terminal
routing tests verify the corresponding modified up/down escape sequences.
`build/ios-field-vertical-range-host.log` proves actual native key decoding,
rendered row layout and exact clipboard text across a newline. Six native
keyboard tests pass in `build/ios-field-vertical-range.xcresult`, and the signed
device build passes in `build/ios-field-vertical-range-device.log`.

Native draggable selection handles and word-selection shortcuts remain open.
Physical keyboard operation on hardware still needs verification.

## Native composition input

`BerrryKeyboardInput` now subclasses UITextView so UIKit owns marked-text ranges,
selection within the active candidate, and candidate replacement. Its buffer
holds only unconfirmed composition; committed widget/terminal text remains in
the shared runtime. Confirmed text is forwarded once through the existing
composed-character key path, then cleared from the native buffer. A native label
above the shortcut bar previews the pending composition. Escape cancels it;
dismissing the keyboard discards it so it cannot leak into a newly focused field.
Arrow/accessory editing actions commit first. Physical keys during composition
are left to UIKit to resolve the candidate.

This implements the marked/confirmed distinction described by
[Apple's UITextInput contract](https://developer.apple.com/documentation/uikit/uitextinput).
Six native keyboard tests pass in `build/ios-ime-final.xcresult`, covering
composition revisions, candidate insertion/replacement, preview, Escape,
dismissal, ordinary committed text, deletion and control shortcuts. Three UI
regressions pass in `build/ios-ime-keyboard-ui.xcresult`: agent cursor editing,
field clipboard actions and terminal Fx launch/copy. The agent editing screenshot
was inspected. The signed device build passes in
`build/ios-ime-final-device.log`. UIKit assistant buttons are suppressed because
their default actions target the temporary buffer; widget editing remains in
the existing Edit menu.

The real Simplified Chinese Pinyin keyboard is exercised by
`node tools/ios/test-pinyin-keyboard.mjs <booted-simulator-UDID>`. The wrapper
saves the configured keyboard list, temporarily adds Pinyin, runs the UIKit test,
requires an actual pass (not a skip), verifies the widget clipboard is exactly
`你`, and restores the original list in a finally block. The UI test taps n/i,
checks the `ni` composition preview, selects the native candidate, then copies
the committed widget text. Initial evidence is
`build/ios-pinyin-keyboard.xcresult` and `build/ios-pinyin-clipboard.json`.
A follow-up real-keyboard sequence exposed composition surviving a canvas tap:
after confirming `你`, type a second `ni`, tap the field, then Select All/Copy.
The UI actions passed in `build/ios-pinyin-20261016-235921.xcresult`, but the
wrapper's exact clipboard check failed because the Edit action committed the
pending candidate at the moved caret. The canvas now cancels pending composition
before dispatching touch-down; keyboard synchronization also clears it when the
active route or focused widget owner changes. Confirmed widget text is untouched.
The same real-keyboard sequence passes with exact clipboard verification in
`build/ios-pinyin-20261017-000003.xcresult`; the signed device build passes in
`build/ios-ime-focus-device.log`. The simulator keyboard list was restored.

Native range selection of existing widget text, other IMEs, and physical-device
composition remain unverified.

That first UI run exposed a separate rendering gap: the committed character was
stored correctly but displayed as `?`. The iOS bundle now stages unmodified Noto
Sans CJK SC Regular 2.004 as the last font fallback. The fetch URL pins upstream
revision `f8d157532fbfaeda587e826d4cd5b21a49186f7c`; staging verifies SHA-256 and
bundles the upstream OFL license and Adobe attribution. This adds 16,437,364 bytes
before compression. Glyph shapes follow SC regional conventions, not per-locale
font selection. This is not a claim of universal Unicode font coverage.
The rerun in `build/ios-pinyin-20261016-235754.xcresult` passes with exact clipboard
verification; the inspected committed-candidate screenshot now renders `你`
correctly. The signed build passes in `build/ios-cjk-font-device.log`.

## Fx setup and agent panel actions

The agent panel's Fx setup button opens a native secure key/model sheet.
The credential and model are stored together in Keychain using
`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`; widget JavaScript receives no
credential read API and the secure field is never prefilled. Blank key preserves
the saved key, blank model selects the default, and Remove settings clears both.
Saved values are injected only into Fx ask/acp's private command environment.
Explicit environment values win; a custom gateway URL suppresses saved-key
injection. These settings do not configure Claude or Codex.

Setup stays gated until Save/Remove completes. The setup sheet finishes dismissal
before the operation reports an error, so validation/Keychain failures can show
their own alert. The UIKit regression in
`build/ios-agent-settings-error.xcresult` enters an invalid replacement model,
checks the visible error, reopens setup, verifies the original key/model remain,
and then preserves/removes them successfully. The signed build passes in
`build/ios-agent-settings-error-device.log`; this is not physical-device proof.

`AgentSettingsTests` exercises isolated Keychain save/preserve/validation/remove
and override precedence. The UIKit save/reopen/preserve/remove sequence passes
in `build/ios-agent-panel-forward.xcresult`, together with launching bundled Fx
help. The setup screenshot was inspected; a follow-up spacing correction
reserves the button height and text baseline before the empty-session message.
The actual Fx read-file/native-command loop passes in
`build/ios-agent-settings-gateway.xcresult`. These tests use dummy credentials,
not an external model service.

The launcher forwards agent-panel taps to the child that owns the edited prompt
and selected Fx session. This fixes New dropping typed text on focus-aware hosts
and saved-session taps launching before a continuation prompt was entered.
`tools/ios/tests/agent-prompt-editing.cjs` exercises the actual parent delivery,
child render/input path, and resulting new/resume handoff. Fx metadata and
terminal retry/handoff regressions also pass. The native host suite passes in
`build/ios-agent-panel-host.log`; the signed device build passes in
`build/ios-agent-panel-device.log`. Device execution remains unverified.

## Rejected agent launch recovery

When structured terminal launch is rejected (for example because the target
job is still running), the terminal retains the argv and target tab in order.
A visible Retry Agent / Discard panel lets the user retry the oldest request
or explicitly remove it. A failed retry retains the request; only a successful
launch removes it automatically. Retrying does not cancel the running job or
inject the prompt into its stdin. Closing a tab causes retry to start that tab's
shell before trying the retained argv.

The native terminal also rejects launch while a UTF-8 character or terminal
escape sequence is incomplete, and accepts launch again once that input has
been cancelled/completed. Shared tests in
`tools/ios/tests/agent-terminal-handoff.cjs` cover repeated continuations,
multiple failed launches, failed/successful retries, and actual Retry/Discard
input actions. Host regressions pass in `build/ios-agent-busy-host.log` and the
signed device build passes in `build/ios-agent-busy-device.log`.
`build/ios-agent-busy-retry-full.xcresult` passes all eleven terminal tests and
an actual UIKit sequence with sixteen occupied tabs: a running `cat` rejects
Fx help, the retry panel remains visible, Ctrl-C ends `cat`, and Retry runs Fx
and removes the panel. Both rejection/recovery screenshots were inspected.
This does not establish physical-device behavior.

## Saved Fx sessions

The iOS runtime exposes the command process home directory as
`env.system.homeDirectory`. Fx v0.0.20 keeps each session as one append-only
log, `$HOME/.fx/sessions/v2/<id>/log.jsonl`: every line starts
`{"v":1,"seq":N,"ts":ms,"kind":...}`, the first is `session_created` (its `id`
must match the folder, `role` must be `root`), and the title is the newest
`set` line with `key":"title"` and a JSON string value. The browser reads the
first and last 64 KB of the log for those and takes the newest `ts` as the
update time. The older layouts are still listed: `$HOME/.fx/sessions/<id>/session.json`
(Fx v0.0.14 schema 4 with `title` in the manifest; 0.4.x schema 3/event_log_v1
with the title in a bounded `display.json`, which wins when present). Other
schema versions are skipped. It validates session IDs and matching
IDs, sorts by update timestamp, and falls back to an untitled label
when the title is absent or damaged. Unreadable sessions are
skipped and retried on later renders. Reading the list never modifies Fx's
store or replaces its validation/recovery on resume.

Selecting an Fx row prepares a continuation prompt and changes New to Resume.
Enter or Resume with nonempty text launches `fx ask --resume <id> -- <prompt>`
(v0.0.20 removed `--resume-id`) through structured argv. Escape cancels the selected continuation. Fx's ask
command requires a prompt; selection alone therefore does not launch it.

`build/ios-fx-saved-session-run.xcresult` runs the real embedded Fx model/tool
loop against the local gateway fixture with persistence enabled, verifies its
session log (v0.0.20: `v2/<id>/log.jsonl`), and exports `[{id, log}]` as an attachment. The browser tests
in `tools/ios/tests/fx-sessions.cjs` pass against that generated metadata as well
as corrupt/missing metadata, ordering, Unicode titles, path validation and
continuation handoff cases. `build/ios-fx-resume-context.xcresult` also verifies a second model/tool loop
against the local gateway fixture: its first request includes the saved user
prompt and assistant answer plus the new continuation prompt, and the same
session ID gains new events. Physical-device browsing and external-provider
requests remain unverified.

Repeated Fx continuations reuse the existing terminal tab but launch a fresh
ask job instead of only switching tabs and dropping the new prompt.
`tools/ios/tests/agent-terminal-handoff.cjs` verifies two consecutive requests
reach structured argv on the same tab, including a multiline quoted prompt.
The exported manifests in `build/ios-fx-resume-context-attachments/` show the
same ID advancing from event 17 to 33. The agent-to-terminal UI regression
passes in `build/ios-fx-resume-handoff-ui.xcresult`; host regressions and the
signed device build pass in `build/ios-fx-resume-host.log` and
`build/ios-fx-resume-device.log`.

## Agent provider and structured terminal launch

On iOS, the agent panel defaults to the bundled Codex (since 2026-11-19; it
was Fx before). Codex and Fx sessions are listed from `$HOME/.codex/sessions`
and `$HOME/.fx/sessions` under the HOME commands get (`env.system.homeDirectory`).
Claude sessions (2026-12-07) come from `$HOME/.claude/projects/-Documents-berry-os`
when `Documents/berry-os` is a git checkout (the terminal starts there), else
`-home-berrry`; "New Claude" is offered once `Documents/claude/cli.js` exists
(`os/lib/_agents.js`, `iosClaudeDir`/`iosClaudeBin`). Not yet run on the iPad. The panel no longer shows the Fx setup button (the native
`env.agents.configure` sheet below still exists, unused). Android and Kindle retain Claude as their default; launch working
directories now come from their provider descriptors.

The iOS host exposes `env.termExecute(argv, tab)` for an idle terminal. It
starts native, JS or Fx jobs using structured arguments, the terminal's cwd/env,
and its existing streams, cancellation and size handling. It rejects busy
terminals and terminals with queued/partially edited input. The displayed
command uses escaped JSON argv so argument control bytes cannot alter the
terminal. WASM tools continue to use the native command registry's WASM runner.

Fx handoffs use this API, with `--` separating flags from the literal prompt.
An empty New action opens `fx --help`; a nonempty prompt runs `fx ask`.
Codex handoffs (the default since 2026-11-19) type `codex [prompt]` or
`codex resume <id> [prompt]` into the terminal; the panel lists Codex and Fx
sessions.

All terminal-session tests pass in `build/ios-terminal-argv-fixed.xcresult`,
including exact multiline/control argument handling, busy rejection, and Fx
version execution. Shared handoff tests pass in
`tools/ios/tests/agent-prompt-editing.cjs`; host regressions pass in
`build/ios-terminal-argv-host.log`, and the signed build passes in
`build/ios-agent-fx-device.log`.
`build/ios-agent-fx-argv.xcresult` verifies New opens the bundled Fx help through
the terminal; the inspected screenshot and copied transcript
(`build/ios-agent-fx-transcript.txt`) show actual Fx usage and the returned prompt.
This local help run does not validate credentials or a live model request.

## Embedded agent prompt editing

The launcher now lets its embedded agent panel own the prompt on hosts exposing
focus routing (`env.hasFocus`). Previously, keys reached the child but each
render replaced its edited text with the parent's empty `agentQuery`. Legacy
hosts without focus routing retain parent-owned prompt forwarding.

Agent fields explicitly use `submitOnEnter: true`, preserving Enter-to-launch
while ordinary multiline fields insert newlines. Cursor-only edits request a
redraw, and Up/Down in a nonempty prompt no longer also scroll the session list.

`build/ios-agent-vertical-owned.xcresult` exercises UIKit typing, Up, insertion,
Select All and Copy in the embedded panel. The inspected screenshot shows the
insertion on the previous wrapped row. Exact saved-state and clipboard checks
in `build/ios-agent-prompt-verification.json` confirm `X` at offset 55 of a
133-character prompt with no lost text and session scroll still zero. The
initial `ios-agent-vertical` run completed but its empty screenshot/state did
not establish editing; it exposed the parent/child ownership bug.
`tools/ios/tests/agent-prompt-editing.cjs` tests actual agent input submission,
redraw/navigation and modern/legacy parent rendering. Host regressions pass in
`build/ios-agent-prompt-host.log`, and the signed device build passes in
`build/ios-agent-prompt-device.log`. This does not verify Claude/Codex execution
inside iOS or physical-device keyboard behavior.

## Multiline field vertical navigation

Shared multiline fields accept Up/Down using the same measured visual rows as
their renderer. Movement keeps the desired horizontal position across shorter
rows and idle frames, uses grapheme boundaries, and reaches adjacent offscreen
rows so the existing caret scrolling follows. Horizontal movement, text edits,
taps and focus loss reset the desired column. Select All collapses to the start
with Up or the end with Down. Navigation uses the latest matching rendered
layout; stale text/cursor geometry is ignored until the next render.

`tools/ios/tests/field-cursor.cjs` covers hard/soft wraps, short rows, one-row
viewports, idle frames, emoji, selection collapse and horizontal reset. Shared
clipboard/history/editing regression tests pass. The real Foundation/QuickJS
host suite passes in `build/ios-field-vertical-host.log`; this is not physical
keyboard or IME validation.

## JS command exit status

Scripts can call `setExitStatus(code)` with an integer from 0 through 255.
The last valid call selects the status returned after normal completion,
including queued promise callbacks. It does not stop execution. For example:

```js
const result = exec(["cat", "missing-file"]);
print(result.stdout);
setExitStatus(result.status);
```

The host does not supply Node's `process` API. Exceptions and unhandled promise
rejections return 1 even after `setExitStatus(0)`; job cancellation still owns
status 130. Invalid types and out-of-range values throw without changing the
selected status. Each command VM owns its status independently.

`build/ios-js-exit-status.xcresult` passes explicit status, child/pipeline
propagation, queued output draining, validation, and promise-failure tests on
both JS execution paths.

## JS promise failure status

JS commands track rejected promises until queued jobs finish. An unhandled
rejection writes a diagnostic to stderr and returns status 1, including failures
from async functions and `.then()` callbacks. A catch attached during a later
microtask clears that rejection, so handled failures remain successful.
Tracking belongs to each command VM and is released before VM teardown;
rejection tracking allocations count against the VM memory limit. An
unprintable rejection reason still reports failure.

`build/ios-js-promises-before.xcresult` reproduced false success on both JS
backends. `build/ios-js-promises-after.xcresult` passes rejection/handling,
independent simultaneous rejections, recovery, and binary child regressions on
both backends. This does not add timers, a network event loop, or Node APIs.

## Binary JS child execution

`exec(argv, stdin, options)` and `execPipeline(stages, stdin, options)` now
accept string or ArrayBuffer stdin. Set `options.encoding` to `"buffer"` to
receive stdout and stderr as ArrayBuffers; the default remains `"utf8"` text.
Input is limited to 16 MiB; each captured output is limited to 1 MiB with
`truncated` reporting overflow. Invalid encoding/input types are rejected.
The regression covers NUL and invalid UTF-8, native/JS/WASM children, pipelines,
empty input, legacy text, and limits on both JS execution paths.
`build/ios-js-binary-child-fixed.xcresult` passes; the signed device build
passes in `build/ios-js-binary-child-device.log`. Device execution is unverified.

Update (2026-12-11): the embedded source is now Fx v0.0.20, commit
`1da8221cafc4df7893d5afd78ede6b93f1413837`, the revision the Kindle/Android
build (`hosts/kindle/build-fx-armv7.sh`) uses, so both share one
`hosts/kindle/artifacts/fx-src` checkout. See "Fx v0.0.20 on iOS" below.

Release check (2026-10-26): the embedded source was Fx v0.0.14, commit
`1a070af32cdfaf8cd0da6de3dc7f053302828b17` (tagged 2026-10-16). Upstream reset
its version numbers: v0.0.14 is newer than the v0.4.5 (`14f00f6b`) this app
shipped before, although it sorts lower; compare tag dates, not version
strings. v0.0.14 needs Zig 0.17.0. Claude/Codex artifact updates do not
establish iOS compatibility.

### Fx v0.0.14 on iOS (2026-10-26)

What changed for the embedded build:

- Zig 0.17.0. `zig build --zig-lib-dir` is gone, so `probe-fx-native.sh`
  passes the patched std through `ZIG_LIB_DIR`. Zig 0.17 defaults iOS to
  minos 18.0; the script targets `aarch64-ios.16.0` (and `-simulator`), and the
  framework reports minos 16.0.
- Device link: Zig 0.17's Mach-O linker reports every libSystem symbol as
  undefined against the iPhoneOS SDK (the simulator links). For `iphoneos` the
  script builds `fx-embedded` as a static archive (`-Dembedded-static=true`,
  compiler-rt bundled) and links the dylib with
  `xcrun clang -dynamiclib -Wl,-all_load ... -Wl,-headerpad_max_install_names`.
  The result links only libSystem and exports the 14 `berrry_fx_*` symbols; the
  headerpad check in `build-fx-framework.sh` still runs.
- `tools/ios/fx/embedded_process.zig` follows the 0.17 `Io` vtable (no
  `processSpawnPath`/`processReplacePath`; `SpawnOptions` has
  `exe`/`inherit_dirs`/`inherit_files`; network I/O goes through
  `io.operate(.net_read/.net_write)`). A socket receive timeout now surfaces as
  `ConnectionTimedOut`.
- Fx replaced `run_command` with a managed `shell` tool
  (`{"request":{"action":"run","command":...}}`) that resolves the user's login
  shell from passwd. The app has none, so every command failed with
  `MissingLoginShell`. `fx-ios-direct-executor.patch` makes
  `shell_resolver.environment` return the plain (legacy) command environment on
  iOS; admission and the shell tool both resolve through it, so the permission
  identity stays consistent, and commands still run through the direct executor
  or Berrry jobs.
- Default permission mode is `auto`: in-workspace writes and edits apply with no
  model review. The reviewer contract is now `{"decision":"clear"|"caution"}`.
  `FX_PERMISSION_MODE=ask` restores prompts (headless: exit 1 with
  `noninteractive_permission_prompt_unavailable`; Fx terminal: `Approve? [y/N]`).
- Saved sessions are schema 4 with `title` in `session.json`; titles come from
  a separate tool-less request to the gateway's title model. The session
  browser accepts schema 4 and the old schema 3 layout.

`BerrryFx` on a private simulator (`FxProbe-0014`, derived data
`build/ios-fx-0014-dd`): 18 tests, 17 passed, 1 skipped (the opt-in live HTTPS
test), 0 failures (`build/ios-fx-0014-probe.xcresult`,
`build/ios-fx-0014-probe.log`). The gateway fixture was updated for the
`shell` tool, the reviewer contract, ask mode for the refusal/approval cases,
title requests, idle preconnects, and schema 4 (resume progress is counted in
`events.jsonl`). `tools/ios/tests/fx-sessions.cjs` passes against the session
records the run attached. The `iphoneos` framework builds but has not run on
hardware.

### Fx v0.0.20 on iOS (2026-12-11)

- Zig 0.17.1 (`minimum_zig_version` of v0.0.20). `zig-ios-embedded-io.patch`
  was regenerated against its std (0.17.1 already drops `.ios` from the
  `NullFile` list, so that hunk is gone) and `prepare-fx-zig-library.mjs`
  checks the 0.17.1 `Io/Threaded.zig` SHA-256.
- The eight `fx-*.patch` files were rebased onto v0.0.20 (3-way, one commit
  per patch). Upstream changes they now follow: a closer thread ends fx on
  SIGINT/SIGTERM/SIGHUP (`agent/runtime/closer.zig`), so the library build
  starts no closer, installs no signal handlers and reopens the closer's claim
  per run (`closer.reopenForEmbeddedRun`); terminal hang-up checks
  (`terminal_hangup.zig`) read the borrowed descriptors; `FX_HOME` is reset
  with the other borrowed state; `useFxHomeFromEnv` returns an error instead
  of exiting the process.
- CLI semantics the probes now expect: an unknown flag (`fx --record`) and
  `fx replay` with no tape exit 2 (usage), not 1; `fx help --record` is help.
  An ACP session that is created and closed with no turn writes nothing
  (the pristine session is discarded), so `probe-fx-acp.mjs` checks only that
  anything written stays under the job HOME's `.fx`.

### Fx login on iOS

Two ways, both inside the app:

1. Terminal: run `fx login vercel` (a bare `fx login` first asks for the
   provider: vercel, google, codex or grok; pick with the arrows or 1-4 +
   Enter, Ctrl-C leaves it). Fx prints `Open https://vercel.com/oauth/device?...`
   and `Code: XXXX-XXXX`, then polls. Tap the terminal's Open link action (or
   open the URL on any other device), sign in to Vercel and approve the code.
   With several teams, pick one with the arrow keys + Enter. Fx prints
   `Signed in to Vercel.` and stores the session in its profile file under
   `$HOME/.fx` in the app container. Three Ctrl-C in a row cancel a login that
   is still polling.
2. Agent panel > Fx setup: paste an AI Gateway API key (Vercel dashboard > AI
   Gateway > API keys) and optionally a model. It is kept in the Keychain and
   passed to `fx ask`/`fx acp`/bare `fx` as `AI_GATEWAY_API_KEY`. `fx setup` in
   the terminal does the same into Fx's profile file instead.

`fx doctor` shows which credential is active; `fx logout` clears the login.
Nothing here was run with real credentials.

## Terminal output copying

Terminal Select All captures retained scrollback plus the live screen, and Copy
writes the snapshot to the system clipboard. Cut copies without deleting output
or sending bytes to the command. The selection is highlighted and stays fixed
while incoming output is drained; typing, Escape, touch/scroll, tab changes,
resize or session replacement clear it. Inline widgets are hidden while viewing
the selected text. History is bounded by the existing terminal ring; discarded
rows are not recoverable. Alternate screens copy only their own screen, excluding
primary-screen history. Partial mouse/touch range selection remains open.

The shared QuickJS engine (iOS, Kindle and Android) accepts
`env.termGetLines(tab, true)`, which adds a `text` property to the same screen
snapshot. Ordinary calls avoid constructing the complete text. Copy trims row-end
spaces and trailing blank rows, retains internal blank rows and explicit newlines,
and omits wide-character continuation cells. Actual soft wraps are joined, with
spaces at wrap boundaries preserved. Combining marks discarded by the terminal
cell model cannot be recovered. Older hosts lacking this property do not offer a partial
viewport snapshot under Select All.

Verification: `tools/ios/tests/terminal-clipboard.cjs` passes snapshot stability,
blank-line retention, tab isolation and deselection cases.
`build/ios-terminal-copy-final-host.log` verifies the real parser/API including
scrollback ring wrap, alternate screens, accented text, emoji and CJK without
continuation padding. `build/ios-terminal-copy-final.xcresult` passes the native
Edit-menu Terminal-to-Notes flow; inspected screenshots show selected output and
the pasted note, and `build/ios-terminal-copy-bytes.json` confirms exact saved
snapshot bytes. The signed iOS build and Android NDK build pass in
`build/ios-terminal-copy-final-device.log` and
`build/ios-terminal-copy-final-android-build.log`. Android runtime behavior and
physical-device clipboard permission flows remain unverified.

Wrap metadata now records a continuation only when a printable character
actually causes a wrap, rather than when the last column merely fills. This
keeps an explicit newline after an exactly full row intact. Scrollback stores the
continuation length and original column count, preserving spaces inside wrapped
text and avoiding padding before a wide character. Historical rows retain their
width when the viewport narrows; general terminal resize/reflow remains separate.
The local command editor still uses a horizontal viewport while typing, but
submission now prints the full command into the transcript before execution.
Previously only the visible editing slice remained in terminal history.
`build/ios-terminal-wrap-copy-host.log` verifies delayed wrap versus hard newline,
spaces at wrap boundaries, wide characters, disabled wrapping and historical
widths after narrowing. The first end-to-end saved-byte assertion exposed the
cropped command transcript; that was fixed in `TerminalSession.m` and covered by
the history/cursor-editing native test. All nine terminal tests and the long
command Copy-to-Notes flow pass in `build/ios-terminal-wrap-copy-final.xcresult`.
The selected-terminal screenshot shows the complete submitted command and output;
`build/ios-terminal-wrap-copy-bytes.json` confirms exactly five logical lines.
The signed iOS build passes in `build/ios-terminal-wrap-copy-final-device.log`;
the Android build passes in `build/ios-terminal-wrap-copy-android-build.log`.
Android runtime behavior remains unverified.

## Unicode terminal rendering and bundled fonts

Terminal drawing now iterates Unicode scalars rather than UTF-16 code units.
A supplementary character such as an emoji remains one glyph; subsequent cells,
attributes, cursor and selection retain the host's column positions (including
explicit padding cells for wide glyphs). This does not add combining-sequence
storage or shaping to the terminal cell model.

`tools/ios/prepare-font-resources.mjs`, invoked by `scripts/build-ios.sh`, stages
Droid Sans Mono plus the existing Noto symbol and monochrome emoji faces. It also
bundles their copyright notices and full license texts. Missing Noto assets give
a fetch-fonts instruction rather than silently building without them. iOS passes
its bundled fonts directory explicitly to the renderer; it previously packaged
only default.ttf while the fallback search looked under widgets/fonts. Mono
fonts now receive the same fallback chain regardless of which load path succeeds.
This improves symbol/emoji coverage in shared widgets too, but is not complete
Unicode/script coverage or color emoji support.

`tools/ios/tests/terminal-clipboard.cjs` verifies intact glyph arguments and cell
positions for emoji/CJK, attributes, cursor and selection. The real renderer in
`build/ios-terminal-unicode-final-host.log` resolves the bundled emoji and symbol
faces and verifies emoji pixels differ from question-mark substitution. The
Unicode terminal and long-command copy flows pass in
`build/ios-terminal-unicode.xcresult`; the inspected screenshot shows A, a
monochrome smiling face, and B in order. Final signed-device and simulator builds
pass in `build/ios-terminal-unicode-final-device.log` and
`build/ios-terminal-unicode-final-simulator.log`.
`build/ios-font-bundle-check.json` verifies all fonts, configuration, notices and
license texts in both built apps match staged resources byte-for-byte.

## Architecture

`hosts/ios/Runtime.m` is a host of the shared engine (`engine/*.c`, see
[architecture.md](architecture.md)): it fills the `BerrryHost` table
(`ios_host()`: frame hooks, capabilities, `env.native` services, soft keyboard,
NSURLSession http, ios_system terminals) and calls the same
`initialize_runner()` as the Kindle CLI host. Xcode compiles `engine/` (minus
`hosts/`) at -O2. The renderer, module loader,
widget contract, input dispatch, route stack, persistence, fonts, and Berrry
keyboard are compiled from the existing engine, not duplicated in a third host.
`Main.m` owns UIKit presentation, safe-area layout, physical keyboard events,
and touch translation. Widget QuickJS runs on its own `berrry.js` thread: main
posts input there and never waits for it, presents layers on the display link,
and draws the frame the JS thread last committed. UIKit services hop back to
main. Contracts: [threading.md](threading.md); `BERRRY_JS_THREAD=0` runs JS on
main for A/B. CLI JavaScript uses isolated runtimes on command worker threads.
`NSURLSession` supplies asynchronous HTTP, replacing curl subprocesses.
`env.http(url, opts)` without a callback is still sent (fire-and-forget), as on
Kindle and Android (`NativeTests/HttpTests.m`). If `berrry_start` fails, the
view shows one "could not start" label and later layout passes only resize
it; they do not retry the start.

App shader layers (`env.layers.gl`, Present Lab's Portal page) run on OpenGL
ES 3 on a third thread, `berrry.gl` (`hosts/ios/LayerGL.m`): neither main nor the
JS thread. It runs the executor Android's compositor runs
(`engine/layers/gles/layer_app_gl.c`: GLSL compile/link, buffers, uniforms,
draw into a surface FBO, repeat with the engine's time uniform). Each GL
surface renders into a ring of three IOSurface-backed `CVPixelBuffer`s through
`CVOpenGLESTextureCache`, so the GL texture and the IOSurface are the same
memory; after `glFinish` the frame is published and `LayerPresenter.m` sets that
IOSurface as the layer's `contents` on main (flipped upright, stretched over
the layer). JS commits wake the thread (`BerrryHost.app_gl_kick`); a repeating
batch re-runs at every tick of the thread's own `CADisplayLink` until
`repeat(false)`, then the link pauses. The thread stops before the app resigns
active (iOS kills GL in the background). `env.capabilities.appGl` and
`layers.stats().gpu` are true only when the ES3 context came up;
`BERRRY_APP_GL=0` keeps it down for A/B. A frame the presenter cannot express
(a page swipe over layers) composites in software without the GL layer. Each
batch should clear its surface: the ring means a batch draws over the frame
from three batches ago, not the last one.

Capabilities enable core widgets and network. The UIKit host installs a local
terminal, WKWebView browser, system clipboard, document pickers, audio playback,
foreground location, contacts, calendar, camera, the portable vector map, and screen light/torch controls.
Remaining Android-only providers and telephony stay gated. Foundation-only host tests do not advertise UIKit services.
The launcher filters on capabilities for every host that supplies them.

The canvas renders at native pixel resolution and reallocates/reflows when
the safe-area view size or display scale changes. Rotation is enabled, and
iPad windows can participate in multitasking. Resizing retains the JS runtime,
navigation, editor state, and jobs; it cancels gestures in old coordinates and
rebuilds hit zones and accessibility bounds. UIKit now supplies the iOS on-screen
keyboard through `KeyboardInput.m` and the existing `env.showKeyboard/hideKeyboard`
contract. The shared drawn keyboard remains the fallback in the Foundation host.
Docked keyboard overlap, including its accessory row, is reported in physical
pixels as `env.system.keyboardInset`; floating keyboards do not reserve the full
bottom edge. Escape, Tab, one-shot Control and arrow buttons preserve terminal
shortcuts. Widgets still own text and cursor state. Autocorrection is disabled;
marked-text IME composition, native selection/edit menus and full Unicode editing
remain unfinished and are not established by this basic `UIKeyInput` bridge.
Hot reload and additional native providers also remain future work.

Native keyboard verification: `build/ios-native-keyboard-visible.xcresult` passes
three actual UI flows (Notes typing/relaunch, portrait/landscape typing, and
terminal `echo hi`) plus two input/Control unit tests. Screenshots were inspected,
and the saved note bytes start with exactly `ab` and `abc` for the respective
flows (`build/ios-native-keyboard-persistence.json`). `build/ios-native-keyboard-host-final.log` verifies keyboard mode/inset,
show/hide and suppression of drawn keyboard zones. The simulator must run with
Connect Hardware Keyboard disabled; the first two attempts found keys below the
screen while hardware-keyboard emulation was active. The signed device build
passes in `build/ios-native-keyboard-device-final.log`. After limiting keyboard
focus changes to explicit requests, `build/ios-native-keyboard-focus.xcresult`
also passes Notes typing/relaunch and browser overlay navigation/dismissal.
Physical keyboard handling,
floating keyboards, third-party keyboards and hardware iPad behavior remain
unverified. Hardware key mapping is now shared by the canvas and keyboard
responder: Control-letter shortcuts, Tab, keypad Enter, forward Delete,
Home/End and Page Up/Down retain their command identity instead of inserting
UIKit's special-character representation. Mixed press batches preserve unhandled
presses. The shared input decoder also no longer drops composed characters over
seven UTF-8 bytes; this fixes delivery, not font coverage or grapheme-aware editing.
`build/ios-keyboard-editing.xcresult` passes three native input tests and
`build/ios-keyboard-editing-host.log` verifies composed emoji and Control events
through the shared dispatcher. `build/ios-keyboard-cancel.xcresult` passes the
actual accessory Ctrl-C interaction: the inspected screenshot shows `cat`,
`^C`, exit 130, then `echo resumed` producing `resumed`.
The updated signed build succeeds in `build/ios-keyboard-editing-device.log`.
These simulator/injected mapping tests do not establish physical-keyboard behavior.

Unicode editing now uses `env.text.boundary(text, utf16Index, direction)` on iOS:
Foundation supplies previous/next composed-character boundaries and floor snapping
(direction zero). Shared fields and Notes use these boundaries for deletion,
left/right movement, selection endpoints and line wrapping. Notes forward Delete
also joins lines at end-of-line. Text-field maximum lengths retain their UTF-16
limit but reject complete characters that do not fit, preserving existing text;
embedded Backspace and multiline CRLF paste use the same input path. Other hosts
without this API retain a surrogate-pair-safe fallback, not full grapheme support.
`node tools/ios/tests/text-editing.cjs` verifies editing, selection-safe wrapping,
length limits, numeric filtering and line joining. The actual QuickJS/Foundation
regression in `build/ios-text-boundaries-complete-host.log` inserts accented text,
flags, skin-tone and ZWJ emoji into Notes, moves across them, deletes in both
directions, and verifies the saved file returns to identical baseline bytes.
It also checks the native boundary API and shared field deletion/length limits.
`build/ios-text-boundaries-ui.xcresult` passes native-keyboard Notes rotation.
Font coverage, grapheme-aware editing in other widgets and native IME/selection
integration remain unfinished; preserving text bytes does not establish glyph
rendering. The signed build is recorded in
`build/ios-text-boundaries-final-device.log`.

Notes clipboard actions: the iOS keyboard's Edit menu and Command-A/C/X/V map to
SelectAll/Copy/Cut/Paste widget events. The keyboard responder also exposes the
standard UIKit edit action selectors. Notes copies/cuts its selected range,
normalizes composed-character endpoints, and replaces selections with multiline
paste (CRLF/CR become LF). Failed clipboard writes leave cut text intact; an
unavailable or empty clipboard leaves the selection unchanged. Large pastes use
array concatenation rather than a variable-length argument list. These actions
are currently implemented in Notes; other shared fields and terminal clipboard
integration remain work, as do full native selection handles and IME composition.
`tools/ios/tests/text-editing.cjs` covers reversed selections, multiline insertion,
copy/cut/paste and failed writes. `build/ios-notes-clipboard-host.log` verifies a
real QuickJS Notes round trip through the clipboard bridge. The native menu UI
flow and three keyboard tests pass in `build/ios-notes-clipboard.xcresult`;
inspected screenshots show the empty cut state and restored note. The resulting
file exactly matches all 462 starter-note bytes, recorded in
`build/ios-notes-clipboard-bytes.json`. The signed build succeeds in
`build/ios-notes-clipboard-device.log`. Cross-app paste permission flows and
physical Command-key shortcuts remain unverified.

Terminal Paste events (Edit menu / Command-V) now use the existing terminal paste
path, preserving the target tab and normalizing CRLF/CR/Unicode line separators
while removing NUL. iOS terminal writes enter a 4 MiB bounded queue instead of
silently losing an unwritten suffix when the nonblocking socket fills. The
main-thread pump drains at most 4096 input bytes per tick under existing job/output
backpressure. Writes are accepted in full or rejected with a visible terminal
message and false return from `termWrite/termPaste`. EOF stays ordered behind
queued bytes; Ctrl-C bypasses and clears queued input. Stop clears the queue.
A consumed offset avoids copying the whole remaining paste on every tick.
`tools/ios/tests/terminal-clipboard.cjs` checks event routing, normalization and
tab preservation. `build/ios-terminal-paste-queue-verified.xcresult` passes all six
terminal session tests, including exact delivery of a 303,104-byte paste to a
running command, ordered EOF, oversized rejection, cancellation and recovery.
`build/ios-terminal-paste-host.log` passes the shared host regressions. Terminal
selection/copy and cross-app paste permission flows still need implementation or
verification; this change does not establish bracketed-paste support for TUIs.
`build/ios-terminal-paste-ui.xcresult` passes both the native Ctrl-C recovery flow
and a Notes-to-terminal copy/paste flow. The inspected screenshot shows the pasted
`echo clipboard-ok` command, its `clipboard-ok` output and the next prompt.
The signed build succeeds in `build/ios-terminal-paste-device.log`.

Bracketed paste now matches the existing Android terminal's DEC mode 2004
behavior: `CSI ? 2004 h/l` enables/disables it, and terminal reset clears it.
`termPaste` frames UTF-8 data with `CSI 200 ~` and `CSI 201 ~`; ordinary typing
remains unframed. Both markers and contents are accepted or rejected together.
On iOS, negotiated paste uses a distinct queue entry that bypasses canonical
line editing and preserves CR/LF, escape and control bytes for the receiving
program. Entries retain their target job identity; remaining data is discarded
if that job exits, rather than interpreted as commands for a later job. At the
local prompt, stale negotiated framing is stripped. The queue retains the 4 MiB
byte bound and additionally limits pending entries to 8192, draining up to 4096
bytes across entries per tick. Explicit Ctrl-C still interrupts and clears input.
`build/ios-bracketed-paste-final-host.log` checks mode negotiation/reset, exact
UTF-8 framing, normal typing and atomic rejection through QuickJS.
`build/ios-bracketed-paste-final.xcresult` passes seven native session tests and
both terminal paste/cancellation UI flows. The follow-up
`build/ios-bracketed-paste-cr.xcresult` checks that Enter after literal paste is
not suppressed by a prior command's CR, alongside the session regressions.
The byte probe verifies markers and embedded controls reach the command exactly.
This does not establish full termios/raw-key handling for arbitrary TUIs or a
completed Fx/agent interaction. The signed build is recorded in
`build/ios-bracketed-paste-final-device.log`.

Local prompt recovery now emits a mode-restoration sequence after a job's output
streams drain and before exit status/the next prompt. CAN aborts unfinished
escape sequences; synchronized output and bracketed paste are disabled, the
primary screen is restored, and cursor visibility, wrapping, scroll region,
origin, insert mode and attributes return to prompt defaults. Cursor save/restore
preserves pending right-edge wrapping, so recovery does not overwrite the last
output character. The shared decoder now handles CAN/SUB cancellation in every
parser state. This is prompt cleanup, not a screen erase or full terminal reset.
`build/ios-terminal-prompt-complete-host.log` checks an unfinished OSC after altered
modes, retained primary-screen content/cursor, and the right-edge case.
`build/ios-terminal-prompt-verified.xcresult` passes eight session tests, including
a command exiting with status 7 after leaving an unfinished OSC and altered modes,
then successfully running another command. The initial test run required a test
reader fix: matching raw reset bytes uses literal NSString comparison even when
the preceding output contains Unicode. The signed build is recorded in
`build/ios-terminal-prompt-device.log`. The two terminal paste/Ctrl-C UI
flows pass in `build/ios-terminal-prompt-ui.xcresult`; the inspected screenshot
retains command output and shows the next prompt and visible cursor.

Terminal query replies now use a dedicated native literal-input transport instead
of writing to the socket and passing through canonical line editing. Cursor
position (`CSI 6 n`) and primary device-attribute queries retain their existing
response bytes. The queue binds accepted replies to the running job, preserving
ordering/backpressure; replies are rejected with no active job, after job exit,
or after stdin has been finished. They never become local prompt input.
`build/ios-terminal-replies-host.log` checks exact parser response bytes and
session identity. `build/ios-terminal-replies.xcresult` passes nine session tests,
including a real native command that emits a query, reads the six-byte response
without a newline, and exits successfully; idle/post-exit replies are rejected.
The signed device build is recorded in `build/ios-terminal-replies-device.log`.
This fixes the existing two query response paths, not arbitrary terminal query
coverage or complete interactive-tool compatibility.

Shared `fieldInput/inputField` controls now handle Select All, Copy, Cut and Paste
from the native Edit menu/Command mappings. Select All has a visible black/white
highlight in single-line and multiline fields; typing, Backspace or Delete
replaces/removes the selected value. Paste uses the field's existing filters,
length limits and composed-character handling. Empty clipboard contents, rejected
numeric input and failed clipboard writes preserve selected text. Selection is
transient widget cache state, checked against the current value to avoid stale
selection after programmatic changes, and cleared on processed focus loss/taps.
These controls support whole-value selection; arbitrary range selection and
native drag handles remain unimplemented. Cursor editing is described below.
`node tools/ios/tests/field-clipboard.cjs` passes the selection, filtering, failure,
focus and external-change cases. The real QuickJS cache/clipboard bridge passes
in `build/ios-field-clipboard-final-host.log`, alongside existing host regressions.
The Converter Edit-menu flow passes in `build/ios-field-clipboard.xcresult`;
inspected screenshots show the highlight and restored 12.5, and
`build/ios-field-clipboard-state.json` confirms replacement typing saves exactly 7.
Text-editing, Clock, contacts dispatch and event-editor lifecycle checks also pass.
The signed device build succeeds in `build/ios-field-clipboard-device.log`.

Notes now supports Undo/Redo from the native Edit menu and Command-Z /
Shift-Command-Z. Each text-changing input records text, cursor, selection and
scroll position in per-widget process cache; undo and redo also autosave the
restored text. New edits after undo discard the redo branch, while external text
changes invalidate stale history. History retains at most 50 snapshots and
1,048,576 UTF-16 text units across both stacks; older snapshots are dropped,
and an individual snapshot above that limit cannot be undone. History is not
saved across process restarts. Typing is currently one undo step per committed
input event, without word-level coalescing. This is not integrated with UIKit's
three-finger editing gestures.
`tools/ios/tests/text-editing.cjs` covers restoration, multiline replacement,
branching, external changes and count/text bounds. `build/ios-notes-undo-host.log`
verifies actual native key decoding, QuickJS cache and exact restored file bytes.
`build/ios-notes-undo.xcresult` passes the Edit-menu flow and three keyboard tests;
inspected attachments show Undo restores the selected starter note and Redo
removes it. The signed device build passes in `build/ios-notes-undo-device.log`.
Physical Command-key input remains unverified on hardware.

Shared fields also handle Undo/Redo, restoring the previous value and whole-value
selection. Histories are independent by field ID within each widget, bounded to
50 snapshots / 1,048,576 UTF-16 text units, and retained only for this process.
Rejected input, failed cuts and empty pastes do not discard redo; actual new
edits do. External value changes or changes to filter/maxLen/multiline settings
invalidate the field's history. Undo only runs while focused and reports changes
through the ordinary field result so consuming apps recalculate/save as usual.
Custom function filters with changed closed-over state should change their field
ID or clear `_fieldHistory:<id>`; a closure's changing behavior cannot be detected
from its function text.
Verification: field clipboard/history and Notes text-editing Node tests pass,
as do existing Clock, contacts and event-editor checks. The real QuickJS runtime
in `build/ios-field-undo-host.log` verifies undo restores 12.5 plus its selection
and redo clears it. The Converter UI flow passes in
`build/ios-field-undo-verified.xcresult`; inspected screenshots show restored
selected 12.5 / 1.25 cm, then redo's empty value / 0 cm. Final replacement typing
is confirmed as input 7 in `build/ios-field-undo-state.json`. The initial UI run
failed because the numeric keyboard's disabled Undo button made the test label
ambiguous; the test now addresses menu-cell buttons specifically. The signed
device build passes in `build/ios-field-undo-device.log`. The system keyboard's
own Undo control and three-finger gestures remain unconnected to widget history.

Shared fields now retain a grapheme-boundary cursor in per-field process cache.
Left/Right move it, Home/End go to the beginning/end of the value, Backspace and
Delete remove the previous/next cluster, and typing/paste insert at the cursor.
Left/Right collapse Select All to the corresponding edge. Undo/redo also restore
cursor position; external text changes reset the cursor to the new value's end.
Numeric insertion validates the whole candidate so rejecting a character never
silently strips an existing suffix. Multiline Enter inserts a newline instead of
submitting; single-line Enter retains its submission behavior.
Drawing follows the cursor, scrolls single-line values horizontally, and uses
source-offset-preserving grapheme wrapping for multiline fields. Taps choose the
nearest visible caret stop from the last drawn layout. Layout caches retain only
visible stops so long values do not create one cache entry per character.
Partial range selection and native IME/drag
handles remain open; Home/End currently mean the whole field, not the visual line.
`tools/ios/tests/field-cursor.cjs` verifies middle edits, graphemes, undo cursor,
numeric suffix protection, newline rules, visible tap stops and caret placement;
field clipboard/history, Notes, Clock, contacts and event-editor regressions pass.
`build/ios-field-cursor-final-host.log` verifies native key decoding through the
real shared field. Both Converter cursor and clipboard UI flows pass in
`build/ios-field-cursor-final.xcresult`. Inspected screenshots show 12.5 becoming
123.5 by middle insertion, then 13.5 by middle backspace/undo/redo; conversion
results update accordingly. Saved input 13.5 is recorded in
`build/ios-field-cursor-state.json`. The signed device build passes in
`build/ios-field-cursor-final-device.log`. Tap geometry and multiline behavior
have focused JS tests; their device UI behavior and physical keys still need
verification.




Resize verification: `build/ios-resize-host.log` covers repeated landscape and
400-point-wide layouts, retained route/editor contents and cursor, invalid-size
rejection, cancellation of an in-flight touch, and typing through newly laid-out
keyboard zones. `build/ios-resize-final.xcresult` passes the actual UIKit
portrait/landscape/portrait typing test and browser-overlay regression (two
tests). The landscape screen attachment was inspected for reflow and complete
keyboard bounds. Real Split View/Stage Manager interactions remain unverified.
The signed build and iPad installation succeed in `build/ios-resize-device.log`
and `build/ios-resize-ipad-install.log`; the fresh launch is rejected because the
iPad is locked (`build/ios-resize-ipad-launch.log`). This is not a hardware
rotation pass.

## Virtual paths for commands and agents

iOS moves the app's data container to a new UUID on every install, so any
absolute path a tool saved went stale (Codex lost its trust entries and
`codex resume` failed with "no rollout found"). Everything the terminal runs
(ios_system commands, the WASI shell, lg2, rg, Codex, Fx, Claude Code) now
sees a fixed namespace instead:

```text
/home/berrry      <container>/Library/Application Support/home   HOME
/Documents ...    <container>/Documents (also /Library, /tmp, /SystemData)
/opt/berrry/app   the app bundle
anything else     unchanged (/dev/null, /usr, /System)
a stale container or bundle path   maps to the current one
```

- **Core:** `tools/ios/vfs/berrry_vfs.{h,c}`, pure string mapping, tested on the
  Mac by `sh tools/ios/vfs/tests/run.sh` (ASan/UBSan core, real file
  operations through the stand-ins, and the prefixed variant).
- **Per image:** `tools/ios/vfs/berrry_vfs_libc.c` defines hidden libc
  stand-ins (open, stat, rename, getcwd, realpath, fcntl F_GETPATH, glob,
  fts, mkstemp, confstr, getpwuid, ...) and includes the core, so the linker
  binds that image's own calls to them and nothing else changes. Each image
  configures itself from `confstr(_CS_DARWIN_USER_TEMP_DIR)` and is a
  passthrough outside an iOS app container. Linked into ios_system + files/
  shell/text/awk (`build-command-frameworks.sh`, patch
  `ios-system-vfs.patch`), lg2, RipgrepEmbedded, CodexEmbedded
  (`codex-ios-embedded.patch` build.rs) and FxEmbedded
  (`fx-ios-virtual-paths.patch`). `-DBERRRY_VFS_NO_<FN>` drops a stand-in an
  image defines itself (Codex chdir/fcntl, rg open/openat/opendir/fcntl,
  ios_system's exported chdir). Check with `nm -u`: no path-taking libc
  symbol may be imported.
- **The cwd is real underneath**, getcwd reports it virtually; a symlink
  target is stored real (the kernel follows it) and read back virtually.
- **App image:** keeps libSystem's calls. `hosts/ios/VirtualPaths.{h,m}` maps at
  the boundary: `CommandJob` stores a virtual directory and environment
  (HOME=/home/berrry, TMPDIR=/tmp/) and enters the real one; CommandJS,
  CommandMixed redirects, CommandWasi output, CommandCodex (CODEX_HOME) and
  CommandClaude map by hand. The Claude host runs in the app image, so
  `ClaudeHost.m` opts in per file with `berrry_vfs_redirect.h`
  (stand-ins named `berrry_vfs_p_*`, built with `-DBERRRY_VFS_PREFIX`).
- **Migration:** Codex's config.toml `[projects."..."]` and state_5.sqlite
  `threads` rows, and Claude's `~/.claude/projects/<cwd slug>` and
  `~/.claude.json` trust keys, are rewritten from container paths (any
  install) to virtual ones the first time each tool starts.
- **Widgets are not inside it:** `env.system.homeDirectory` and the JS runtime
  keep real paths.
- **Tests:** `tools/ios/test-claude-host-mac.sh` (vfs checks with
  `BERRRY_VFS_CONTAINER`), `NativeTests/CommandJobTests.m`
  `testCommandsSeeVirtualPaths`, `testCodexTrustFollowsTheAppContainer`,
  `testCodexThreadsFollowTheAppContainer`,
  `testClaudeProjectsFollowTheAppContainer`.
- **Known edges:** `..` out of `/home/berrry` is lexical (`/home`); `df` and
  `mount` show real mount points; a dash build needs the stand-ins in its
  image.

## Photos, folders and Open in Berrry

Three ways for the rest of the iPad to reach Berrry, each a layer-4 lib over
an iOS object, each behind a capability (absent on Kindle and the Mac host):

```
  key           JS lib            env object     host file
  photoLibrary  lib/_photos.js    env.photos     PhotosProvider.m
  folderAccess  lib/_folders.js   env.folders    OpenIn.m (BerrryFolders)
  openIn        lib/_inbox.js     env.inbox      OpenIn.m (BerrryInbox),
                                                 ShareExtension/
```

**Photos.** Full read/write PhotoKit access (`NSPhotoLibraryUsageDescription`,
`NSPhotoLibraryAddUsageDescription`). `env.photos.status()` is sync; `request`,
`albums`, `assets(album, offset, limit<=500)`, `thumbs(ids, px)`,
`image(id, px)`, `export(id, dir)` and `save(path)` return Promises.
Thumbnails and views are baseline JPEGs in `Library/Caches/berrry-photos`
(stb_image cannot read HEIC), drawn with `env.image` like any file. Gallery
opens on the library (Recents, Albums; Files switches back to the folder
scan), pages thumbnails like before and asks only for the visible page's.
The viewer's To Photos and Camera's `+ Photos` pill save into the library
(add-only prompt the first time). Android: MediaStore through `env.jni` would
back the same lib calls; not done (the DCIM scan covers the camera roll).

**Folders.** Files > Folder+ opens the system folder picker
(UTTypeFolder, not a copy). Each pick is a security-scoped bookmark in
`Library/Application Support/berrry/folders.json`, resolved at every launch
(stale ones refreshed) with access held for the process, and linked as
`$HOME/folders/<name>` (`/home/berrry/folders/<name>` for commands and agents),
so the terminal, git and the agents work in it in place. Files lists linked
folders at the top of Documents, in brackets.

**Open in Berrry.** The app declares document types at Alternate rank (text and
code, markdown, PDF, Office, images, archives, any file) and
`LSSupportsOpeningDocumentsInPlace`. An opened file lands in the inbox,
`Documents/data/inbox/<id>/manifest.json` + the files (an in-place original
is bookmarked, not copied), and `berrry://app.openin@full` opens the chooser.
The `BerrryShare` share extension writes the same entry for files, photos,
links and text (up to 20 items). The chooser offers New <provider> session
(the item paths, as agent paths, in the prompt), Attach to a session (the
merged session list; a session live in a terminal tab gets the prompt pasted
there, otherwise it is resumed with it), Save to Files (`Documents/Shared`) and
Dismiss. The manifest's `status` moves from `new` to `agent`/`saved`/`dismissed`.

How the extension hands over: with an app group (`BERRRY_APP_GROUP=1
scripts/build-ios.sh`) it writes `<group>/inbox/<id>/` and the app moves the
entry in at launch and every foreground. The group `group.com.berrry.os` has
to be registered for the signing team once (Xcode, Berrry and BerrryShare
targets, Signing & Capabilities, App Groups, +): command-line automatic signing
turns the capability on but leaves the group list empty, and the build fails on
the profile. Without the group (the default build) the extension puts the
entry on the team-scoped named pasteboard `com.berrry.os.inbox` (manifest +
file bytes, 64 MB cap) and the app reads it the same way. The DIY build then
opens `berrry://app.openin@full` from the extension; the store build
(`BERRRY_STORE=1`) only says "Saved. Open Berrry to continue." (opening the
containing app from a share extension is not an allowed API).

Android hook point (not wired): `VibeNativeActivity.onNewIntent` for
`ACTION_SEND`/`ACTION_SEND_MULTIPLE`/`ACTION_VIEW` copies each content stream
into `vibe/data/inbox/<id>/` with the same manifest and navigates to
`app.openin@full`; the chooser is host-agnostic JS.

Permissions considered and left out, because no feature uses them yet: media
library (music has no Apple Music browser), motion, speech recognition,
reminders. Local network is already declared for the BCP bridge.

## env.objc: calling Objective-C from JS

The iOS counterpart of Android's `env.jni` (`hosts/ios/ObjcBridge.m`): a lib
under `os/lib/` calls any Objective-C API by name and picks up edits with hot
reload, no app rebuild. Calls go through `NSMethodSignature` +
`NSInvocation`; nothing is generated at run time.

**Gate.** DIY build only. `hosts/ios/project.yml` defines
`BERRRY_OBJC_BRIDGE=1`; `ObjcBridge.h` turns it off for a store build
(`BERRRY_STORE=1 scripts/build-ios.sh`), the Mac host and any build that does
not set it, and `tools/ios/standalone-project.rb` sets it to 0 for standalone
apps. Where it is on, `env.capabilities.objc` is true and `env.objc` exists;
everywhere else both are absent/false. Widgets do not call it directly: the
feature goes in a lib (`lib/_objc.js` and its callers), which falls back to
the other hosts' backends.

```
  var O = env.objc;
  O.cls('UIDevice')                 class handle, or null
  h.call(sel, ...args)              = O.call(h, sel, ...args), on the JS thread
  h.main(sel, ...args)              = O.main(h, sel, ...args), dispatch_sync on main
  h.callRaw(sel, ...), h.mainRaw    = O.raw / O.mainRaw: an object result stays a
                                    handle (NSString, NSNumber too)
  h.responds(sel)                   = O.responds(h, sel)
  h.toJS()                          = O.toJS(h): deep NSArray/NSDictionary/NSData/NSDate
  h.className(), h.toString()       class name, -description
  O.isHandle(v)
  O.block(shape, fn)                a native block that calls fn on the JS thread
  O.delegate(protocol, {sel: fn})   an object answering those protocol methods
  O.pin(h) -> n, O.fromPin(n) -> h, O.release(n) -> bool
  O.constant(name)                  an exported NSString/object constant, or null
  O.constantNumber(name, type='d')  an exported scalar constant ('f', 'i', 'q'...)
  O.color(h)                        CGColor/UIColor handle -> {r, g, b, a}, or null
```

Example (`lib/_objc.js` keepScreenOn, which `lib/_android.js` keepScreenOn
uses on iOS, so `app.map@full` directions keep the iPad awake):

```js
var app = env.objc.cls('UIApplication').main('sharedApplication');
app.main('setIdleTimerDisabled:', true);
```

**Conversions.** Arguments: `id` takes a handle, a string (NSString), a number
(NSNumber), a boolean, null/undefined (nil), an array (NSArray) or plain object
(NSDictionary), recursively, and an ArrayBuffer or typed array (NSData). `Class`
also takes a class name. `SEL` takes a selector string. Integer, float,
double, BOOL and `char *` scalars convert from numbers/booleans/strings.
Structs: CGRect `{x, y, w, h}` (also `width`/`height`), CGPoint `{x, y}`,
CGSize `{w, h}`, NSRange `{location, length}`, UIEdgeInsets `{top, left,
bottom, right}`, CGVector `{dx, dy}`. A pointer argument takes null, and an
`NSError **` (`^@`) also takes an array that receives the value in `[0]`:

```js
var err = [];
var ok = dev.call('lockForConfiguration:', err);   // err[0]: NSError handle or null
```

Results: NSString, NSNumber (CFBoolean as a boolean), nil/NSNull, scalars,
SELs and the structs above become JS values; every other object (NSArray and
NSDictionary included) comes back as a handle; `toJS()` converts deeply.
`alloc`/`new`/`copy`/`mutableCopy`/`init` results follow the ARC ownership
rules, so `O.cls('NSMutableArray').call('alloc').call('init')` leaks nothing.
`callRaw` (and `O.raw`, `mainRaw`) keeps an object result as a handle, so an
NSString can be the receiver of the next call:

```js
var name = O.cls('NSString').callRaw('stringWithString:', 'Zoë');
name.call('rangeOfString:options:', 'zoe', 1 | 128).length   // 3: case + diacritic insensitive
```

An integer argument past 2^53 rides a double; an unsigned 64-bit one up to
2^64 (a mask, `NSUIntegerMax`) converts through `uint64_t`. A JS number turns
into an integer NSNumber only when it is finite, integral and below 2^53;
NaN, Infinity and the rest stay doubles.

**Core Foundation handles.** A pointer to an opaque CF struct (`^{CGColor=}`,
`^{CGImage=}`, `^{CGPath=}`, `^{__CFString=}`, `^{__CVBuffer=}`,
`^{__SecTrust=}`, `^{opaqueCMSampleBuffer=}` ...: names starting `__CF`, `CG`,
`__CG`, `__CT`, `__CV`, `__Sec`, `__IOSurface`, `opaqueCM`, minus CGPDF's
non-CF types) is passed and returned as a handle. A CF object is an
Objective-C object at run time, so the handle retains and releases it like any
other (CFRetain/CFRelease underneath); `copy`/`new`/`create` results are taken
as owned. A toll-free bridged one converts like its Foundation twin (a
`^{__CFString=}` result is a JS string). `O.color(h)` reads a CGColor (or
UIColor) handle as `{r, g, b, a}` in extended sRGB, the values
`-[UIColor getRed:green:blue:alpha:]` gives:

```js
var c = O.color(calendar.call('CGColor'));   // {r: 0.2, g: 0.6, b: 1, a: 1}
```

**Constants.** `O.constant('AVMediaTypeVideo')` is `dlsym(RTLD_DEFAULT, name)`
read as an `id` and converted like a result ('vide'); likewise `CNLabelHome`,
`EKEventStoreChangedNotification`, `UIApplicationDidBecomeActiveNotification`.
`O.constantNumber('AVCaptureMaxAvailableTorchLevel', 'f')` reads a scalar of
that type. Both are null when the symbol is not there (its framework is not
loaded); `lib/_objc.js` `constant(env, name, fallback)` /
`constantNumber(env, name, type, fallback)` add the header value as a fallback.
Enum values are not symbols: write them as numbers.

An unsupported type (a C array, a union, an unknown struct, another pointer, a
varargs method), a wrong argument count or an unknown selector throws a JS
TypeError before the call; an NSException raised by the call becomes a JS
error with its name and reason. Nothing crashes on bad input from JS.

**Handles.** A QuickJS class whose finalizer releases the object (on main for
a UIResponder or a UIGestureRecognizer; everything else, CALayer included,
where the last handle goes). Pin what must outlive its handle or a hot reload (an observer,
a weakly held delegate): `pin(h)` retains it under a number, `fromPin(n)` makes
a new handle, `release(n)` lets it go. Pins survive hot reload.

**Threading** (`docs/threading.md`). Every `env.objc` call runs on the JS
thread. `call` runs the method there too, which is right for Foundation and
most framework objects; UIKit (anything a UIView, UIApplication, UIDevice or
the main window touches) goes through `main()`, which converts the arguments
on the JS thread, runs the invocation in `dispatch_sync` on main and returns
its result. Main never waits for the JS thread, so that cannot deadlock; with
`BERRRY_JS_THREAD=0` it just runs inline. Keep main-thread calls short.

**Blocks.** iOS forbids generating code, so blocks come in fixed shapes,
written natively. The shape is the block's encoding without the block itself:

```
  'v'    void (^)(void)
  'vB'   void (^)(BOOL)
  'vB@'  void (^)(BOOL, NSError *)
  'v@'   void (^)(id)              (also NSNotification *, ...)
  'v@@'  void (^)(id, NSError *)
  'vq'   void (^)(NSInteger)       ('vl' accepted)
  'vd'   void (^)(double)
answering (below):
  'v@^B'   void (^)(id, BOOL *stop)                 fn(obj) -> true stops
  'v@Q^B'  void (^)(id, NSUInteger, BOOL *stop)     fn(obj, idx)  ('v@L^B' accepted)
  'v@@^B'  void (^)(id key, id obj, BOOL *stop)     fn(key, obj)
  'q@@'    NSComparator                            fn(a, b) -> <0, 0, >0  ('l@@' accepted)
```

`O.block('vB@', function (ok, err) { ... })` returns a handle to pass where
the method wants the block (an `@?` argument takes only these handles or
null; a bare JS function throws). Whatever thread the framework calls it on,
the block boxes its arguments and posts the JS function to the JS thread, then
the screen repaints, like an `env.http` reply. JS never runs on main. Another
shape is a new case in `js_block`.

The answering shapes return something the caller reads the moment the block
returns (a stop flag, a comparison), so they run fn synchronously instead,
when the block is called on the JS thread. That is the case for synchronous
enumerators and sorts called with `h.call`: `-[CNContactStore
enumerateContactsWithFetchRequest:error:usingBlock:]`, `-[NSArray
enumerateObjectsUsingBlock:]`, `sortedArrayUsingComparator:`.

```js
store.call('enumerateContactsWithFetchRequest:error:usingBlock:', req, err,
  O.block('v@^B', function (contact) { out.push(contact.call('identifier')); return out.length >= 10; }));
var sorted = arr.call('sortedArrayUsingComparator:', O.block('q@@', function (a, b) { return a - b; }));
```

Called on any other thread, the JS thread is busy: inside this very call (the
callee handed the block to other threads and waits, as
`NSEnumerationConcurrent` does) or in a `dispatch_sync` to main (`h.main`).
Blocking that thread until JS ran would deadlock, so there a stop block posts fn
like any other block and answers stop=NO, and a comparator answers
NSOrderedSame without JS; each logs once. If fn throws during the call, the rest
is skipped (stop=YES, comparisons 0) and the call rethrows the exception when
the method returns.

**Delegates.** `O.delegate('NSCacheDelegate', {'cache:willEvictObject:':
function (cache, obj) {}})` checks each key against the protocol (required and
optional instance methods; unknown keys throw) and returns an object that
conforms to it and answers only those selectors, through
`forwardInvocation:`. The JS function runs later on the JS thread, so a
delegate method with a result returns zero (nil, 0, NO) to its caller: use it
for notifications, not for questions the framework needs answered now. Most
delegate properties are weak: keep the handle (a module variable, or `pin`).

**Hot reload.** The JS functions behind blocks and delegates are freed with
the context (`berrry_objc_forget_all`, next to `http_forget_all` in
`Runtime.m`); a native block or delegate still held by UIKit then calls
nothing.

**Limits.** Only what the Objective-C runtime can see: no Swift-only APIs
(SwiftUI, Swift structs/enums, async functions), no C functions (Core
Graphics, Core Foundation calls; CF objects pass through as handles, and
`O.color` is the one CG read), no varargs methods, fixed block shapes,
no struct types beyond the list above, no pointer arguments other than null,
`NSError **` and CF handles. Delegate methods cannot return a value to their
caller. Answering blocks answer only on the JS thread.

**Timing.** `performance.now()` (installed by the shared engine on every host,
`engine/runtime.c`, unless QuickJS has its own) is ms since the first JS
context as a double, CLOCK_MONOTONIC, sub-microsecond resolution; it ignores
the testbed's virtual clock. `app.objcbench@full()` times with it.

**Test.** `app.objctest@full()` (`os/dev/objctest@full/index.js`, a Dev-mode
widget) runs 43 checks (classes, scalars, strings, arrays,
dictionaries, NSData, structs, out-errors, exceptions, ownership, pins,
`main()`, the `v`/`v@`/`vB` blocks, an NSCacheDelegate, the stop blocks and a
throw inside one, a comparator sort, a concurrent enumeration posted off the JS
thread, CGColor handles and `color()`, constants, `callRaw`, unsigned 64-bit
and NaN/Infinity arguments, `performance.now`) and draws PASS/FAIL per line;
Run again repeats them. Results also go to `data/objctest.json`. The same checks run on the Mac against
QuickJS with Foundation and AppKit standing in for UIKit (the `main()` check
then uses NSProcessInfo; only the UIView `vB` check fails there).

## Build

Requires Xcode with iOS platform support and `xcodegen` on PATH. The build
script reuses the pinned QuickJS 2026-06-04 dependency from the Kindle build.
Fx currently requires an Apple Silicon build host. The build fetches missing
Fx v0.0.14 and Zig 0.17.0 inputs, verifies their pinned revision/archive checksum,
and builds the embedded framework. Existing shared Kindle sources are preserved.

```sh
bash scripts/build-ios.sh iphonesimulator CODE_SIGN_IDENTITY=- ARCHS=arm64
xcrun simctl install booted build/ios/Build/Products/Debug-iphonesimulator/Berrry.app
xcrun simctl launch booted com.berrry.os
```

For hardware, sign in through Xcode Settings > Accounts, trust the Mac on the
iPad, enable Developer Mode when prompted, then build with automatic signing:

```sh
bash scripts/build-ios.sh iphoneos -allowProvisioningUpdates
open hosts/ios/Berrry.xcodeproj
```

Choose the connected iPad in Xcode and Run. For a different signing team, pass
`DEVELOPMENT_TEAM=YOUR_TEAM_ID` to the build script or select the team in Xcode.
The generated project and Info.plist are ignored; edit `project.yml` instead.
Signing and installing do not require uninstalling an existing app.

`BERRRY_IOS_SLIM=1` builds a phone-sized app: 87 MB instead of 523 MB (iPhone,
Debug, with Wine). It leaves out Codex (401 MB), `gh` (37 MB) and Fx's three
extra copies (one `fx` run at a time), and uses its own derived data
(`build/ios-slim`), so test bundles from earlier test runs are not embedded.
Each missing part reports "not bundled" when run. Install it with
`xcrun devicectl device install app --device <udid> build/ios-slim/Build/Products/Debug-iphoneos/Berrry.app`.

### New device checklist

Installing the app is not the whole setup. Without a workdir checkout the app
runs its bundled widgets, and the agents start in an empty `Documents` with no
`AGENTS.md`, so Codex does not know it is inside Berrry. One script does it all:

```sh
scripts/ios-setup-device.sh <udid>          # build + install + key + clone + relaunch
scripts/ios-setup-device.sh <udid> --pull   # later: update a clean checkout
```

- It runs `Lg2CommandTests/testProvisionWorkdirRepo` (see "Workdir repo"),
  which makes an ssh key inside the app, adds the public key as a
  **read-only** deploy key titled `<device name> berrry-os` (`--rw` for
  read-write), clones into `Documents/berry-os` and relaunches.
- Deploy keys cannot be limited to a branch, and branch rules need GitHub Pro
  on a private repo, so devices get read-only keys: they pull, and changes made
  on the device are copied off by hand.
- The private key never leaves the device, so every device has its own deploy
  key (GitHub also refuses one key on two repos).
- `xcrun devicectl list devices` gives the UDID (the Hostname column, before
  `.coredevice.local`).

Screenshots of a device on iOS 17 and later: `idevicescreenshot` fails
("screenshotr: Invalid service") and `devicectl` has no screenshot command.
Start a tunnel once in its own Terminal window (`sudo uvx pymobiledevice3
remote tunneld`, it needs a password and stays in the foreground), then
`uvx pymobiledevice3 developer dvt screenshot --tunnel <udid> out.png` reads
the screen without launching or touching the app. Run the screenshot with its
own `UV_CACHE_DIR`: the sudo run leaves root-owned files in the default uv
cache.

## Boot guard and rescue

The same built-in rescue screen as Android (`engine/rescue/rescue.js`), wired
by `hosts/ios/RescueHost.{h,m}`. Policy, background-kill rule, actions and why
iOS has no Normal mode: docs/security-modes.md, "iOS".

```sh
bash tools/ios/test-rescue-host.sh          # guard + actions on the Mac (14 cases)
xcrun devicectl device process launch --device <udid> --payload-url berrry://rescue com.berrry.os   # iOS 17+
```

On the iPad (iOS 16, not on `devicectl`), `NativeTests/RescueTests` opens
`berrry://rescue` through the app delegate. Settings > Rescue opens it too.
Swiping the app away from the app switcher does not count toward the crash
loop (it was a clean background first). The crash-loop path is tested by
`RescueUITests` through a hook: `BERRRY_BOOT_GUARD_TEST=1` (or `reset`, which
empties it first) makes launches under test count against a separate guard
file, `Library/Application Support/berrry/guard-test/boot-guard`, and
`XCUIApplication.terminate()` stands in for the crash. `Start Berrry OS`
clears it.

## Data and resources

The canvas renders at the attached screen's pixel scale (2x on the iPad Air),
with matching engine density, touch coordinates, and accessibility bounds.
iOS leaves the unsupported retained-layer API absent so widgets draw static
fallbacks, including the filled active-page dot and pager arrows.

The build copies widget JavaScript and the existing default font into the app
bundle. It does not bundle `vibe/data` or existing user state. Writable data
lives in `Documents/data`, saved widget state and routes in `Documents/state`.
File sharing exposes Documents through Finder / Files. App updates preserve it.

The engine persists changes during rendering and at background/termination
boundaries. No network endpoint or remote-control listener is exposed; the
only control channel is the file bridge below, reachable over USB by whoever
can read the app's container.

## Remote control (vibe-data over afcclient)

The `vibe-data` bridge works on iOS as on Android, with files in the app's
container instead of `/sdcard`: `Runtime.m` `bridge_poll` (JS thread, every
tick, at most every 100 ms) picks up `Documents/data/claude-query.json`,
unlinks it, starts `services/claude_bridge` if the current context has no
subscriber (iOS runs no other services; a hot reload makes a new context, so
it starts again), and dispatches `claude_query` with `_reply` set to
`claude-reply.json`; the bridge writes the reply to
`Documents/data/claude-reply.json` (env.fs writes land in `Documents/data`).
From the Mac:

```sh
export BERRRY_IOS_UDID=$IPAD_UDID
node scripts/vibe-data --ios system info
node scripts/vibe-data --ios wine status
node scripts/vibe-data --ios wine key --key Down          # tap: released 100 ms later
node scripts/vibe-data --ios wine shot --pull /tmp/shots  # -> data.localPath (PNG)
```

`--ios` puts the query under a temp name and `mv`s it into place (the poll
never reads half a file), then `get`s the reply until its `reqId` matches and
`rm`s it. Each afcclient call takes about a second, so a request is 3-5 s and
the default `--timeout` is 30 s with `--ios`. `--adb` is the same over adb for
an Android phone. The `wine` provider (`providers/wine`) is described in
`docs/berrry-wine.md`, "Remote control".

### Over USB (iproxy) and Wi-Fi (vibe-data --host)

The control protocol over TCP (`engine/bridge_net.c`, docs/control-protocol.md,
docs/architecture.md "The control protocol (BCP) and the network bridge"):
~20 ms a request instead of ~5 s. The app always listens on
`127.0.0.1:8765`; with `iproxy` installed (libimobiledevice), `vibe-data --ios`
forwards a Mac port to it over USB and only uses afc once, to fetch the token
(a `bridge.info` query; the token is in `Library/Application Support/berrry/`,
out of reach of afc). For Wi-Fi, a `Documents/data/bridge.conf` with
`bind=lan` (and restart the app):

```sh
export BERRRY_IOS_UDID=$IPAD_UDID
printf 'port=8765\nbind=lan\n' > /tmp/bridge.conf
afcclient -u $BERRRY_IOS_UDID --container com.berrry.os put /tmp/bridge.conf /Documents/data/bridge.conf
# relaunch Berrry, then (the first call fetches the token over USB with a
# bridge.info query into build/bridge/<ip>.json; a refused auth refetches it):
node scripts/vibe-data --host <ipad-ip> --ios --time wine status
node scripts/vibe-data --host <ipad-ip> wine shot --pull /tmp/shots   # PNG inline, one round trip
# off again (takes effect at the next launch):
afcclient -u $BERRRY_IOS_UDID --container com.berrry.os rm /Documents/data/bridge.conf
```

`BERRRY_BRIDGE_PORT` / `BERRRY_BRIDGE_BIND` in the launch environment (a UI
test) work too and win over the file. The iPad's address: `nc -z -G 1
192.168.1.$i 8765` over the subnet, or Settings > Wi-Fi. Info.plist carries
`NSLocalNetworkUsageDescription` in case iOS asks about local-network access.
Anyone on the same Wi-Fi can reach the port (the token is what keeps them
out, and it crosses the network in clear HTTP): enable it on a trusted
network only and remove `bridge.conf` when done; `bind=local` keeps it on
127.0.0.1. Measured 2026-11-17 (iPad Air 5, SkiFree running): status median
21 ms (p90 36 ms, n=30), key/mouse 24-32 ms, an 820x1108 shot (2.7 MB PNG,
inline base64) 410-445 ms; the same status over `--ios` 5.2 s.

The app has to be running in the foreground. ios-deploy installs it but cannot
start it without `--debug`, and this iPad (iOS 16) is not on `devicectl`, so
a UI test brings it up and keeps it open: `WineControlsTests/testHoldOpenForRemote`
with `TEST_RUNNER_HOLD_APP=<catalog id>` (empty: the desktop),
`TEST_RUNNER_HOLD_EXTRA` (default `&stats=1`) and `TEST_RUNNER_HOLD_SECONDS`
(default 600). It runs with `BERRRY_BUNDLED_WIDGETS=1`, so the bundled JS
(rsync'd into `build/ios-resources/widgets/` before the build) is what runs; a
normal launch runs `Documents/berry-os/os`
instead, so copy changed widget JS there too.

## Validation

```sh
xcodebuild -project hosts/ios/Berrry.xcodeproj -scheme Berrry \
  -destination 'platform=iOS Simulator,name=iPad (10th generation)' \
  -derivedDataPath build/ios CODE_SIGN_IDENTITY=- test
bash hosts/kindle/build-berrry-js-runner.sh host
bash tools/lint-render-input.sh
node tools/ios/test-http.mjs
```

The UI smoke test navigates from the dashboard to the app grid, checks that
unsupported phone functionality is hidden, opens Notes, types through the
Berrry keyboard, navigates back, and relaunches to check saved navigation.
Debug UI tests use a UUID directory under Documents/TestRuns to isolate state
without resetting the app. The same directory survives the relaunch check. Screenshots are attached to the Xcode test result.
A Debug test run writes `data/settings.json` with `onboarded:true`, so tests
start on the launcher instead of the first-run welcome screen; set
`BERRRY_TEST_WELCOME=1` to keep the fresh-run welcome (`testWelcomeOnFreshRun`).

The native smoke test compiles the actual iOS adapter for macOS and checks
POST, headers, body, JSON and invalid-URL errors against a local fixture. It
also verifies hardware/overlay typing, cursor position, cancelled touches,
and note writes in a temporary Documents directory.
This complements the simulator UI tests; it does not substitute for testing
network access on the physical iPad.
The native test also checks the 2x framebuffer and samples actual pager pixels
to verify that only the selected dot is filled after changing pages.

## Page drag start trace (2026-12-11, iPad Air 5, iOS 27.2)

`BERRRY_SWIPE_TRACE=1` logs every touch, JS job, publish, presented scene
(swipe slot offsets) and drawRect to `Documents/swipe-trace.log` on the
engine's clock. `BERRRY_TEST_DRAGS="x0,y0,x1,y1,moveMs,holdMs,gapMs;..."`
(Debug, fractions of the view) plays drags through `berrry_touch` 6 s after
boot, for when XCUITest cannot start (iOS 17+ asks for the passcode on the
device to enable UI automation); `HomeDragTraceTests` drives the same drags
through XCUITest. Run, pull, read:

```sh
xcrun devicectl device process launch --device <id> --terminate-existing \
  --environment-variables '{"BERRRY_TEST_RUN":"<uuid>","BERRRY_BUNDLED_WIDGETS":"1","BERRRY_SWIPE_TRACE":"1","BERRRY_TEST_DRAGS":"0.85,0.5,0.15,0.5,1900,200,2000"}' com.berrry.os
xcrun devicectl device copy from --device <id> --domain-type appDataContainer \
  --domain-identifier com.berrry.os --source Documents/swipe-trace.log --destination trace.log
```

What it found on the home pager (slow drags, 150-300 pt/s): the page sat
still until JS's drag start (dragStart 24 pt = 48 px, ~90 ms at 300 pt/s,
~185 ms at 150 pt/s), then jumped 56-60 px in one frame; the reveal then held
main ~30 ms in the CA commit (straight-alpha page bands premultiplied there),
dropping 1-2 vsyncs. Fixed by: the page trails the finger by the start slop
(no jump), swipe bands opaque (commit ~10 ms), the band drag starting on the
display link at 10 px (home's swipeBand) with a page's own cards riding the
pre-reveal slide (they made the scene inexpressible, and the software
fallback froze the page for the whole drag).

## Physical iPad bring-up (2026-10-15)

The iPad Air 5 on iPadOS 16.5.1 is paired, Developer Mode is enabled, and
Apple Development signing works. USB installation succeeded with:

```sh
ios-deploy --id "$IPAD_UDID" \
  --bundle build/ios-device/Build/Products/Debug-iphoneos/Berrry.app --no-wifi
```

The host tool is `ios-deploy` 1.12.2 (`brew install ios-deploy`). If its launch
path cannot locate Symbols, populate the matching DeviceSupport directory:

```sh
ios-deploy --id "$IPAD_UDID" --no-wifi \
  --symbols "$HOME/Library/Developer/Xcode/iOS DeviceSupport/16.5.1 (20F75)/Symbols"
ios-deploy --id "$IPAD_UDID" --no-wifi --noinstall --justlaunch \
  --bundle build/ios-device/Build/Products/Debug-iphoneos/Berrry.app
ios-deploy --id "$IPAD_UDID" --no-wifi \
  --bundle_id com.berrry.os --get_pid
```

Launch succeeded and the independent process check returned PID 513 after
the launcher exited. Home state files were also confirmed in Documents/state.
Always specify the iPad UDID: Xcode's GUI had selected the attached iPhone,
producing a misleading locked-device dialog. A temporary xctrace launch ends
with its recording and should not be used to leave the app running.

The updated native/JS/WASM command runtime was signed and installed on this
same iPad on 2026-10-16. Device discovery and developer-image mounting succeeded,
but a fresh launch was rejected by Apple's service: the device "was not, or
could not be, unlocked." Installation is verified; execution of this updated
runtime is not. Evidence: `build/ios-current-device-build.log`,
`build/ios-current-device-install.log`, and
`build/ios-current-device-launch.log`.

Signed hardware-test artifacts are prepared for both native services/commands
and Fx. `BerrryNative` is a dedicated unit-test scheme; it avoids building the
separate UI-test runner, whose device provisioning profile is currently missing.
Both native-only and Fx `build-for-testing` completed, the test-run files resolve
to existing host/test bundles, and the assembled host passes deep/strict code
signature verification. Build evidence:
`build/ios-current-native-only-device-test-build.log` and
`build/ios-current-device-test-build.log`. Once the iPad is unlocked, run:

```sh
xcodebuild test-without-building \
  -xctestrun build/ios-device/Build/Products/BerrryNative_iphoneos18.2-arm64.xctestrun \
  -destination "platform=iOS,id=$IPAD_UDID"
xcodebuild test-without-building \
  -xctestrun build/ios-device/Build/Products/BerrryFx_iphoneos18.2-arm64.xctestrun \
  -destination "platform=iOS,id=$IPAD_UDID"
```

These commands run tests on the iPad; the Mac is build/test tooling, not an
execution host for deployed commands or agents. Prepared test bundles are not
evidence that hardware tests have passed.


## Physical iPad run (2026-10-17, iPad Air 5, iOS 16.5.1)

First full `BerrryNative` run on hardware: 123 tests, 111 pass, 6 fail, 6
skipped (`build/ios-ipad-native.xcresult`). Fixes:

- `rm -rf`, `cp -R`, `find` and the other fts commands changed the whole app's
  cwd. The fts patch used `FTS_THREAD_FCHDIR`, a private libc flag that iOS
  16.5 ignores, so fts fell back to process-wide `fchdir`. Once that directory
  was deleted, `getcwd` failed and ios_system's `initSessionParameters` did
  `strcpy(NULL)` (SIGSEGV in `testNativeCommandsAndPipelineInApp`).
  `ios-system-fts-cwd.patch` now uses `FTS_NOCHDIR`: fts walks full paths and
  never changes directory, on any iOS version. `find -execdir` is the one
  option that needs chdir.
- `pwd` printed `~/tmp/...` (a-Shell bookmark), and passed the path to
  `fprintf` as the format string. `ios-system-pwd.patch` prints the absolute
  path with `%s`.
- Tests compared `/var/...` with `/private/var/...`. They now compare
  `realpath` (`canonicalPath` in `CommandJobTests.m`).
- `LightController` refuses brightness changes while the app is inactive. That
  is correct, but the device test host can be inactive. The check is injectable
  (`applicationActive`), and the test now also asserts the background refusal.

After the fixes: iPad 123 tests, 117 pass, 0 fail, 6 skipped
(`build/ios-ipad-native3.xcresult`); simulator 118 pass, 0 fail, 5 skipped
(`build/ios-sim-native3.xcresult`).

## Linux guest: the GPL flavor (`linux`, `agy`), 2026-12-08

Google's Antigravity CLI (`agy`) ships only as a Linux/Android arm64 binary
and its terms forbid modifying it. On iOS it runs unmodified inside
ios-linuxkit (rcarmo's iSH fork: an AArch64 Linux user-mode kernel with the
Asbestos threaded-code interpreter, no JIT). ios-linuxkit is GPLv3, so it is a
build flavor, not part of the default app:

- `BERRRY_LINUXKIT=1 bash scripts/build-ios.sh iphoneos` fetches upstream at a
  pinned revision (`tools/ios/fetch-linuxkit.sh` -> `build/linuxkit-src`),
  applies `tools/ios/patches/linuxkit/*.patch` and builds
  `LinuxkitEmbedded.framework` (`tools/ios/build-linuxkit-framework.sh`; the
  glue `berrry_linuxkit.c` exports one function, `berrry_linuxkit_run`). A
  post-compile phase embeds and signs it, and the license texts go to
  `legal/`. That build as a whole is GPL-3.0; Settings > About says so
  (`env.system.license`, `env.capabilities.linuxGuest`).
- The default build (`BERRRY_LINUXKIT` unset/0) fetches nothing and embeds
  nothing: the phase deletes any stale framework. `CommandLinux.m` (MIT) only
  dlopens the framework when it is in the bundle; the app binary itself has
  no linuxkit symbols even in the GPL flavor (checked with `nm`).
- `tools/ios/patches/linuxkit/` is the repo's only GPL directory (its
  `LICENSE.md`). The patch adds LDAPR, fixes exit status, an exit hang and
  lock starvation, an opt-in `ISH_HWCAP`, and Darwin `posix_spawn`.
- Guest root: `tools/ios/prepare-linuxkit-rootfs.sh OUT --add
  /usr/local/bin/agy=<your agy binary>` builds a fakefs root from the
  sha256-pinned Alpine 3.24.2 aarch64 minirootfs. Copy it into the app with
  `afcclient -u <udid> --container com.berrry.os -- put -r OUT
  /Documents/linux/alpine` (271 MB with agy, 19 s over USB). Neither the root
  nor agy is ever committed or bundled.
- Commands: `agy ARGS` runs `/usr/local/bin/agy`; `linux CMD ARGS` runs any
  guest command; bare `linux` is a login shell. The first run boots the guest
  kernel (busybox init as pid 1) and it stays for the process. Each run gets
  a guest pty with the tab's size; Ctrl-C reaches the guest's line discipline.
  While a run is live the app holds the same keepalive as `service.jobs`
  (`berrry_keepalive_native`; `BERRRY_LINUX_KEEPALIVE=0` turns it off).

Measured on Vlad's iPad Air 5 (M1, iOS 16.5.1), typed into a Berrry terminal
(`NativeTests/LinuxkitCommandTests.m`), agy 1.5.25, never signed in:

| | iPad, in Berrry | M1 Mac, linuxkit CLI | M1, no emulator |
| --- | --- | --- | --- |
| guest boot + `echo` | 0.14 s | | |
| `agy --version` | 2.22 s first, 1.92 s warm | 2.2-2.7 s (glue harness 3.35 s) | 0.27 s |
| `agy --help` | 1.92 s | 3.49 s (harness) | |
| `agy models` ("Please sign in", exit 1) | 3.7-4.1 s | 9.3 s (harness) | |
| plain `agy` to "Select login method" | 4.4-4.6 s | ~30 s | ~30 s |

- Memory: the app is 83 MB before, 200-300 MB while agy runs, peak
  phys_footprint 426 MB (subcommands) and 327 MB (login menu). No jetsam.
- Size: `LinuxkitEmbedded.framework` 636 KB; guest root 271 MB, of which agy
  is 258 MB and Alpine 13 MB.
- JS thread while agy runs: every round trip (a state save posted to the JS
  thread, once a second) answered, worst 294 ms, none missed.
- Ctrl-C at the login menu: agy needs a second Ctrl-C; the prompt is back
  after ~10 s in the test (it waits 5 s between presses).
- Cross-app localhost works: a guest TCP server on 127.0.0.1:7070 answers
  another app (the UI-test runner) in 1-3 ms. A guest socket is a host socket.
- Background (guest TCP server + a 5 s heartbeat file, app sent Home, probed
  from the Mac through iproxy). The earlier "freezes within 3 s of Home,
  keepalive on or off" was the test harness, not iOS: when an XCUITest ends,
  testmanagerd drops its hold and launchd SIGKILLs the app (syslog:
  `termination reported by launchd (2, 9, 9)`) about 0.5 s after Home. While
  the runner still holds the app it is never suspended, so neither result
  says anything. `tools/ios/linuxkit-background-probe.sh KEEPALIVE OUT`
  measures it without XCTest instead: devicectl launch (no debugger) with
  `BERRRY_LINUX_PROBE_BG` starting the guest server, Settings opened to
  background it, probes at 10 s / 60 s / 5 min, then the heartbeat gaps.

  | run (2026-12-08, iPad, GPL build incl. patch 0002) | 10 s | 60 s | 5 min | heartbeat gaps > 7 s |
  | --- | --- | --- | --- | --- |
  | before: XCUITest, detached, keepalive 0 or 1 | dead | dead | dead | stops at Home |
  | after: devicectl probe, keepalive 1 | OK 3 ms | OK 10 ms | OK (alive at +38 min) | none |
  | after: devicectl probe, keepalive 0 | dead | dead | dead | stops at Home (RunningBoard: running-suspended) |
  | home-screen icon launch, keepalive 0 (2026-12-09) | dead | dead | dead | stops at Home (running-suspended 0.5 s after Home) |
  | home-screen icon launch, keepalive 1 (2026-12-09) | OK 3 ms | OK 4 ms | OK 5 ms (guest up 312.7 s) | none through +297 s |

  RunningBoard logs the devicectl-launched app as "not managed", but it is
  still suspended (keepalive 0: `taskState 3`, `running-suspended-NotVisible`),
  so the keepalive 1 row is the keepalive working, not a launch exemption.
  A launch from the home-screen icon is measured with
  `linuxkit-background-probe.sh --attach KEEPALIVE OUT`: it writes
  `Documents/linux/probe-bg.env` (the Debug app reads it when launched without
  an environment), waits for a person to tap the icon and press Home, and
  times the probes from the app's own `app: background` line in
  `Documents/linux/probe-bg.log`. `tools/ios/linuxkit-home-icon-probe.sh
  KEEPALIVE TAG` does the tapping too: it kills a running Berrry (a tap would
  only resume it, and probe-bg.env is read at launch), then
  `BerrryUITests/HomeIconLaunchTests` taps the icon on SpringBoard, waits for
  the guest server and presses Home. The runner never launches or touches
  com.berrry.os, so this is an ordinary user launch (the two icon rows above).
  The iPad must stay unlocked (Auto-Lock off) or xcodebuild stops at
  "Unlock ... to Continue". Store builds (`BERRRY_STORE=1`) get no
  silent audio, only the ~30 s background task, so a guest server there
  stops shortly after Home.
Logs: `build/linuxkit-logs/` (build, `test-*.log`, `detach-*.txt`).

### Claude Code 2.1.339+ in the guest (`claude-latest`), 2026-12-29

From 2.1.339 the official Claude Code binaries are Bun AOT machine code
(`docs/claude-aot-translation-feasibility.md`): no JS for the QuickJS `claude`
command, which stays at 2.1.337. The official `linux-arm64-musl` build needs
only `/lib/ld-musl-aarch64.so.1`, which Alpine has, so it runs unmodified in
the guest: no loader patch, no `patchelf`, no Bun/JSC switches, no linuxkit
patch. Nothing broke: Bun's 37.8 GiB of address-space reservations fit the
guest's 48-bit page table (`PROT_NONE` costs nothing there), its fault-site
checks, futex/epoll and `/proc` reads all work in the interpreter, and it
asks for no executable memory (no JIT: `BUN_JSC_useJIT`,
`BUN_JSC_useConcurrentGC`, `GIGACAGE_ENABLED=0` change nothing).

- Fetch it like `scripts/install-claude-musl.sh` does: `curl
  https://downloads.claude.ai/claude-code-releases/latest`, then
  `<ver>/linux-arm64-musl/claude`, checked against the `checksum` in
  `<ver>/manifest.json`, into `build/claude-ios/<ver>/` (git-ignored; Claude
  Code is not redistributable, so never committed or bundled). 2.1.358:
  341,996,568 bytes.
- New guest root: `tools/ios/prepare-linuxkit-rootfs.sh OUT --add
  /usr/local/bin/claude=build/claude-ios/<ver>/claude` (336 MB with Alpine;
  add `--add /usr/local/bin/agy=...` to keep agy).
- Existing guest root (keeps agy and its state): copy the binary to
  `Documents/linux/alpine/data/usr/local/bin/claude` (devicectl `copy to`,
  65 s over Wi-Fi), and give fakefs an entry for it: pull `meta.db` (and
  `-wal`), add a `paths` row plus a `stats` row copied from agy's
  (`0100755`, root), set `meta.db_inode = 0`, push it back with an empty
  `-wal` and a zeroed `-shm` while the app is not running. A `db_inode`
  mismatch makes fakefs rebuild its inode map from the host files on the next
  boot, so the new row survives.
- Commands (`CommandLinux.m`): `claude-latest ARGS` runs
  `/usr/local/bin/claude` in the guest; `linux claude ARGS` works too. Both
  get `DISABLE_AUTOUPDATER=1` (the updater would fetch another 340 MB into
  the guest). The guest `HOME` is `/root`, so it never sees the app's
  Claude login; first start shows the welcome and theme screens.
- Network: `/etc/resolv.conf` comes from the rootfs script; Bun carries its
  own CA roots, so no CA bundle is needed.
- Probe: the Debug app's `BERRRY_LINUX_PROBE_BG` takes a `;`-separated list
  of Berrry commands (`T=N cmd` = give it N s, then two Ctrl-C) and logs each
  output chunk with its time plus, per run, wall, first output and peak
  phys_footprint (sampled every 20 ms) to `Documents/linux/probe-bg.log`.
  Launch with `devicectl device process launch --environment-variables
  '{"BERRRY_LINUX_PROBE_BG":"claude-latest --version; T=60 claude-latest"}'
  com.berrry.os`; no XCTest.

Claude Code 2.1.358, never signed in:

| | iPad Air 5, in Berrry | M1 Mac, linuxkit CLI (`ish -f`) | M1, native (Docker arm64) | 2.1.337, QuickJS `claude` |
| --- | --- | --- | --- | --- |
| `--version` | pending | 0.20-0.34 s, 40 MB | 0.20-0.30 s | iPad pending |
| `--help` | pending | 5.7-29 s wall, 2.2-2.9 s CPU, 77-79 MB | 0.55-0.63 s | iPad pending |
| plain `claude`, first byte | pending | 6.1-13.3 s | 0.7-1.7 s | |
| plain `claude` to "Welcome to Claude Code" | pending | 7.7-16.0 s, 118 MB | 0.7-1.8 s, 136 MB | Mac: 1.4-1.7 s to the prompt (2.1.310 vs 2.1.337 table below) |

iPad: pending. The build below was installed on the iPad Air (2026-12-29),
the binary and the new `meta.db` copied in, but every `devicectl process
launch` for 25 min failed with "device was not, or could not be, unlocked",
so nothing ran there yet. To measure (unlock the iPad first):

```bash
xcrun devicectl device process launch --device <iPad> --terminate-existing \
  --environment-variables '{"BERRRY_LINUX_PROBE_BG":"linux /bin/echo hi; claude-latest --version; claude-latest --version; claude-latest --help; T=60 claude-latest; claude --version; claude --help"}' \
  com.berrry.os
xcrun devicectl device copy from --device <iPad> --domain-type appDataContainer \
  --domain-identifier com.berrry.os --source Documents/linux/probe-bg.log --destination probe.log
grep -E 'run [0-9]+ (start|end)' probe.log
```

Expectation from the Mac: agy took 2.2 s for `--version` on both the iPad and
the Mac CLI, so the iPad should land near the Mac column: about 0.3 s for
`--version` and on the order of 10 s to the first screen, against 1-2 s
natively. Usable to start a session, slow on every turn.

Mac columns: M1 Mac (8 cores) that had load average 55-85 from other
builds the whole time, so wall times there are 2-10x what an idle M1 gives
and vary run to run; CPU is the steadier number (`--help` 2.2-2.9 s user,
first TUI byte ~9.5 s of CPU). "native" = the same binary in Docker
(Alpine 3.24.2 minirootfs imported as an image, linux/arm64 VM); its times
include ~0.1 s of `docker exec`. Peak memory: Mac linuxkit = `time -l` peak
footprint of the `ish` process, or `vmmap` at the welcome screen; native =
`VmHWM`.

Notes:
- "first screen" is the first-run "Welcome to Claude Code" screen (no
  login in the guest). Nothing here signed in or used a login.
- Under that load several Mac TUI runs had printed nothing after 40-60 s;
  watching the CPU time showed them progressing at ~5% of a core (one first
  painted at 176 s with 9.5 s of CPU), so starvation, not a hang.
- The guest prints `NETDIAG connect(... comm=claude fd=10) errno=2` once
  (linuxkit's own diagnostic on a unix-socket connect to a path that does not
  exist yet); harmless.

### Grok Build in the guest (`grok`), 2027-01-01

xAI's Grok Build ships only as a static linux-aarch64 binary (Rust, 186 MB, no
source to build for iOS), so on iOS it runs unmodified in the guest like agy.

- Fetch the pinned release `scripts/install-grok.sh` checks (1.0.116,
  `https://x.ai/cli/grok-1.0.116-linux-aarch64`, sha256 `a6ca2d0d...6f07c`)
  into `build/grok-ios/` (git-ignored, never bundled).
- New guest root: `prepare-linuxkit-rootfs.sh OUT --add
  /usr/local/bin/grok=build/grok-ios/grok` (keep the other `--add`s).
  Existing root: copy the binary to `Documents/linux/alpine/data/usr/local/bin/grok`
  and add its `meta.db` rows exactly as for `claude-latest` above (a `stats`
  row copied from agy's, `0100755` root, a `paths` row, `db_inode = 0`, empty
  `-wal`, zeroed `-shm`, app not running).
- `grok ARGS` runs `/usr/local/bin/grok` in the guest with
  `GROK_DISABLE_AUTOUPDATER=1`. HOME is `/root`, so its login and sessions
  live in the guest root (`/root/.grok`). `lib/_agents.js` lists Grok as an
  agent only when `env.capabilities.linuxGuest` is set and the guest binary
  exists; it reads sessions from `Documents/linux/alpine/data/root/.grok/sessions`
  (cwd `/root`). Grok's own commands run in the Alpine guest, not in
  Berrry's shell, and do not see the app's checkout.
- No proxy: guest sockets are host sockets, DNS comes from the rootfs
  `/etc/resolv.conf`, and the TLS handshake to x.ai works as is.

Measured on the iPad Air 5 (M1), GPL Debug build 2564, never signed in
(`BERRRY_LINUX_PROBE_BG`, `linux /bin/echo hi; grok --version; grok --version;
grok --help; T=60 grok`):

| | wall | first output | peak phys_footprint |
| --- | --- | --- | --- |
| `linux /bin/echo hi` (guest boot) | 0.17 s | 0.06 s | 83 MB |
| `grok --version` | 0.15 s first, 0.11 s warm | 0.07 s | 93 MB |
| `grok --help` | 0.12 s | 0.07 s | 146 MB |
| plain `grok` to the device sign-in code | 1.7 s | 0.56 s | 293 MB |

Much faster than agy under the same interpreter (`--version` 0.11 s against
1.9 s): the Rust binary does little work before its first screen. The TUI
reached "Approve in your browser to finish signing in" with a fresh device
code from x.ai, so network and TLS work; a signed-in turn is not measured
yet.

## Parity work in progress

### WASI tools and WASIX sockets (2026-10-19)

Any `wasm32-wasip1` command-line program runs as an ordinary command: typed
in the terminal, in pipelines and redirections, and as a child of the Claude
host or Codex (`berrry_process_*`). A WASIX program also gets TCP/UDP sockets
and DNS.

```text
rg -c env.state widgets/        bundled: rg, jaq, sd, hexyl, curl (Resources/wasi-bin)
pkg list                        bundled / installed / available
pkg install qjs                 pinned in tools/ios/wasi-packages.json, sha256-checked
curl -sI https://example.com    WASIX: sockets, TLS inside the wasm (bundled)
pkg install foo URL [SHA256]    any module; unverified without a hash
pkg remove qjs
which rg cat                    a .wasm path, or the name for a native command
```

**Lookup.** A name that is not a registered native command resolves to
`<name>.wasm` through `berrry_wasi_resolve` (`hosts/ios/CommandWasi.m`, called
from ios_system's launcher via `ios-system-wasi-tools.patch`). It searches
`$PATH`, then always `Documents/bin` (user installs) and the bundled
`wasi-bin`. Native commands win; an unknown name exits 127 with
`command not found`. The program gets argv, the command's environment and cwd,
the job's stdin/stdout/stderr (WASI fd 0-2 map to the thread's streams, every
other WASI fd is the host fd), its exit code, and Ctrl-C: loop backedges and
every blocking host call poll the job's cancel hook and exit 130.

**Packages.** `tools/ios/build-wasi-tools.sh` builds the bundled tools from
pinned crates.io releases (`cargo install --locked --target wasm32-wasip1`).
ripgrep needs `grep-cli-wasi-stdin.patch`, because upstream treats a
wasm32 stdin as never readable. `scripts/build-ios.sh` copies
`build/wasi-tools/bin/*.wasm` and the manifest into `wasi-bin`. A manifest entry
is one of three kinds:
- `build`: a bundled tool.
- `url` + `sha256`: a raw module.
- `archive`: a `.tar.gz` whose own hash and the extracted module's hash are
  both checked, plus extra files placed under Documents. curl uses this form.

A `url` entry with `"bundle": true` is also fetched at build time:
`tools/ios/fetch-bundled-wasi.sh` (run by `scripts/build-ios.sh`) downloads it
into `build/wasi-downloads/<name>/`, checks both hashes the way `pkg install`
does, and copies `<name>.wasm` plus the archive's extra files into `wasi-bin`
(curl: `wasi-bin/curl.wasm`, `wasi-bin/share/curl/ca-certificates.crt`).

**WASIX sockets: why WASIX.** wasip1 has `sock_recv`/`sock_send`/`sock_shutdown`
but no way to create or connect a socket. WASI preview 2 (`wasi:sockets`) only
works through the component model, which wasm3 cannot run. WASIX is a
preview1 superset of plain imports (`wasix_32v1`), so wasm3 links it like any
other host function. It also comes with a real toolchain (wasix-libc for C,
the `wasm32-wasmer-wasi` Rust target) and real prebuilt programs (the Wasmer
registry), and the curl below is one of them.

`tools/ios/runtime/berrry_wasix.c`, compiled into wasm3's `m3_api_wasi.c`,
implements:
- `sock_open`, `sock_bind`, `sock_listen`, `sock_accept_v2`, `sock_connect`;
- `sock_send`/`sock_recv` and their `_to`/`_from` forms;
- `sock_addr_local`/`peer`, `sock_status`, `sock_shutdown`;
- `sock_set`/`get_opt_flag|size|time` (reuseaddr, nodelay, keepalive,
  linger, buffer sizes, send/receive/connect/accept timeouts, `SO_ERROR`,
  type);
- `resolve`, which uses the host's `getaddrinfo`;
- `poll_oneoff` over sockets, pipes and clocks;
- `fd_fdflags_get`/`set`, `fd_dup`, `fd_pipe`, `fd_renumber`, `getcwd`,
  `path_open2`;
- `tty_get`/`set`, `proc_id`, `proc_exit2`, `thread_exit`, the signal calls,
  and single-threaded futexes.

The rules behind them:
- **Descriptors.** A socket is a host descriptor, the same per-command fd
  model as files.
- **Blocking and Ctrl-C.** A blocking `connect`/`accept`/`recv`/`send`/`poll`
  becomes a non-blocking call plus a `poll` in 100 ms slices, so Ctrl-C
  interrupts it.
- **Cleanup.** Sockets a program leaves open are closed when it returns, so
  a cancelled client does not hold a connection.
- **TLS.** TLS stays inside the wasm program (curl's OpenSSL); the host only
  moves bytes.

**Threads ABI.** wasix-libc and Wasmer's packages are built with `+atomics`.
`wasm3-threads-abi.patch` and `berrry_wasm_atomics.h` therefore add:
- the 0xFE atomic opcodes, run single-threaded: wait returns not-equal or
  timed-out, and notify wakes nobody;
- passive data segments with `memory.init`/`data.drop`;
- host allocation of an imported (shared) memory. This is what a `-pthread`
  binary such as curl needs to start.

`thread_spawn` is not implemented, so a program that really starts a thread
fails at that call. Build C programs with `-matomics -mbulk-memory` and
without `-pthread`. Without those flags, clang places the program's `errno`
at address 0 while libc writes the real one, so every failure reads errno 0.

**curl.** The app bundles the Wasmer registry's `curl/curl` 8.4.0+build.05
(curl, OpenSSL 3.2, zlib; tarball 1.6 MB, `curl.wasm` 3.8 MB) and its CA
bundle (214 KB) in `wasi-bin` (2026-12-08). `pkg install curl` still works: it
unpacks `curl.wasm` into `Documents/bin`, where it wins over the bundled one,
plus `Documents/share/curl/ca-certificates.crt`. curl's default CA path
(`/openssl/ssl/cert.pem`) does not exist on iOS, so every command job gets
`CURL_CA_BUNDLE` (`CommandJob.m`) unless the environment already sets it: the
Documents bundle when present, else the bundled one.
A bare `curl` is a native shim (`berrry_curl_main`, `CommandWasi.m`) that runs
`wasm3 curl.wasm args...` from `Documents/bin`, else `wasi-bin`. In a build
without the bundled copy, the first run does `pkg install curl` itself, with
its progress on stderr. Agents read `curl: command not found` as "no network"
and gave up (Codex, 2026-12-07).

**Tests.** `NativeTests/WasiCommandTests.m` (11) covers:
- resolution, and native commands winning;
- `which`, command-not-found and exit codes;
- argv, env, cwd and stdin;
- pipelines and redirections;
- children of the process bridge, Claude host and Codex;
- Ctrl-C, `pkg` and timing.

`NativeTests/WasixSocketTests.m` (10) uses `Fixtures/netprobe.wasm`
(`tools/ios/wasix/netprobe.c`, rebuilt by `tools/ios/build-wasix-netprobe.sh`).
It covers:
- host DNS;
- loopback listen, accept, poll and echo;
- `ECONNREFUSED`;
- an HTTP GET, both as a process and typed in a session piped into `rg`;
- Ctrl-C of a blocked `recv`, after which the server sees EOF;
- the prebuilt curl (bundled, or `BERRRY_WASIX_CURL`) against a local server
  and over HTTPS;
- the bundled curl with no install and the bundled CA file;
- `pkg install curl` end to end, and the install-on-first-use fallback (skipped
  when curl is bundled).

The network cases are opt-in through test-runner environment variables:
- `TEST_RUNNER_BERRRY_WASI_NETWORK_TEST=1`;
- `TEST_RUNNER_BERRRY_WASIX_CURL=<curl.wasm>` and
  `TEST_RUNNER_BERRRY_WASIX_CURL_CACERT=<bundle>`;
- `TEST_RUNNER_BERRRY_WASIX_MAC_PORT=8123`, with
  `python3 -m http.server 8123` running on the Mac.

Simulator run on 2026-10-19 (all of these set): 154 tests, 0 failures. The
skipped tests are the live provider cases and the Mac-server case.

**Speed.** Best of 3 on the simulator (Apple silicon Mac, which shares the
CPU) vs the same tool versions built natively for the Mac. Each simulator
time includes loading and lazily compiling the module, every run.

| Workload | Native Mac | wasm3 -O0 | wasm3 -O2 | Slowdown (-O2) |
| --- | --- | --- | --- | --- |
| `rg -c env.state widgets/` (244 files) | 0.015 s | 0.84 s | 0.24 s | 16x |
| `rg -i 'hitzone\(' widgets/ \| wc -l` | 0.012 s | 1.10 s | 0.33 s | 27x |
| `rg --files widgets/` | 0.010 s | 0.40 s | 0.16 s | 15x |
| `jaq` filter over 20,000 objects | 0.050 s | 3.04 s | 1.16 s | 23x |
| `sd` over the same 1 MB JSON | 0.0055 s | 0.38 s | 0.09 s | 16x |
| `hexyl` 200 KB | 0.0098 s | 0.60 s | 0.17 s | 17x |
| curl HTTPS `HEAD` example.com (TLS in wasm) | 0.08 s | 3.9 s | 0.95 s | 12x |

**curl on the iPad: WASIX vs native (2026-12-08).** iPad Air 5 (iOS 16.5.1),
Wi-Fi. The bundled WASIX curl (wasm3 -O2) against the native
`curl_ios.framework` (Apple's curl 8.1.2 fork from ios_system, OpenSSL 1.1.1w
TLS, libssh2 for scp/sftp, as a-Shell ships it), measured
with `TEST_RUNNER_BERRRY_CURL_BENCH=1` and
`-only-testing:BerrryNativeTests/CurlBenchmarkTests`
(`scratch/ipad-curl-bench.log`). Cold is the first run in the process, warm the
best of 5 after it. In parentheses: curl's own `%{time_total}`; for wasm, wall
minus that is module load, lazy compile and startup. Downloads come from
`speed.cloudflare.com/__down`.

| Workload | wasm cold | wasm warm | native cold | native warm | Slowdown (warm) |
| --- | --- | --- | --- | --- | --- |
| `curl --version` (no network) | 0.061 s | 0.058 s | 0.002 s | 0.002 s | 29x |
| HTTPS `HEAD` example.com | 0.93 s (0.81) | 0.91 s (0.79) | 0.075 s (0.073) | 0.063 s (0.061) | 14x |
| HTTPS GET 1 MB | 1.12 s (0.99) | 1.11 s (0.96) | 0.17 s (0.17) | 0.16 s (0.16) | 7x |
| HTTPS GET 20 MB | 5.15 s (5.00) | 5.15 s (4.98) | 0.48 s (0.48) | 0.45 s (0.44) | 11x |
| 10 sequential HEADs | 9.35 s (8.11) | 9.19 s (7.96) | 0.82 s (0.74) | 0.78 s (0.71) | 12x |

Load and compile are about 0.06-0.13 s a run; the rest is the TLS handshake
(about 0.7 s of interpreted OpenSSL per connection) and interpreted crypto on
the body (about 4 MB/s vs 45 MB/s native).

**Native curl ships (2026-12-08).** The default build embeds
`curl_ios.framework` + `openssl.framework` + `libssh2.framework`
(`tools/ios/build-curl-native-framework.sh iphoneos|iphonesimulator`, run by
`scripts/build-ios.sh`; a post-compile phase copies and signs them). `curl`
(`berrry_curl_main`, `CommandWasi.m`) loads the framework on first use and
runs it as `curl-native`; when the frameworks are missing
(`BERRRY_CURL_NATIVE=0 scripts/build-ios.sh`) or the job sets `BERRRY_CURL=wasm`
it runs the bundled WASIX curl as before. Native curl reads the process
environment, not the job's, so the job's `CURL_CA_BUNDLE` (virtual path) never
reaches it: `curl` maps it to a real path (else the bundled
`wasi-bin/share/curl/ca-certificates.crt`) and passes it as `--cacert`, unless
the command line has its own `--cacert`, `--capath` or `-k`/`--insecure`.
App size: +4.4 MB (curl_ios 0.7 MB, OpenSSL 2.7 MB, libssh2 1.0 MB after
`lipo -thin arm64`); the 3.8 MB `curl.wasm` stays as the fallback. iPad
(2026-12-08): the WASI, WASIX, Command and CommandJob suites pass with native
curl as the default; HTTPS HEAD through a real job 0.10 s native vs 1.0 s
WASIX (`CurlNativeTests`).

The frameworks used to build at `-O0` (Debug), which made the interpreter 3-4x
slower. `build-command-frameworks.sh` now builds the Debug configuration with
`GCC_OPTIMIZATION_LEVEL=2`; set `BERRRY_COMMANDS_OPT=0` to step through it.
Interactive use is fine. Data-heavy jobs pay about 20x.

**Gaps.**
- No WASIX threads: `thread_spawn` and real futex waits are missing.
- DNS (`getaddrinfo`) is not cancellable mid-lookup.
- `fd_renumber` onto fd 0-2 returns `ENOTSUP`, because those descriptors
  are the session's.
- `tty_set` is accepted but ignored.
- wasm3 builds that do not cascade opcodes lack the 0xFE table.
- `sd` in-place editing (file arguments) fails, because it memory-maps files
  and WASI has no mmap; use it as a filter
  (`sd a b < in > out`).
- A bare `ios_system()` call runs one pipeline: `&&` and `;` belong to the
  terminal's shell.
- In the Claude host, `{shell: true}` (and a `/bin/sh` or `/usr/bin/...`
  shell path) runs the registered `sh` command by name; there is no `/bin`.
- ios_system crashes in `initSessionParameters` when a session switches on
  a thread whose cwd was deleted, so the tests `cd` out first.

### Native ripgrep (2026-10-26)

`rg` is ripgrep 15.2.0 built for iOS as `RipgrepEmbedded.framework`. It is a
registered ios_system command (`hosts/ios/CommandRipgrep.m`), so typed commands,
pipelines, Codex's shell and Claude Code's Grep/Glob tools all get it. The
framework is optional: without it, `rg` is `wasi-bin/rg.wasm` again.

```text
tools/ios/fetch-ripgrep.sh                     release tarball, sha256-pinned, patched
tools/ios/build-ripgrep-framework.sh [sdk]     iphonesimulator | iphoneos; scripts/build-ios.sh
                                               runs it unless BERRRY_RG=0
```

How it fits:
- **Linking.** ripgrep's `rg` bin is linked as a dylib together with
  `tools/ios/ripgrep-embedded.c`. The shim defines hidden copies of `write`,
  `read`, `isatty`, `fstat`, `fcntl`, `close`, `getenv`, `open` and
  `pthread_create`, so only ripgrep's calls see the job's fds 0-2,
  environment and cwd; worker threads start in the job's directory. Only
  `berrry_rg_run` and `berrry_rg_busy` are exported. The framework is about
  4.1 MB and carries no debug info.
- **Exit.** `tools/ios/patches/ripgrep-ios-embedded.patch` turns
  `process::exit` into the end of a run, reads argv from the job, and
  resets ripgrep's message flags between runs.
- **Terminals.** A stream counts as a terminal only when it is a terminal
  job's own unredirected stream. Process-API children (Claude, Codex) never
  get colors or the `--heading` layout.
- **Stdin.** A pipe or socket that the parent already closed empty counts as
  no stdin. Node's `stdio: 'ignore'` in the Claude host closes a socket,
  where Linux would hand over `/dev/null`, so a bare `rg x` searches the
  directory.
- **Serialized runs.** Rust std's stdout buffer and ripgrep's flags are
  process-wide, so one run happens at a time. A piped `rg` that is waiting
  spools its stdin to a temporary file, so `rg a | rg b` runs both natively.
  An rg that nothing feeds for 2 s while another run holds the runtime falls
  back to rg.wasm.
- **Claude Code.** Claude resolves `rg` with `Bun.which` over PATH
  (`USE_BUILTIN_RIPGREP=0`). The Claude command prepends
  `BerrryCommandStubDirectory()` to PATH: a tmp directory with an empty `rg`
  file. ios_system runs an empty file as the registered command of that name,
  and `berrry_process_start` maps an argv[0] in that directory back to `rg`.
  Before this change, Claude found no `rg` file on PATH and fell into its
  embedded-ripgrep mode, which cannot work on iOS.
- **Claude's first-use test.** On the first search Claude runs `rg
  --version` once and logs "Ripgrep first use test: PASSED|FAILED" (or
  "threw"). The result only feeds `/doctor` and a telemetry event: a failed
  test does not turn Grep/Glob off, which keep spawning rg either way. In
  embedded mode the test calls `Bun.spawn([execPath, '--version'], {argv0:
  'rg'})` and reads `stdout.text()`. The shared Bun shim returns Node streams
  there, so the test threw "h311.stdout.text is not a function".
  `ClaudeHost/js/bun-extra.js` now wraps `Bun.spawn` on iOS: stdout/stderr get
  `text()`, `json()`, `bytes()` and `arrayBuffer()`, a child that cannot start
  throws ENOENT the way Bun does instead of leaving `exited` pending, and
  `execPath` + `argv0` runs the command named `argv0`. `child_process.spawn`
  does the same `argv0` mapping, so Claude's embedded-mode Grep/Glob would
  also reach the native `rg`. `agents/claude-node/bun-shim.js` is unchanged.
- **Ctrl-C.** It cancels the run: I/O and open calls fail inside ripgrep, and
  the command exits 130.

Tests: `NativeTests/RipgrepCommandTests.m` covers search, `--files`, `-l`,
`--json`, globs, exit codes 1 and 2, config and env, stdin, `-j4`,
concurrent and back-to-back runs, `rg | rg`, Ctrl-C, terminal colors, and a
Claude-host probe that resolves `rg` the way Claude 2.1.310 does. On a
private iPhone simulator on 2026-10-26: 6/6 passed, and
`WasiCommandTests` passed 9 with 2 skipped, and `ClaudeCommandTests` passed 7/7. The WASI tests that call `rg`
now exercise the native command.

**Native vs wasm3 rg.wasm.** `NativeTests/RipgrepBenchTests.m` runs this
with `TEST_RUNNER_BERRRY_RG_BENCH_ROOT=<dir of trees>`. It uses Claude's
Grep and Glob argv. Median of 5 warm runs, in seconds, on the simulator
(Apple silicon Mac CPU). wasm3 is an interpreter: no JIT, and no WASI
threads.

| Workload | widgets (265 files) | repo (1440 files) | vibe/ (3068 files, 117 MB) |
| --- | --- | --- | --- |
| Grep `-l` | 0.050 / 0.401 | 0.080 / 1.076 | 0.097 / 0.636 |
| Grep `-n -i --glob *.js` | 0.028 / 0.663 | 0.034 / 0.996 | 0.064 / 2.363 |
| `--json` | 0.028 / 0.366 | 0.048 / 1.026 | 0.070 / 0.894 |
| `-n --type js` | 0.028 / 0.396 | 0.042 / 0.788 | 0.058 / 0.991 |
| no match | 0.025 / 0.285 | 0.044 / 0.834 | 0.052 / 0.437 |
| Glob `--files --sort=modified` | 0.017 / fails | 0.045 / fails | 0.030 / fails |

Each cell is native / wasm. A trivial search takes 0.005 s natively and
0.145 s in wasm (median of 20 runs). Raw numbers: `build/rg-bench.txt`.

rg.wasm also cannot run Claude's tools correctly:
- It rejects `--sort=modified`, which Glob always passes. The error is
  "sorting by last modified isn't supported".
- It treats a process-API child's stdout as a terminal, so Grep's content
  mode gets the `--heading` layout.

Not done:
- iphoneos framework build and a hardware run.
- A real-model Claude session using Grep/Glob. The probe test checks
  resolution and spawning only.

### App sweep and reduced system apps (2026-10-17)

`tools/ios/app-sweep.sh` opens every app in the real iOS runtime on the Mac
host (one process per app, native services stubbed with plausible iPad
answers) and writes a PNG, log and summary line per app under
`build/ios-app-sweep*/`. All 75 apps load and render their own screen
(`build/ios-app-sweep4/`). Browser, camera, files, flashlight, recorder and
tuner used to fall back in the sweep because they dereferenced a native
`status()`/`samples()`/`tabs.list()` result without checking it; with no answer
they now draw their idle state instead of the fallback screen. Their real
behavior is covered by simulator UI tests. Only `present_lab` falls back: it is
a dev tool for the retained-layer API, which iOS leaves absent.

The sweep found Android-only screens that iOS can partly replace. These now
appear on iOS in a reduced form, gated by new capability keys (see
`docs/porting.md`):

| App | iOS form | Capability | Not possible on iOS |
| --- | --- | --- | --- |
| Phone | keypad, CALL hands `tel:` to the system | `callHandoff` (`canOpenURL tel:`; false on iPad/simulator) | call log, in-app calls, voicemail |
| SMS | To/Message form, Open in Messages (`MFMessageComposeViewController`) | `messageHandoff` (`canSendText`) | reading threads, sending silently |
| WiFi/BT | read-only path: online, Wi-Fi/cellular/wired, IPv4/6, metered/Low Data (`NWPathMonitor`) | `networkStatus` | radio toggles, scan results, SSID |
| Sound | media volume and output route, live via KVO and route-change notifications | `volumeStatus` | setting volume, ringer or per-stream levels |
| Email | the existing HTTP-server client, unchanged | `network` (was the unused `emailAccount`) | system mail accounts |

Also fixed: `env.system.battery` comes from `UIDevice` (null when unknown,
rather than the runner's former constant 100), `env.system.model` from
`UIDevice.model`, and `env.system.hardwareKeyboard` / `capabilities.hardwareKeyboard`
follow `GCKeyboard` attach/detach, so the terminal opens its keyboard on a
touch-only device and KeyDbg appears with an iPad keyboard. `capabilities.haptics`
reflects Core Haptics support. System info no longer reports an Android phone,
ABGR or JavaScriptCore on iOS; Settings hides E-Ink Refresh on LCD hosts; the
fallback screen no longer says "Kindle port" off the Kindle.

Voicemail stays hidden: iOS has no third-party visual voicemail API.

Simulator check: `SmokeTests.testSystemInfoConnectivityAndSettings` opens
Settings, Sound, System and WiFi/BT on an iPad simulator and asserts the
Android-only controls are gone (refresh-rate row, stream mode tabs, radio
toggle). The run in `build/ios-parity-sysinfo4.xcresult` passed with the
launcher/notes and terminal tests. The simulator reports battery as unknown, so
System and Settings show `N/A` there. If the iPadOS simulator's software
keyboard collapses to the minimized hardware-keyboard bar with no keys, keyboard
tests fail with missing key buttons. That is simulator state, not the app:
`xcrun simctl shutdown <udid>` and rerun.

Not yet verified on hardware: `callHandoff` and `messageHandoff` are false on
iPad and the simulator, so the Phone and SMS tiles need an iPhone. The build
for `generic/platform=iOS` signs cleanly (`build/ios-iphone-build.log`).
Installing on the attached iPhone 13 mini (`$IPHONE_UDID`)
failed with `kAMDMobileImageMounterDeviceLocked` (`build/ios-iphone-install.log`).
A retry on 2026-10-17 failed the same way (`build/ios-iphone-install2.log`,
`build/ios-iphone-handoff.log`: "Ensure that the device is unlocked").
The hardware check is scripted: `SmokeTests.testPhoneAndMessagesHandoffOnIPhone`
dials `1`, expects the system call prompt and taps Cancel. It then writes "hi"
in SMS, expects the Messages compose sheet and cancels it. It never taps Call
or Send, and skips on the simulator and on iPad.

Attempts on 2026-10-17/18 got further but still never ran the test body. The
iPhone (iOS 17.6.1) has to be unlocked twice: once for the developer disk image
(`kAMDMobileImageMounterDeviceLocked` / "Unlock iPhone ... to Continue" while
locked), and again when the UI-test runner starts, where iOS 17 asks for the
passcode to authorize UI automation. Cancelling that prompt fails with "The test
runner failed to initialize for UI testing ... Canceled by user"; ignoring it
hangs about 20 minutes and ends with "Test runner exited before starting test
execution". Turn on Settings > Developer > Enable UI Automation, unlock the
phone, stay with it to enter the passcode, and run:

```sh
xcodebuild -project hosts/ios/Berrry.xcodeproj -scheme Berrry \
  -destination "platform=iOS,id=$IPHONE_UDID" \
  -derivedDataPath build/ios-device -allowProvisioningUpdates test \
  -only-testing:BerrryUITests/SmokeTests/testPhoneAndMessagesHandoffOnIPhone
```

The target is the Android feature set wherever the iOS sandbox permits it,
including local terminal and agent execution. No remote Mac/Linux host is part
of the design. This is a personally signed app, not an App Store submission;
runtime sandbox and code-signing constraints still apply.

Current native Fx terminal support: the app bundles `FxEmbedded.framework` and
dispatches direct `fx` (full-screen UI), `fx --version`, `fx --help`,
`fx ask ...`, and `fx acp` commands outside the ios_system queue. Quoted/escaped arguments, per-tab environment/cwd,
byte streams, completion, and Ctrl-C use the existing job contract. Set provider
credentials through the terminal environment or the agent panel's Fx setup
sheet, or with Fx's own `fx setup` (hidden key prompt) or `fx login` (device
code). A bare `fx` opens Fx's full-screen UI (see "Fx full-screen UI" below). Fx and JS
stages work inside plain pipelines (see "Fx and JS in terminal pipelines"
below), and in `;`/`&&`/`||` lists with `<`, `>`, `>>`, `2>`, `2>>` and `2>&1`
redirections (see "Fx and JS in command lists"). Shell expansion, subshells,
background `&` and here-documents around an fx/js stage report an explicit error. These current facts supersede the test-only
packaging descriptions in the historical entries below.

`build/ios-fx-terminal-final.xcresult` passes 54 tests with one opt-in external
test skipped. The terminal test runs the bundled version command, rejects bad
quoting, initializes ACP with a placeholder credential, cancels it with status
130, and then executes a native command. It makes no model request. Existing
Fx agent/tool tests now load the app-owned framework rather than a test copy.
The signed device build succeeds (`build/ios-fx-terminal-device-build.log`);
execution on the physical iPad remains unverified while Xcode waits at preflight.

Direct terminal `js` invocations now use an isolated QuickJS worker with the
same job/stream/cwd/env contract. The runtime has no ios_system session while
waiting for child jobs, so `exec(["fx", "ask", ...])` can wait for Fx while Fx
runs native tools on the native queue. Direct JS children also get isolated
workers; native and WASM pipelines retain the serialized ios_system backend.
Parent cancellation propagates to the child and waits for its cleanup. A child
job's wait time is excluded from the script's 30-second execution watchdog.
Per-VM memory/stack limits and a 16-level direct JS nesting limit remain.

Managed JS child waits now forward subsequent terminal dimension changes,
instead of copying dimensions only at startup. This also reaches nested JS
children through each parent's wait loop. The regression test synchronizes
with a running grandchild before resizing and verifies its reported dimensions.
All 32 command job tests pass in `build/ios-js-child-resize.xcresult`; the signed
device test build passes in `build/ios-js-child-resize-device.log`. Installation
on the target iPad succeeds (`build/ios-js-child-resize-ipad-install.log`). These checks
do not establish physical-device execution or full TTY resize-signal behavior.

For example, the terminal accepts:

```sh
js -e 'const r=exec(["fx","--version"]); print(r.status); print(r.stdout)'
```

Pipelines without an fx/js stage, and all other compound shell commands,
still use the existing ios_system path. The direct parser preserves quoted
arguments without pretending to provide shell expansion.

### Codex CLI as an in-process command (2026-10-19, spike; 0.164.0 on 2026-10-25; 0.180.0 on 2026-12-29)

`codex` runs in the iOS terminal. It is built from OpenAI's codex-rs, pinned
to `rust-v0.180.0` (`cc8ab2ea`, tag object `3faccb32`). There is no child process: the `codex` bin
is linked as a Mach-O dylib, packaged as `CodexEmbedded.framework`, and
dlopened the same way as Fx.

- Build: `tools/ios/fetch-codex.sh` clones into `build/codex-src` and applies
  `tools/ios/patches/codex-ios-embedded.patch`. `tools/ios/build-codex-framework.sh
  iphonesimulator|iphoneos` runs `cargo +<toolchain> rustc --bin codex -- -C
  link-arg=-dynamiclib` (the toolchain is the channel in codex-rs's
  `rust-toolchain.toml`: 1.99.1 for 0.180, which needs newer `VecDeque`
  APIs than 1.95; `CODEX_TOOLCHAIN` overrides) and writes
  `build/ios-codex-products/Debug-<sdk>/CodexEmbedded.framework`.
  `scripts/build-ios.sh` calls it after Fx.
- Code mode: upstream runs its JS tool host as a separate
  `codex-code-mode-host` process on V8. iOS can neither spawn it nor JIT, so
  the patch adds a QuickJS backend to `code-mode-runtime` (rquickjs, behind
  the `quickjs` feature) and an in-process host over an in-memory duplex; the
  iOS `cli` build turns both on. Other targets keep V8.
  - Since 0.180 core talks to the host over gRPC
    (`core/src/code_mode_host.rs`, `ProcessOwnedGrpcCodeModeSessionProvider`,
    spawning `codex-code-mode-host --listen grpc+stdio://`); the old framed
    `remote_session` protocol is gone. The patch keeps the gRPC protocol
    unchanged: when `codex_code_mode::set_in_process_code_mode_host` has
    installed a host, `HostConnection::spawn` opens a 1 MiB
    `tokio::io::duplex` and runs `codex_code_mode_host::run_io` (the
    `grpc+stdio` server, made generic over the stream) on a tokio task
    instead of spawning, and `availability()` is Ok without an executable.
  - The QuickJS backend follows the 0.180 runtime contract: the bounded
    event channel (`runtime/event_channel.rs`, shared), `CreateCellRequest`
    with a shared tool catalog and tool preloads, `ALL_TOOLS[].signature`,
    the `content()` helper with `content.js`, MCP blocks through
    `McpToolOutput::from_content_block`, and `text()` dropping the
    redundant text fallback of an untouched MCP call result
    (`runtime_quickjs/mcp_result.rs`: a WeakSet registry captured before cell
    code, in place of V8's private marker). `tools`/`ALL_TOOLS` are built
    eagerly (V8 builds them lazily on first read).
  - 0.180's UI sandbox (`ui/`, V8 isolates for plugin UI) is not built with
    QuickJS; `run_ui_sandbox` returns an error there.
  - Host check (Mac, no device): `cargo +1.99.1 test -p
    codex-code-mode-runtime --no-default-features --features quickjs` in the
    patched `codex-rs` runs the crate's own tests against the QuickJS
    backend: 113 + 1 + 7 + 3 passed, 2 ignored
    (`build/codex-host-runtime-tests-0180.log`). Helper scripts compile, then
    run (`JS_EVAL_FLAG_COMPILE_ONLY` + `JS_EvalFunction`), so a broken tool
    preload reports "failed to compile" like V8 rather than "failed to
    execute". The patch adds one test for the MCP text-fallback marker.
- Opt-out: remove the framework dependency in `hosts/ios/project.yml`. With
  the framework absent, `codex` prints "Codex is not bundled with this build"
  and CodexCommandTests skip.
- App side (`hosts/ios/CommandCodex.m`): `berrry_codex_run_instance(argc, argv,
  envp, cwd, in, out, err, host)` runs in an embedded job, any number at once
  (see "Concurrent agents" below). `CODEX_HOME` defaults to
  `$HOME/.codex`, or `Library/Application Support/codex` when that can't be
  created (on a device HOME is the read-only container root; Codex then
  printed "Error finding codex home" and called `exit(1)`, killing the whole
  app). `TERM` defaults to `dumb`.
- Commands Codex runs: unified exec reaches `codex_utils_pty`, which on iOS
  calls back into the app's `BerrryProcessAPI`.
  - `bash`/`zsh`/`sh -lc SCRIPT` becomes `sh -c SCRIPT`.
  - The app runs that script like a typed line. `;`/`&&`/`||` lists and
    redirections go through `BerrryParseShellCommandList`, and pipelines,
    `fx` and `js` work too.
  - Any other argv goes to `berrry_process_start_with_size`.
  - The seatbelt/landlock wrappers are never reached; the iOS backend
    bypasses them.
- What the patch changes:
  - `process::exit` becomes an unwind that the entry point catches, so the
    app survives `codex`'s exit.
  - The argv override goes through `codex_arg0::args_os`, and arg0 makes no
    PATH aliases on iOS.
  - Each run is an instance with its own stdio, env and cwd
    (`cli/src/ios_process.c`); nothing process-wide is swapped.
  - arboard (the clipboard crate, which pulls in wayland) is not built.
  - The rustls platform verifier is used when no custom CA is configured.
    Without it, the websocket transport fails with UnknownIssuer.
  - `codex login` exits unwind too, and on iOS it installs no
    `codex-login.log` tracing subscriber (a global subscriber would outlive
    the login and capture later runs in the same process).
  - Ctrl-C: the entry point `select!`s the main future against
    `codex_arg0::embedded_cancelled()` (polled every 100 ms), which asks the
    host for this run's job (`host.cancelled`); it drops the future, shuts the
    runtime down with a 3 s bound, and the run returns 130.
  - apply_patch on virtual paths (2026-12-08). iOS has no platform sandbox,
    so under `workspace-write` every patch needs an approval, and an approved
    patch runs unsandboxed with `follow_symlinks` off. That reads and writes
    through `exec-server/src/no_follow/unix.rs`, which opens `/` and then
    `openat`s each component; the VFS shim only maps whole paths, so the
    `Documents` component missed and the iPad's on-request session failed
    with `Failed to read file to update /Documents/...: No such file`. On iOS
    `components()` now maps the whole path through `berrry_vfs_in` first and
    puts back the `/private` the shim drops (`/var` is a symlink, which the
    no-follow walk refuses).
- 0.164 adds a git dependency on Microsoft's `mxc-sdk`, which does not
  compile for iOS (two calls into a module gated to Windows/Linux/macOS).
  `fetch-codex.sh` clones it at the pinned rev into `build/codex-ios-mxc`,
  applies `tools/ios/patches/mxc-sdk-ios.patch`, and the Codex patch adds a
  `[patch."https://github.com/microsoft/mxc"]` entry pointing at that copy.
  The crossterm fork is handled the same way (`build/codex-ios-crossterm`,
  `crossterm-ios.patch`). 0.180 pins mxc `d666552e` and crossterm
  `dba8a0c3`. The crossterm patch applied unchanged; d666552e added a
  third ungated `run::log_policy_hash` call in `dispatch.rs`, so the mxc patch
  now gates three call sites.
- 0.180 adds a `[patch.crates-io]` git fork of rusty_v8. Cargo checks out
  every submodule of a git dependency (V8, ICU, Chromium's
  `third_party/rust`: many GB) just to resolve the lockfile, although iOS
  never builds V8, so the patch comments that entry out: other targets of the
  patched tree get crates.io `v8 =152.2.0`, the version 0.164 used.
- Upgrading: `fetch-codex.sh` refuses a `build/codex-src` at another rev.
  Move it (and `build/codex-ios-{mxc,crossterm}`) aside, or build in a
  separate worktree. The 0.180 port was done by committing the old patch on
  the 0.164 tag and cherry-picking it onto the 0.180 tag; the patch file is
  `git diff rust-v0.180.0` of the result, Cargo.lock included.
- Login (ChatGPT account): `codex login --device-auth` prints the
  `https://auth.openai.com/codex/device` URL and a one-time code, then polls
  for up to 15 minutes; finish it in any browser. Credentials go to
  `$CODEX_HOME/auth.json` (file store is the default; `CODEX_HOME` defaults as above), which `codex exec` and `codex login status` read. Ctrl-C
  stops the poll. `codex login --with-api-key` reads the key from typed stdin
  (end with Ctrl-D).
- Tests (`hosts/ios/NativeTests/CodexCommandTests.m`):
  - `--version` and `--help` both run, typed and via a structured launch.
  - The exec layer runs `bash -lc 'echo; pwd'`, a `zsh -lc` pipe, and a
    failing `ls`.
  - `codex exec` with no key reaches `api.openai.com` over wss and HTTPS,
    gets "401 Missing bearer", and exits 1 with the terminal still alive.
  - Offline login: `codex login status` says "Not logged in" (exit 1);
    `codex login --with-api-key` with the key typed on stdin writes
    `$CODEX_HOME/auth.json`; status then reports "API key configured";
    `codex logout` removes the file.
  - `testExecTurnAppliesPatchUnderWorkspaceWrite`: a whole `codex exec -s
    workspace-write` turn against an in-test stand-in for the Responses API,
    with `approval_policy="on-request"` and `approvals_reviewer="auto_review"`
    (the stand-in also answers the reviewer with an allow). It sends two
    apply_patch calls (absolute `/Documents/...` path, then relative) and
    checks the file and that no tool output says "patch rejected", "Failed
    to read" or "No such file". On the iPad (2026-12-08) it failed with the
    iPad session's exact error before the `no_follow` fix
    (`scratch/ipad-exec-patch-repro-nofix.log`) and passes after it
    (`scratch/ipad-exec-patch-fix.log`). Codex, WASI, WASIX, Command and
    CommandJob suites on the iPad: 94 tests, 6 skipped, 0 failures
    (`scratch/ipad-codex-wasi-suites.log`).
  - Offline Ctrl-C: `codex login --device-auth --experimental_issuer
    http://10.255.255.1` hangs on connect; Ctrl-C returns the prompt in
    about 1 s, and the next `codex --version` runs normally.
  - Opt-in (`TEST_RUNNER_BERRRY_CODEX_NETWORK_TEST=1`): `--device-auth`
    reaches auth.openai.com, prints the device URL and a one-time code, polls
    for 6 s, and Ctrl-C ends it with no `auth.json` written. The API-key test
    also runs `codex exec` with the stored fake key and checks that OpenAI
    rejects the key ("Incorrect API key provided", 401) rather than
    reporting a missing bearer token.
  - Run:

    ```
    xcodebuild test -project hosts/ios/Berrry.xcodeproj -scheme BerrryNative \
      -destination 'id=<sim>' -derivedDataPath build/ios-codex ARCHS=arm64 \
      CODE_SIGN_IDENTITY=- -only-testing:BerrryNativeTests/CodexCommandTests
    ```

  - 0.164.0 results (2026-10-25, private iPhone 16 Pro simulator, iOS 18.2,
    network opt-in on): 7/7 passed (`build/ios-codex-0164-tests-2.log`).
  - The 0.164.0 `iphoneos` framework (809 MB) builds incrementally on top of the
    0.163 target in 15 minutes (`build/codex-fw-iphoneos-0164.log`). It has not
    been run on the iPad yet.
  - 0.180.0 (2026-12-29): the `iphoneos` framework builds with all four
    `berrry_codex_*` exports (`build/codex-fw-iphoneos-0180.log`, version
    `0.180.0` in its Info.plist), and `env BERRRY_APP_GROUP=1
    scripts/build-ios.sh iphoneos` succeeds with it (`build/ios-app-0180-2.log`).
    The toolchain moved to 1.99.1, so the first build is a cold one. Not run on
    a device or simulator yet; the CodexCommandTests have not run on 0.180.
    Besides the port, the patch turns the four `process::exit(1)` calls in
    `tui/src/startup_orchestration.rs` into unwinds (they would end the whole
    app) and gives the per-run `Stdout` stand-in a `lock()` (0.180 calls
    `stdout().lock()`).
  - 0.163.0 results: `build/ios-codex-tests-5.log` (4/4). Full suite on a private
    iPhone 16 Pro simulator: 131 tests, 5 skipped, 0 failures
    (`build/ios-codex-native-isolated.log`).
  - Two agents sharing one simulator kill each other's test host: the
    CommandJob watchdog tests then "fail", which is not a regression.
- Limits:
  - The debug dylib is 813 MB (0.164.0 simulator; 836 MB for 0.163.0). The
    0.180.0 `iphoneos` framework is 401 MB (`-C strip=debuginfo`; 347 MB for
    0.164.0), 895 MB before the strip.
  - Swapping fds 0/1/2 process-wide also captures the app's own stderr lines
    (`frame_timing ...`) in Codex output, and only one Codex runs at a time.
  - Ctrl-C cancels at the next 100 ms poll, but a synchronous call that
    blocks a runtime thread is not interrupted by the flag. The stdin read
    still ends because Ctrl-C also closes stdin.
  - Device-code output keeps Codex's ANSI colors even with `TERM=dumb`.
  - The legacy `shell` tool (`core/exec.rs`, tokio::process) is not adapted.
  - The code-mode host cannot spawn; Codex warns and continues.
  - Bare `codex` (also `codex PROMPT`, `resume`, `fork`, `cloud`) runs the
    ratatui TUI. There is no PTY: `cli/src/ios_terminal.c` (in the patch)
    defines hidden `isatty`/`tcgetattr`/`tcsetattr`/`ioctl` in the dylib.
    While `berrry_codex_terminal()` reports a terminal run, fds 0-2 are a
    tty with the job's size, and tcsetattr sets the job's raw mode. Resize
    raises SIGWINCH. Other subcommands keep plain pipes. While Codex owns
    fds 0-2, anything else written to raw fd 1/2 (XCTest output, UIKit's
    os_log mirror under Xcode) lands in that terminal. Fds 1/2 are pipes
    that a relay thread in `CommandCodex.m` drains into memory and forwards
    to the job's sockets, and the app's `stdout`/`stderr` FILEs point at
    copies of the original fds for the run. Before that (fixed 2026-11-11)
    Codex got the job sockets directly. On the iPad, UIKit logged an Auto
    Layout warning on the main thread while the stderr socket was full;
    that test pumps the terminal on the main thread, so nothing drained it
    and the app hung before the sign-in screen, with no crash report. Any
    thread that pumps a terminal and also logs could deadlock the same way.
    `testBareCodexRunsInteractiveSignIn` covers the sign-in screen,
    arrows, Enter/Esc, resize and Ctrl-C (passes on the iPad since that fix).
  - The script builds codex's `dev-small` profile (no debug info). Its
    `strip = "symbols"` would also drop the exported `berrry_codex_*` entry
    points, so the final link passes `-C strip=debuginfo`; the script checks
    the exports. The old `dev` default kept line tables and took roughly 25 GB
    of target dir per SDK; the first `iphoneos` attempt ran out of disk
    (`build/codex-fw-ios-1.log`). `CODEX_PROFILE=dev` still builds that way.
- Hardware (2026-10-19, iPad Air 5, iOS 16.5.1): the `iphoneos` framework
  builds in about 10 minutes from a clean target (`build/codex-fw-iphoneos.log`),
  the signed app is 831 MB, and `CodexCommandTests` passes 4/4 on the iPad,
  including `codex exec` reaching OpenAI and exiting 1 on the 401
  (`build/ios-agents-ipad-tests.log`). Run it with
  `xcodebuild test-without-building -scheme BerrryNative -destination
  "id=$IPAD_UDID" -derivedDataPath build/ios-device`; the iPad
  must stay unlocked or Xcode waits forever at "Unlock ... to Continue".
  - Crate licenses are not yet collected.

### GitHub CLI (gh) as an in-process command (2026-11-27)

`gh` runs in the terminal, typed and in pipelines (it is an ios_system command
like `rg`, so process-API children should get it too; not tested).
It is the GitHub CLI 2.106.0 (Go), pinned by sha256 in `tools/ios/fetch-gh.sh`,
which also fetches a private Go 1.27.4 toolchain into `build/go-1.27.4`
(Homebrew's go is left alone).

- Build: `tools/ios/build-gh-framework.sh iphoneos|iphonesimulator` copies
  `tools/ios/gh-embedded/main.go` into the source as `cmd/gh-ios`, builds it
  with `GOOS=ios -buildmode=c-archive`, and links the archive into a dylib
  with `tools/ios/gh-embedded/gh-embedded.c` and the vfs shim
  (`tools/ios/vfs/berrry_vfs_libc.c`): `build/ios-gh-products/Debug-<sdk>/GhEmbedded.framework`,
  about 38 MB (stripped, no debug info). `scripts/build-ios.sh` calls it after
  lg2; `BERRRY_GH=0` skips it. Opt-out: delete the framework entry in
  `hosts/ios/project.yml`; without the framework `gh` is not registered.
- The patch (`tools/ios/patches/gh-ios-embedded.patch`) only adds hooks: the
  base context of every command (`ghcmd.BaseContext`) and
  `root.ResetForEmbeddedRun` (gh's sticky `hasFailed`).
- App side (`hosts/ios/CommandGh.m`): an ios_system command like `rg`. The first
  `gh` dlopens the framework, which starts the Go runtime (one per process,
  never torn down). Runs are serialized. Each run gets dups of the job's
  streams as `os.Stdin/Stdout/Stderr`, its argv and a complete environment
  (Go's copy only: `runtime._cgo_setenv` is nil'd so `os.Setenv` never touches
  the app's environment), and the cached go-gh config is dropped, so HOME and
  hosts.yml are re-read every run.
- Defaults the app adds when unset: `GH_PAGER=cat`, `GH_TELEMETRY=false` (the
  sender is a child process), `GH_NO_UPDATE_NOTIFIER=1`, `HOME`, `PWD`.
- Terminal: the shim defines a hidden `ioctl` that the Go runtime's libc calls
  bind to. For streams the job says are the human terminal, `TIOCGETA`/
  `TIOCSETA*` keep a termios stand-in (raw mode goes to
  `job.rawTerminalInput`) and `TIOCGWINSZ` reports the job's size, so gh's
  survey prompts (`gh auth login` with no flags) work without a PTY.
- `exit()` is hidden too: an `os.Exit` inside a run (gh has a few) ends the run
  with that status and parks that thread for good instead of killing the app.
  The run happens on its own thread for that reason.
- Ctrl-C cancels the run's context, and every gh HTTP client is built on
  `http.DefaultTransport`, which main.go wraps so requests end too: the
  device-code login polls with `context.TODO()` and stops within one poll
  interval (about 6 s).
- Config and tokens: `$HOME/.config/gh` = `/home/berrry/.config/gh`
  (`Library/Application Support/home`, not Documents). There is no keyring:
  `gh auth login` stores the token in plain `hosts.yml` there.
- Login: `gh auth login` (interactive), or `gh auth login --web -h github.com
  -p https` prints the one-time code and `https://github.com/login/device` and
  polls; finish it in any browser. The browser and clipboard (`pbcopy`)
  cannot be launched (no child processes); gh says so and prints the URL.
  `echo TOKEN | gh auth login --with-token` also works.
- Limits: no child processes, so anything gh runs (git for `gh repo clone`,
  `gh auth setup-git`, the pager, extensions, `gh copilot`, an editor) fails;
  answer No when the interactive login offers to authenticate Git. The process
  cwd is not the job's for Go's threads (only `PWD` is set). A Go fatal error
  inside a run parks like `os.Exit` and leaves gh unusable until the app
  restarts.
- Tests (`hosts/ios/NativeTests/GhCommandTests.m`, typed into a terminal with
  HOME in a temp dir): `--version` twice and piped; `auth status` logged out;
  `config set/get` writes `$HOME/.config/gh/config.yml`; unauthenticated
  `gh api` says to log in; a bogus `GH_TOKEN` reaches api.github.com and gets
  "Bad credentials (HTTP 401)"; `--with-token` with a bogus token fails
  validation and stores nothing; the interactive login prompt renders and
  Ctrl-C cancels it; a failed run does not make the next one fail. Opt-in
  (`TEST_RUNNER_BERRRY_GH_NETWORK_TEST=1`): `--web` prints a code and the URL,
  Ctrl-C stops the poll in 6 s, no token is stored. 2026-11-27 on the iPad Air 5
  (iPadOS 16.5.1): 6/6 passed (`build/gh-ios-test-4.log`).

    ```
    TEST_RUNNER_BERRRY_GH_NETWORK_TEST=1 xcodebuild test -project hosts/ios/Berrry.xcodeproj \
      -scheme BerrryNative -sdk iphoneos -derivedDataPath build/ios -destination id=<ipad> \
      "BERRRY_WINE_LDFLAGS=-force_load $PWD/build/wine/ios-iphoneos/libberrry_wine.a" \
      -only-testing:BerrryNativeTests/GhCommandTests
    ```

### vibe-testbed and node as in-process commands (2026-11-30)

Claude Code in the iOS terminal can check its widget work with the same
commands it has on Android: `vibe-testbed` and `node`.

**`vibe-testbed`** (`hosts/ios/CommandTestbed.m`) uses the CLI of
`scripts/vibe-testbed`:

    vibe-testbed SPEC [--out F.png] [--w W --h H] [--all-sizes] [--params JSON]
                      [--state F] [--fakes F] [--hit ID]... [runner flags...]

- SPEC is a spec (`app.clock@full`, `app.weather@full()`, `display.clock@small`) or a path to an `index.js`.
- The default output is `<vibe>/testbed-output.png`. `--all-sizes` writes `<out>-600x800.png`, `-1084x2412.png` and `-1236x1648.png`. 1084x2412 gets `--dpi 420` unless `--dpi`/`--scale` is given.
- One `--hit` is a tap; several become `--hit-seq`.
- stdout carries `render ok`, `hit_zones ...`, `png=` and `log=`. JS exceptions from render or onInput go to stderr.
- Exit codes: 0 ok, 1 render failed or the widget threw, 2 usage error or unknown spec.
- Paths are virtual (`/Documents/...`) or relative to the cwd. `vibe-testbed app.clock@full --out /Documents/berry-os/x.png` works.
- `<vibe>` is `Documents/berry-os/vibe` when the workdir checkout is there; its widgets are rendered, like the live app's. Otherwise it is `Documents`, with the bundled widgets.
- Each render gets a fresh state sandbox at `<vibe>/state-testbed/<spec>-WxH/`. The runner's log is there too.

How it works:

- The command runs the Kindle host's scripted runner (`hosts/kindle/kindle.c`), compiled into the app a second time with `-DBERRRY_RUNNER_LIBRARY`. In that mode `main()` becomes `berrry_runner_library_main(argc, argv, out, err, cancelled)`. `exit()` in option parsing longjmps back, and stdout/stderr go to the FILE*s it was handed.
- The render runs on its own 8 MiB thread, with its own Runner and QuickJS runtime. It installs the runner's host table as that thread's host (`berrry_engine_set_thread_host`, engine/runtime.c); every other thread keeps the app's `ios_host`.
- Engine changes this needed, with no host `#ifdef`:
  - the page-layer cache is per Runner (`Runner.page_store`, engine/layers_env.c), not a process global;
  - the new `BerrryHost.report_error` hook sends JS exceptions to the command's stderr. When it is NULL they go to stderr as before.
- What the library runner turns off:
  - the layer engine (one per process, and the app owns it);
  - PTYs;
  - interactive, `--input`, `--timeline` and `--hot-reload-*` runs, which are refused with exit 2.
- Renders are serialized. Ctrl-C interrupts the JS through `js_interrupt`.
- Never touched: the live screen, the nav stack and `Documents/state`.

Gaps compared with Android:

- No `env.http`, because the runner forks `curl` and iOS cannot fork. Seed with `--state`/`--fakes`.
- No `env.layers` and no wine.
- `env.capabilities` is the Kindle runner's set, not the iOS app's, so a widget gated on an iOS-only capability renders its unavailable state.

**`node`** (`hosts/ios/CommandNode.m`) is the JavaScriptCore Node host that runs Claude Code (`ClaudeHost/`), started in node mode. Node mode skips the Bun shim, and `process.argv` is `[execPath, ...]` as node builds it.

    node script.js args...      node -e 'code' args...     node -p 'expr'
    node - args... < script     cmd | node -e '...'        node --version

- `fs.readSync(0)` and `readFileSync(0)` read the command's stdin.
- `tools/lint-render-input.sh` (a `node - dirs <<'EOF'` heredoc using `fs.opendirSync`/`statSync`/`readFileSync`) prints exactly what real node prints.
- `.mjs` files, and `.js` files that look like ES modules, are lowered to CommonJS by `ClaudeHost/js/transform.js` `esmToCjs`. This handles static import/export, `import.meta`, `import()` and top-level await, which runs inside an async wrapper.
- Not lowered:
  - import attributes;
  - destructuring exports;
  - import/export text at a line start inside a template literal;
  - ESM-only import cycles.
- Not there: a REPL (`node` with no script reads one from stdin until EOF, Ctrl-D when typed), `-r`/`--import`/`--loader`, `--inspect` and `--test`. The version string is the host's (v22.12.0). Children started through `child_process` are the app's commands, with the stub directory on PATH.
- The Mac harness runs the same mode: `build/claude-host-mac/claude-host --host-dir <staged> --node [node args]`.

Tests: `NativeTests/VibeTestbedCommandTests.m` and `NativeTests/NodeCommandTests.m`.
2026-11-30, iPad Air 5: 8/8 passed (4 vibe-testbed, 4 node), and ClaudeCommandTests
still passes (9 passed, 2 skipped):

    xcodebuild test -project hosts/ios/Berrry.xcodeproj -scheme BerrryNative -sdk iphoneos \
      -derivedDataPath build/ios -destination id=<ipad> \
      "BERRRY_WINE_LDFLAGS=-force_load $PWD/build/wine/ios-iphoneos/libberrry_wine.a" \
      -only-testing:BerrryNativeTests/VibeTestbedCommandTests -only-testing:BerrryNativeTests/NodeCommandTests

### git (lg2) as an in-process command (2026-10-19)

`git` and `lg2` run in the terminal, and in children spawned by the Claude host
and Codex. Both names map to `lg2.framework`, an ios_system command like
`ls`. lg2 is libgit2's command-line example, taken from Nicolas Holzschuch's
iOS fork (the same lg2 a-Shell ships). It is not git: subcommands and flags are
a subset, and output formats differ in places.

- Build: `tools/ios/build-lg2-framework.sh iphonesimulator|iphoneos` clones
  holzschu/libgit2 at `9287439f` (libgit2 1.9.0) into `build/libgit2-src`,
  applies `tools/ios/patches/lg2-berrry.patch`, and runs CMake (Ninja). The
  framework lands in `build/ios-lg2-products/Debug-<sdk>/lg2.framework`.
  `scripts/build-ios.sh` calls the script after Codex, in about 30 s.
  `prepare-command-resources.py` registers `lg2` and `git` only when the
  framework exists.
- Opt-out: build with `BERRRY_LG2=0` and delete the `lg2.framework` entry from
  `hosts/ios/project.yml`. `Lg2CommandTests` then skip.
- Why source and not the release binary: the only published asset (`ios_1.0`,
  `lg2.xcframework.zip`, 2021, sha256 `7d205a77...`) has no arm64-simulator
  slice. It also needs holzschu's `libssh2.framework` and `openssl.framework`.
  This build uses SecureTransport for HTTPS. For SSH it builds libssh2 1.11.1
  on OpenSSL 3.5.9's libcrypto, both static and linked into `lg2.framework`
  (see "SSH remotes" below).
- What the patch changes:
  - It removes a stale merge block from `src/CMakeLists.txt`. Without that,
    the fork's HEAD does not configure.
  - `git__getenv` reads the ios_system job environment (`ios_getenv`). Without
    it, `HOME`, `GIT_DIR` and `GIT_AUTHOR_*` would come from the app process.
  - The entry point is `lg2_main`.
  - New global options:
    - `-C dir` uses a per-thread chdir, so the terminal's cwd does not move.
    - `-c k=v` adds an in-memory config backend at app level.
    - `--no-pager`, `--no-optional-locks`, `--literal-pathspecs` and
      `--no-replace-objects` are accepted and ignored.
    - Unknown global flags exit 129. They are no longer taken as the
      command name.
  - New in subcommands:
    - `rev-parse --show-toplevel`, `--git-dir`, `--absolute-git-dir`,
      `--git-common-dir`, `--is-inside-work-tree`, `--is-bare-repository`,
      `--show-prefix` and `--abbrev-ref`.
    - `branch --show-current`. A bare `branch` lists branches; before, a
      flag like `--show-current` would have created a branch with that name.
    - `remote` and `remote -v` list remotes, and `remote get-url` is new.
    - `config --get`.
    - `init` with no path uses `.`.
    - `log --oneline` prints 7-digit ids.
- Claude Code's probes (all pass through the exact-argv process API that
  `ClaudeHost` uses):

  ```
  git status --porcelain / --short    same format as git
  git rev-parse --show-toplevel       same (absolute path, found from subdirs)
  git rev-parse --git-dir             absolute path with no slash; git prints ".git"
  git rev-parse --abbrev-ref HEAD     same
  git branch --show-current           same
  git log --oneline -n 5 / -5         same shape (7-digit id + subject)
  git diff / diff HEAD / --cached     unified diff; --stat/--name-only work
  git remote -v / get-url origin      same
  git config --get k / git config k   same; exits 1 when unset
  git --version                       "libgit2 version 1.9.0", not "git version"
  outside a repo                      exits 1 ("could not find repository"), git exits 128
                                      (ls-remote <url> works outside a repo)
  ```

- Not supported (prints "Command not found" or "Unsupported argument"):
  - `show`, `check-ignore`, `grep`, `mv`, `switch` and `cherry-pick` are
    missing.
  - `restore` is a Berrry addition (`tools/ios/patches/lg2-berrry.patch`,
    `examples/reset.c` `lg2_restore`): `[--source=<rev>|-s <rev>] [--staged]
    [--worktree] [--] <paths>`, worktree by default, source HEAD (or the index
    for a worktree-only restore). The rescue rollback uses it.
  - `stash push -- <paths>` is not supported: libgit2 1.9's path-limited stash
    fails on a directory and, with files listed, also reverts files outside
    the pathspec, so it was not patched in.
  - `log --format`/`--pretty` and `log --graph` are not accepted.
  - `status` without `--porcelain`/`--short` prints lg2's own `#`-prefixed
    long format.
  - There is no credential helper and no pager.
  - `push`/`pull` over HTTPS are untested (both are tested over SSH).
  - A failing command exits through `ios_exit`, so libgit2's init refcount is
    never released. That costs a little memory per failure and is otherwise
    harmless.
- Config files: the global config is `$HOME/Documents/.gitconfig`. That is a
  fork default; on the app it is the user-visible Documents folder. Repo
  config is `.git/config` as usual.
- Identity: at launch the app adds `user.name = Berrry OS (<device>)` and
  `user.email = device@berrry.app` to that global config when it has none
  (`berrry_ensure_git_identity`, `engine/util.c`; Android does the same in
  `$HOME/.gitconfig` when a terminal starts). Without it `git stash` and
  `git commit` fail with "Unable to get signature". A name or email already
  set is never changed.
- Tests (`hosts/ios/NativeTests/Lg2CommandTests.m`):
  - A typed terminal workflow: init, add, commit with `-c` identity and then
    with `git config` identity, status, log, diff, diff HEAD, diff --cached,
    the `lg2` alias, and an error that leaves the terminal alive.
  - `-C` does not move the terminal.
  - The Claude Code probes and remotes via `berrry_process_start`, with 8
    probes running concurrently.
  - An HTTPS clone of `octocat/Hello-World`, which skips when offline.
  - Run:

    ```
    xcodebuild test -project hosts/ios/Berrry.xcodeproj -scheme BerrryNative \
      -destination 'id=<sim>' -derivedDataPath build/ios-lg2 ARCHS=arm64 \
      CODE_SIGN_IDENTITY=- -only-testing:BerrryNativeTests/Lg2CommandTests
    ```

  - Results on a private iPhone 16 Pro simulator: `Lg2CommandTests` and
    `TerminalSessionTests` ran 22 tests: 21 passed, 1 skipped (the existing
    live Fx login test), 0 failed (`build/ios-lg2-tests.log`). Command,
    CommandJob, Codex and Claude regression runs passed 53/53
    (`build/ios-lg2-regression.log`).
  - The `iphoneos` framework builds, but has not been run on hardware.

#### SSH remotes (2026-10-19)

`clone`, `fetch`, `pull`, `push` and `ls-remote` work over
`ssh://user@host[:port]/path` and over scp-style `[user@]host:path`, including
a `host` that is a `Host` alias in `~/.ssh/config` (all tested).
`git ls-remote <url>` also works outside a repository, as in git.

- Build: `build-lg2-framework.sh` also downloads OpenSSL 3.5.9 and libssh2
  1.11.1 release tarballs and checks them against the SHA-256 sums pinned in
  the script. It builds them static into `build/ios-lg2-deps/<sdk>`: libcrypto
  only, no apps, modules or engines. It then configures libgit2 with
  `USE_SSH=libssh2`. pkg-config is pointed at an empty directory so a Homebrew
  libssh2 cannot be picked up.
  - `lg2` exports only `lg2_main` and `ssh_keygen_main`, and is linked with
    `-dead_strip`.
  - mbedTLS was not an option because libssh2 cannot do Ed25519 keys on it.
  - A first build adds about a minute per SDK for OpenSSL, plus the downloads
    (libssh2.org can be slow). Later builds reuse the installed libraries.
    Tarballs and build objects are deleted once used. What stays in
    `build/ios-lg2-deps` is about 145 MB of shared source plus 13 MB per SDK.
- Size: `lg2` grew from 1.35 MB to 4.9 MB (simulator 4,905,264 bytes, device
  4,883,296). The `~/.ssh/config` reader, the known_hosts filter and the merge
  fixes below added about 17 KB of that. Stripping local symbols (`strip -x`)
  would save about 0.5 MB.
- Keys: lg2 never prompts. `~` is the job's `$HOME` (or `$SSH_HOME`), read
  per command through `ios_getenv`. libgit2's own cached home directory
  belongs to the app process, so the patch does not use it here.
  - Keys are tried in OpenSSH's order: git's `user.identityFile` first, then
    the `IdentityFile` lines of every `~/.ssh/config` block that matches the
    host, in file order. Files that do not exist are skipped.
  - Only when neither names a key are the defaults tried: `~/.ssh/id_ed25519`,
    `id_ecdsa` and `id_rsa`, in that order. That is OpenSSH's behaviour too
    (configured identities replace the defaults; they are not tried "before"
    them).
  - When the server rejects a key, the next one is tried. When none is left,
    the command fails with "Permission denied (publickey)". With no key at
    all, it says to run `ssh-keygen -t ed25519`. When only missing
    `IdentityFile`s are configured, it says so.
  - Keys must not have a passphrase. `user.password` is still honored for a
    `user.identityFile` key. There is no ssh-agent.
  - The login user is the URL's `user@`, else the config's `User`, else
    `$USER`, else `git`.
- `~/.ssh/config` (`src/libgit2/transports/ssh_config.c`). The transport
  reads it on every connection, and lg2's credential callback reads it again
  for `IdentityFile`; the declarations are in `git2/sys/ssh_config.h`.
  - Supported: `Host` lines with several patterns, `*` and `?` globs
    (case-insensitive) and `!` negation; options before the first `Host`
    apply to every host. `Keyword value`, `Keyword=value` and
    `"quoted values"` are accepted, and `#` starts a comment.
  - `HostName` (with `%h`), `Port`, `User`, `IdentityFile` (several, with `~`
    and `%d %h %n %p %r %u %%`), `StrictHostKeyChecking` and
    `UserKnownHostsFile` (several files, or `none`).
  - The first value seen for an option wins, as in OpenSSH; `IdentityFile`
    accumulates across matching blocks.
  - A port or user written in the URL beats `Port` and `User`.
  - Known hosts are recorded under the resolved `HostName` and port, as
    OpenSSH does.
  - Every other keyword is ignored silently.
  - Unlike OpenSSH: a `Match` block never matches, `Include` is skipped, and
    `HostKeyAlias`, `ProxyJump`, `ProxyCommand` and `CheckHostIP` are
    ignored. A relative `IdentityFile` is taken relative to `~/.ssh`, not
    the working directory, because an in-process command's working directory
    is arbitrary.
- Host keys. `StrictHostKeyChecking` defaults to `accept-new` (`ask` means the
  same, since lg2 cannot prompt).
  - Keys are checked against every `UserKnownHostsFile`, by default
    `~/.ssh/known_hosts`. Hashed entries work.
  - `accept-new` (and `no`): for a host no file lists, lg2 prints
    `Warning: Permanently added 'host' (ED25519) to the list of known hosts.`
    and `Host key fingerprint is SHA256:...` to stderr. It then appends the
    host to the first file, as `[host]:port` when the port is not 22, and
    creates its directory (mode 0700) if needed. The append opens the file
    with `O_APPEND` and never rewrites it.
  - A key that differs from a listed one is refused before authentication,
    with "host key for 'h' does not match the one in <file>". The file is left
    unchanged; delete the line to accept the new key.
  - `yes`: an unlisted host is refused ("Host key verification failed") and
    nothing is written.
  - `no`: a changed key only prints a warning
    ("... does not match known_hosts; connecting anyway") and the file is
    left alone.
  - This logic lives in the libgit2 transport (`ssh_libssh2.c`), because the
    certificate callback is not told the port. lg2's callback only prints the
    warning, and returns `GIT_PASSTHROUGH` for TLS certificates, which keeps
    libgit2's own verdict.
- known_hosts lines libssh2 cannot use are skipped instead of breaking every
  connection. libssh2's `readfile` gives up on the first such line, so the
  patch feeds each line to `libssh2_knownhost_readline` itself.
  - It drops lines with key types libssh2 does not store (`sk-*`,
    `ssh-ed448`, certificates and the like), malformed lines, and keys whose
    base64 does not decode to a blob of the named type. Otherwise libssh2
    compares a corrupt key as text, and the host would look changed.
  - `@cert-authority` lines are ignored, since libssh2 has no host
    certificates.
  - `@revoked` keys are honored conservatively: a server presenting a revoked
    key is refused, whatever host pattern the line has.
  - Skipped lines stay in the file byte for byte, because new hosts are only
    ever appended.
  - Gap: if the server's key type is not among the types known_hosts lists
    for that host, libgit2 asks libssh2 for the listed types only and the
    handshake fails. For example, a host listed only with `ssh-rsa` whose
    server has only Ed25519 (read from the code, not tested). This is
    upstream libgit2 behaviour. When the
    server's type is listed alongside others, it works (tested).
- `ssh-keygen` is a separate command (`ssh_keygen_main`, in the same dylib,
  source `examples/ssh-keygen.c`). It handles:
  - `ssh-keygen [-q] [-t ed25519] [-f file] [-N ""] [-C comment]` writes an
    unencrypted OpenSSH-format private key (mode 0600) and a `.pub` file, then
    prints the SHA256 fingerprint. The default file is `$HOME/.ssh/id_ed25519`
    and the default comment is `$USER@hostname`.
  - It never prompts, never overwrites an existing key, and refuses `-t rsa`
    and non-empty passphrases.
  - `ssh-keygen -l -f key` prints the fingerprint; `-y -f key` prints the
    public key.
  - Keys come from OpenSSL's Ed25519. The private key file is only proven
    readable by libssh2, which used it to log in to OpenSSH's sshd. It has not
    been read back with the Mac's `ssh-keygen -y`.
- `pull` is `fetch` followed by a merge of `FETCH_HEAD`.
  - Fast-forward: the branch and working tree move to the fetched commit.
  - Diverged without conflicts: a merge commit is made with both parents,
    git's message (`Merge branch 'main' of <url>`, where libgit2 records the
    URL without `user@`), and the configured identity.
  - Conflicts: conflict markers are written, `MERGE_HEAD` is set, it prints
    "Automatic merge failed; fix conflicts and then commit the result." and
    exits 1. Then `git add` and `git commit -m ...` conclude the merge with
    both parents.
  - Before the fix, the fork's lg2 handled a diverged pull badly. It merged
    into the index, wrote `MERGE_HEAD`, then died with "failed to get branch
    name of merged ref ... 'FETCH_HEAD' is neither a local nor a remote
    branch" (exit 1), leaving a half-done merge. Its merge commits were signed
    "Me <me@example.com>", and `commit` ignored `MERGE_HEAD`, so a hand
    resolution lost the second parent. All three are fixed in the patch.
  - `pull` takes no `--rebase` or `--ff-only`, and reads no `pull.*` config.
  - A bare `pull` with no remote named `origin` now fails cleanly instead of
    passing a NULL URL.
- `fetch` fixes: an uninitialized `git_buf` in lg2's update callback crashed
  the process (`realloc` of a garbage pointer) whenever a fetch updated a
  ref. That bug was in the fork and was not specific to SSH. A bare
  `git fetch` now means `origin`.
- GitHub: `git ls-remote git@github.com:octocat/Hello-World.git` with a fresh
  throwaway key records github.com's Ed25519 host key (accept-new), then fails
  with "Permission denied (publickey): the server accepted none of the keys
  tried" and exit 1. It does not crash or prompt.
- Not covered: `ssh-agent`, passphrase-protected keys, `GIT_SSH_COMMAND`,
  `ProxyJump`/`ProxyCommand`, `Match`/`Include` in `~/.ssh/config`, host
  certificates, and SSH on hardware.
- Tests (in `Lg2CommandTests`):
  - `testSSHCloneFetchPushWithGeneratedKey`: keygen (file modes, `-l`, `-y`,
    refusing to overwrite), clone with accept-new, a known_hosts entry in
    `[127.0.0.1]:port` form, push of a new branch and of `main` (checked in
    the bare repo on disk), a second clone, `fetch` plus `rev-parse
    origin/...`, and `ls-remote`.
  - `testSSHOpenSSHKeysAndFallback`: OpenSSH-generated Ed25519 and RSA keys,
    falling back from a rejected `id_ed25519` to `id_rsa`, and the no-key and
    all-rejected errors.
  - `testSSHChangedHostKeyIsRefused`.
  - `testSSHConfigHostAliasScpStyle`:
    - an scp-style `testalias:/path/remote.git` clone and fetch whose alias
      supplies HostName, Port, User and a non-default key;
    - `IdentityFile` gathered across blocks, with a missing one skipped;
    - `vg@quoted-alias:path`, a `?` glob, and a `!` negation;
    - `ssh://alias/path` without a port;
    - a URL port and a URL user beating the config;
    - unknown keywords plus `Match` and `Include` lines ignored;
    - the "configured IdentityFile does not exist" error.
  - `testSSHConfigStrictHostKeyChecking`: `yes` refusing an unknown host; `no`
    recording one; `no` warning past a changed key while `yes` refuses it; a
    custom `UserKnownHostsFile` with two files, both read, only the first
    written.
  - `testSSHKnownHostsWithUnsupportedLines`: a known_hosts file holding a
    comment, a blank line, `@cert-authority`, `@revoked`, `sk-ssh-ed25519`,
    `ssh-ed448`, malformed lines, a bad-base64 and a wrong-type key for the
    test host itself, and no final newline. Connecting still works, and the
    append keeps the original bytes as an exact prefix. The test also covers
    the same host under RSA and Ed25519, and `@revoked * <server key>`
    refusing the server.
  - `testSSHPull`: a fast-forward, a diverged merge, and a conflict resolved
    by hand, each followed by a push.
  - `testSSHGitHubRejectsUnknownKey`: the GitHub case above. It skips when
    offline.
  - The tests need a throwaway sshd on the Mac. The simulator shares the
    Mac's loopback and file system. Run it as yourself on a high port, with a
    scratch config: `HostKey <scratch>/host_ed25519`,
    `AuthorizedKeysFile <scratch>/authorized_keys`, `StrictModes no`,
    `UsePAM no`, `PasswordAuthentication no`, `ListenAddress 127.0.0.1`.
    Start it with `/usr/sbin/sshd -D -e -f <scratch>/sshd_config`. No system
    sshd config is touched.
  - Point the tests at it with `TEST_RUNNER_`-prefixed variables (xcodebuild
    passes them to the test process without the prefix). They skip when these
    are unset:

    ```
    TEST_RUNNER_BERRRY_SSH_TEST_URL=ssh://$USER@127.0.0.1:22722/<scratch>/remote.git
    TEST_RUNNER_BERRRY_SSH_TEST_REPO=<scratch>/remote.git        # bare, branch main
    TEST_RUNNER_BERRRY_SSH_TEST_AUTHORIZED_KEYS=<scratch>/authorized_keys
    TEST_RUNNER_BERRRY_SSH_TEST_ED25519_KEY=<scratch>/client_ed25519   # authorized
    TEST_RUNNER_BERRRY_SSH_TEST_RSA_KEY=<scratch>/client_rsa           # authorized
    ```

    `testSSHGitHubRealRepository` runs against a real repository instead
    (clone, fetch, push a throwaway `ios-lg2-test-<ts>` branch, delete it).
    It works on a device too. Give it a temporary write deploy key and remove
    the key afterwards:

    ```
    TEST_RUNNER_BERRRY_GITHUB_TEST_URL=git@github.com:Berrry-Computer/berrry-os.git
    TEST_RUNNER_BERRRY_GITHUB_TEST_HEAD=$(git rev-parse origin/main)
    TEST_RUNNER_BERRRY_GITHUB_TEST_KEY_B64=$(base64 -i <key> | tr -d '\n')
    ```

    On the iPad Air (iOS 16.5.1) the 12MB clone took 5.1s and the whole
    test 13.9s.

    The revoked-key case reads the server's public key from
    `host_ed25519.pub` next to `authorized_keys`. The keygen test appends its
    new public key to `authorized_keys` and restores the file in teardown.
    `testSSHPull` pushes uniquely named files, so the bare repository can be
    reused across runs.
  - Results on a private iPhone 16 Pro simulator:
    - All 12 `Lg2CommandTests` passed, including GitHub and the HTTPS clone.
    - The wider run also covered `TerminalSessionTests`, `CommandTests`,
      `CommandJobTests`, `CodexCommandTests` and `ClaudeCommandTests`: 83
      tests, 81 passed, 1 skipped (the live Fx login test), 1 failed.
    - The failure was
      `CommandJobTests/testIsolatedJSRetainsChildCommandContract` ("Command
      deadline exceeded"). It ran straight after a 67-second stress test and
      passed when re-run alone. It does not touch git.
    - The device (`iphoneos`) framework also builds.

#### ssh / scp (2026-12-29)

`ssh` and `scp` are in-process terminal commands, like `rg` and `gh`. The
protocol code is `hosts/ios/SshClient.c` (plain C over file descriptors);
`hosts/ios/CommandSsh.m` gives it the job's streams, `HOME`, size, raw mode
and cancellation. libssh2 is not linked: `SshClient.c` dlopens the
`libssh2.framework` (1.11.0, OpenSSL 1.1.1w) the app already embeds for
native curl, and takes only its types from that framework's headers
(`HEADER_SEARCH_PATHS` in `hosts/ios/project.yml`). A build without native
curl (`BERRRY_CURL_NATIVE=0`) has neither command. `ssh-keygen` is lg2's
(see "SSH remotes" above). lg2's `~/.ssh/config` reader and known_hosts code
are compiled into `lg2.framework` and not exported, so `SshClient.c` has its
own, written to behave the same.

```
ssh [-46nqTtVv] [-e char] [-F config] [-i identity] [-l user] [-o Opt=val] [-p port]
    [user@]host|ssh://[user@]host[:port] [command ...]
scp [-BpqrvC] [-F config] [-i identity] [-o Opt=val] [-P port] source ... target
```

- `ssh host` opens a login shell with a PTY (`TERM` from the job, or
  `xterm-256color` when it is unset or `dumb`; the terminal's columns and
  rows). The terminal goes into raw mode for the session, so Ctrl-C, Ctrl-D,
  Tab and arrow keys go to the remote. A resize is sent to the remote
  (`resizeHandler` -> a pipe the poll loop watches). It exits with the
  remote's exit status and prints `Connection to host closed.`
- `ssh host cmd args`: the words are joined with spaces and run with `exec`,
  no PTY (`-t` forces one). Remote stdout and stderr go to the job's stdout
  and stderr; stdin is forwarded until EOF (`-n`: none). Exit status as
  OpenSSH: the remote's, 255 for connection, host key or login failures or a
  remote signal, 130 when cancelled.
- Escape: `~.` after a newline disconnects, `~?` lists escapes, `~~` sends a
  `~`. `-e none` or `EscapeChar none` turns it off.
- Ctrl-C: in raw mode the terminal passes it on; three Ctrl-C in a row still
  cancel the job (TerminalSession's rule for stuck raw programs), so a remote
  program that eats Ctrl-C can be left with Ctrl-C three times.
- Agents (Claude's or Codex's Bash tool): stdin is not the terminal, so ssh
  runs in BatchMode. It never prompts: an unknown host key, a password or an
  encrypted key fails at once with a message. `ssh host 'uname -a'` works
  with a key the server accepts and a known host.
- Config: `~/.ssh/config` (the same file git reads; `-F` for another).
  `Host` with several patterns, `*`/`?` globs, `!` negation; `Keyword value`
  or `Keyword=value`, quoted values; the first value wins and `IdentityFile`
  accumulates; `-o`, `-p`, `-l` and `-i` beat the file. Read: `HostName`
  (with `%h`), `User`, `Port`, `IdentityFile` (`~`, `%d %h %n %p %r %u %%`;
  a relative path is taken under `~/.ssh`, as lg2 does), `UserKnownHostsFile`,
  `StrictHostKeyChecking`, `BatchMode`, `ServerAliveInterval`,
  `ConnectTimeout`, `RequestTTY`, `PubkeyAuthentication`,
  `PasswordAuthentication`, `KbdInteractiveAuthentication`,
  `NumberOfPasswordPrompts`, `EscapeChar`, `LogLevel` (QUIET/FATAL/ERROR
  hide the "Permanently added" warning). As in lg2, `Match` never matches,
  `Include` is skipped, every other keyword is ignored. `~` is the job's
  `$SSH_HOME`, else `$HOME`.
- Auth order: public keys first: `-i` files, then the config's
  `IdentityFile`s, in order; only when neither names one, `~/.ssh/id_ed25519`,
  `id_ecdsa`, `id_rsa` (git's order). Missing files are skipped. An
  encrypted key asks for its passphrase on the terminal (skipped in
  BatchMode). Then keyboard-interactive, then password, each up to 3 tries,
  read from the terminal in raw mode with echo off (Ctrl-C gives up). The
  login user is `user@`, else `-l`, else `User`, else `$USER`.
- Host keys: every `UserKnownHostsFile`, default `~/.ssh/known_hosts`,
  hashed entries included. Lines libssh2 cannot use are skipped, as in lg2
  (markers, `sk-*`, keys whose blob is not of the named type); `@revoked`
  keys are refused. Each line goes to `libssh2_knownhost_readline` with a
  newline: libssh2 drops a line's last byte, and on a last line without one
  that byte is the key's final base64 character, so the key never matches
  (found here; `ssh` showed github.com as changed on its second connection).
  - The key types already listed for the host are asked for first (OpenSSH
    does the same), so a host known by its ECDSA key is not "new" when the
    server prefers Ed25519.
  - Unknown host, default `StrictHostKeyChecking ask`: prints
    `ED25519 key fingerprint is SHA256:...` (base64, no padding, as OpenSSH)
    and asks `yes/no/[fingerprint]`; yes appends `host type key`
    (`[host]:port` off port 22) to the first file, creating `~/.ssh` (0700)
    and the file (0600), never rewriting it. In BatchMode it fails and says to
    use `-o StrictHostKeyChecking=accept-new`. `accept-new` and `no` add
    without asking; `yes` refuses.
  - Changed key: OpenSSH's "REMOTE HOST IDENTIFICATION HAS CHANGED" banner,
    the new fingerprint and the file to edit, then exit 255. Only
    `StrictHostKeyChecking no` connects anyway; the file is left alone.
- Non-blocking libssh2 throughout: connect (with `ConnectTimeout`, default
  30 s), handshake and login poll the socket in 250 ms slices and stop on
  cancel or after 60 s without progress. The session loop polls the socket,
  stdin and the resize pipe. Keepalive: `ServerAliveInterval`, default 30 s
  (OpenSSH's default is off; mobile NATs drop idle flows). `LANG` is sent
  with an `env` request; servers that do not accept it ignore it.
- `scp` copies over SFTP, as OpenSSH 9's scp does by default (the server
  needs the sftp subsystem). Upload: `scp a b host:dir/`; download:
  `scp host:f .`, `scp host:~/a host:b dir/`; `-r` directories both ways,
  `-p` keeps modes and times, `scp://[user@]host[:port]/path` works. A remote
  path is relative to the login directory (`~/` is stripped). Not supported:
  remote globs (`host:*.txt`), remote-to-remote copies, `-l`/`-c`/`-S`/`-J`,
  a progress meter.
- Not supported: agent forwarding, ssh-agent, port forwarding (`-L`, `-R`,
  `-D`), `ProxyJump`/`ProxyCommand` (`-J`), multiplexing (`-S`, `-O`), X11,
  host certificates, `sk-*` keys, `SendEnv`/`SetEnv` (only `LANG`), and
  `Match`/`Include`. Each unsupported flag fails with a message instead of
  being ignored.
- Tested (2026-12-29) on the Mac: the same `SshClient.c` built into a small
  harness (real terminal, `cfmakeraw`, SIGWINCH -> the resize pipe) against
  Homebrew libssh2 1.11.1, with ASan + UBSan, and driven through `script`
  for a terminal:
  - github.com with a throwaway home: BatchMode refusing the unknown host,
    accept-new recording it, the second connection matching, a corrupted key
    refused with the banner, a known_hosts full of unsupported lines, the
    known-type preference (Ed25519 listed -> Ed25519 used), `Host` alias with
    `%h`, `!` negation, `?` glob, quoted pattern, a missing `IdentityFile`
    skipped, `Match` ignored, a throwaway key offered and refused, the
    "no key: run ssh-keygen" hint.
  - test.rebex.net (Rebex's public test server, `demo`/`password`):
    keyboard-interactive and password login, `exec` with output and exit
    status 127, an interactive shell (`ls`, `pwd`, `exit`), `~?` and `~.`,
    scp download of one file, of two to a directory, and `-r` of a
    directory, and an upload refused with "Permission denied" (the server is
    read-only).
  - Not tested: a successful upload, encrypted keys, resize against a live
    server, anything on a device (the app builds; nothing was installed).

### Links, sharing and other apps (2026-10-18)

- `berrry://app.foo@full` opens that app from Shortcuts, Safari, Messages or
  a QR code (`CFBundleURLTypes` in project.yml; `application:openURL:` in
  Main.m; `berrry_open_link` in Runtime.m). Android gets the same through a
  `VIEW`/`BROWSABLE` intent filter read in `host_android.c:apply_launch_intent`. Both
  parse with `hosts/android/jni/deeplink.h`: `app.*` specs only, and an app the build
  lacks is ignored. Any page can fire a link, so `?query` params are opt-in
  per app: the app lists the names it accepts in a `link-params` file next to
  its `index.js` (one per line), and only those reach `env.params`, as
  printable-ASCII strings (`berrry://app.wine@full?exe=SOL.EXE` ->
  `{exe: "SOL.EXE"}`). A link with params is pushed even when that app is
  already on screen, since the params name another instance. Before
  2026-11-13 iOS and Android both dropped every param.
- `env.share(text)` presents the share sheet (anchored for the iPad popover).
  `_android.shareText` forwards to it, so QR Scan's Share works on iOS.
- The app drawer works on iOS as a catalog: `env.apps.list()` returns the
  entries of `BerrryAppCatalog` (NativeServices.m, 35 apps) that `canOpenURL`
  reports installed, and `env.apps.open(url)` opens one. The schemes must also
  be in `LSApplicationQueriesSchemes` (max 50). Tiles are monograms: iOS gives
  no access to other apps' icons. The launcher gates the tile on `appLaunch`.
- iOS asks "Open in Berrry OS?" before following a link. The simulator's UI
  automation cannot see that prompt, so `DeepLinkTests` call the app
  delegate in-process instead; `SmokeTests.testAppDrawerCatalog` opens the
  drawer from the launcher.
- Simulator run: `DeepLinkTests` 2/2, `testAppDrawerCatalog` and
  `testClockNativeAlarms` pass, `TerminalSessionTests` 18/0/1
  (`build/ios-links.log`). Android: `make ndk` builds; not run on a phone.

### Fx and JS in command lists (2026-10-18)

`cd notes && fx ask -- 'summarize todo.md' > summary.txt; cat summary.txt`,
`js -e '...' < in.txt >> out.txt` and `js -e '...' 2>&1 || echo failed` now
run. `BerrryParseCommandList` in `hosts/ios/CommandMixed.m` claims terminal text
that names `fx` or `js` and uses `;`, `&&`, `||` or a redirection. Plain
pipelines still go to the mixed pipeline parser. Text without fx/js that has
`;`, `&&` or `||` runs through the same list runner as Codex's `sh -c`
(`BerrryParseShellCommandList`; added 2026-12-01: ios_system ran only the
first command of such a line, so `mkdir x && mv a x` silently stopped after
`mkdir`); anything else, and a list that parser refuses, goes to ios_system.

- Each item is a pipeline, run like a mixed pipeline (fx/js stages as their own
  jobs, native stages grouped). `&&`/`||` short-circuit on the last status; a
  skipped item keeps the previous status, as in sh.
- `<` must be on the first command and `>`/`>>` on the last command of a
  pipeline. `2>`, `2>>` and `2>&1` are accepted only on a single command, not
  on a stage inside a pipeline. Redirections apply left to right, so
  `> f 2>&1` sends both streams to `f`.
- Relative paths resolve against the list's current directory. `cd` and
  `export` in a single-command item carry into later items and back to the
  terminal; inside a pipeline they do not, as in sh.
- With `2>&1`, stdout and stderr are relayed separately, so both reach the
  target but their relative order is not preserved.
- Ctrl-C cancels the running item and skips the rest of the list (status 130).
- Descriptors: `1>` is `>`, `0<` is `<`, and `2>`, `2>>`, `2>&1` are
  supported; any other number (`3>`, `1>&2`, `2>&10`) is an error rather than
  an argument. Only regular files and devices can be redirected: a FIFO or
  socket is refused, since opening one could block where Ctrl-C cannot reach.
- Typeahead is not kept between items. Each item's stdin relay reads the
  terminal eagerly, so text typed while `sleep 2` runs in `sleep 2; js ...`
  goes to `sleep` and is lost, where sh would leave it for `js`.
- Still rejected with an explicit error: expansion (`$`, globs, `~`), subshells,
  background `&`, `&>`, here-documents and other descriptor duplications.

Tests: `TerminalSessionTests.testCommandListParsing` (splitting, redirection
placement, rejected forms, text left to other parsers) and
`testFxAndJSRunInsideCommandLists` (cd carried into `fx --version > v.txt`
and the terminal, `&&`/`||`/`;` status, `<` plus `>>`, `2>`, `> f 2>&1`, a
missing input file, Ctrl-C of a list). The full `BerrryNative` suite on the
iPhone 16 Pro simulator: 125 tests, 5 skipped, the one failure being an ordering
assertion since relaxed; `TerminalSessionTests` then passes 18/0/1
(`build/ios-command-list-terminal.log`). Not yet run on the iPad.

### Claude Code on embedded JavaScriptCore (spike, 2026-10-19)

`claude` is a terminal command that runs the user's own Claude Code JS bundle
(`cli.js`, the same file Android unpacks) on the system JavaScriptCore with a
hand-written Node/Bun layer. There is no Node and no nodejs-mobile.

- Engine: system JSC. QuickJS was rejected: it took 86.6s and 241MB just to
  parse the 27MB bundle. JSC parses it in 1.9s, or 2.7s with
  `JSC_useJIT=false`.
- Load path, old single-file `cli.js` (<= 2.1.2xx): `ClaudeHost` lowers its
  33 `using` / `await using` sites. It caches the result as
  `$TMPDIR/claude-host-cli-t1-<size>-<mtime>.js`. A cached start compiles in
  about 0.7s and reaches the end of `cli.js` top level in about 0.9s.
- Load path, 2.1.28x+ (2026-10-26, verified with 2.1.310): releases are a Bun
  standalone ESM bundle split into about 2550 modules that import each other
  by `/$bunfs/root/...` paths and use `import.meta.require`. System JSC has no
  public ESM loader, so the Mac flattens it into one script:
  - `sh tools/ios/prepare-claude-ios.sh [--upload]` downloads the pinned
    linux-arm64 release, 2.1.337 (`CLAUDE_CODE_PIN`; `CLAUDE_CODE_VERSION`
    picks another, `latest` follows /latest), and checks the manifest sha256.
    2.1.337 is the last release with JS: 2.1.339+ are Bun AOT builds that
    `unpack-claude.js` refuses. It unpacks the release with `scripts/unpack-claude.js`
    and runs `tools/ios/flatten-claude-bundle.mjs`, which uses esbuild 0.25.11
    from `~/.cache/berrry/esbuild`, installed on first use.
  - It writes `build/claude-ios/<version>/cli.js` (54MB) and deletes the
    288MB ELF and the unpacked tree.
  - The flattener does the following:
    - It rewrites chunk requires to `require`.
    - It maps `import.meta.require` used as a value to `__ccRequire` (text
      assets, `.node` stubs).
    - It maps `import.meta.dirname`/`url` to `/$bunfs/root`.
    - It lowers to safari16, which removes `using`, and turns off `import()`.
    - It embeds the 246 non-JS assets (skills, templates; zstd ones
      decompressed) as `globalThis.__ccBunfs`.
    - The output is pure ASCII.
  - The first line is `// berrry-claude-ios-flat 2 version=<v>`. Line 2 opens
    the CommonJS wrapper and the file ends with `})`, so `host.compileFile`
    evaluates it through a memory-mapped `JSScript` (no read, no string copy;
    about 40ms of a cold start on the iPad). The last statement calls the CLI
    entry through `globalThis.__ccDeferEntry` when the host sets it (warm
    context). `prepare-claude-ios.sh` rewraps a format-1 file in place
    (`flatten-claude-bundle.mjs --rewrap`). `bootstrap.js` sees the marker and
    does the following:
    - It skips the `using` lowering and its cache. A new bundle has a new
      header and nothing derived from it is cached, so no stale cache can
      survive an upgrade.
    - It compiles the file with the native `host.compileFile`, which maps it
      or hands the UTF-8 bytes straight to JSC. An ASCII source stays an 8-bit JSC string,
      so RSS is 316MB instead of 806MB through an NSString.
    - It serves fs calls under `/$bunfs/root/` (stat, readFile, readdir,
      realpath, open, read-only) from the embedded table.
  - Startup: `--version` takes about 1.6s to compile with the JIT off.
  - Split bundle (opt-in, `tools/ios/claude-flat-split.mjs`):
    `node tools/ios/flatten-claude-bundle.mjs --post --split HOT cli.js out/cli.js`
    (or `--split HOT` on a full flatten; `--bunfs-file` alone moves only the
    assets). Default output is unchanged.
    - `out/cli.bunfs.json`: the 6.4MB asset table. The bundle keeps
      `__ccBunfs = {root, version, get files()}`; the getter reads and parses
      the side file on first `/$bunfs/root` access and caches it.
    - `out/cli.cold.js`: every `__esm` chunk not in HOT (2.1.310: 1189 of
      2536 chunks + 11656 functions, 18.6MB of 56.8MB). Hot keeps a stub per chunk
      (`__esm({"path"(){return __ccLC("id"),__ccB_chunk_id()}})`) and a `var`
      for every moved name. The first stub call reads the cold file
      (`host.readFileAscii`, 8-bit) and evaluates it once with a strict direct
      eval inside the bundle's scope: bodies become `__ccB_*=function(){...}`,
      functions `f=function f(){...}`. A cold function named by any hot code
      stays hot (scope-aware fixpoint; 1 for 2.1.310); `__export` getters of a
      cold chunk count only if hot code reads its exports object without the
      `(init_chunk_X(), chunk_X_exports)` guard (none do).
    - The hot file (32.1MB) stays flat 2, so it is still memory-mapped.
    - HOT: chunk names, or profile JSONs (`CLAUDE_HOST_PROFILE`) whose `esm`
      list comes from a `--trace` bundle run to the prompt, or whose
      `coldInits` lists the cold stubs a split bundle ran. Profile both the
      start and a short idle after `❯` (2.1.310 cold-loads 12 more chunks
      there), else the load lands under the user's first keys.
    - Mac host, JIT off, to `❯` (6 interleaved runs, median; a loaded Mac):
      flat 2 2163ms / JSC evaluate 864ms / 266MB, + bunfs file 1955ms /
      821ms / 272MB, + split 1741ms / 559ms / 243MB. The cold load moves to
      the first prompt or the first cold UI (`/help`): read 50-100ms + eval
      370-530ms on the Mac.
    - Cold preload (on by default with a split bundle): the bundle calls
      `__ccColdReady(path, evaluate)` at its top level; 50ms after the first
      `❯` reaches stdout, `bootstrap.js` reads `cli.cold.js` off the loop
      thread (`host.readFileAsciiAsync`) and evaluates it one ~512KB part
      per loop turn (`//@berrry-cold-part` lines, 32 parts for 2.1.310), so a
      key typed meanwhile waits for one part at most. A cold init that comes
      first evaluates the remaining parts synchronously.
      `CLAUDE_HOST_COLD_PRELOAD=0` turns it off, `=N` waits N ms. An older
      host ignores both (the call is guarded, the markers are comments).
      Mac, 5 interleaved runs, first-prompt answer on the mock: 1600 -> 1063ms
      and 1384 -> 769ms in two rounds; the idle RSS after `❯` grows by about
      60MB (the cold code it would load at the first prompt anyway).
  - Flattener passes after `--split` (`tools/ios/claude-flat-split.mjs`):
    - Hoist (default on, `--no-hoist`): the function expressions in large
      `__esm` init bodies (2.1.310: 1973 functions, 2.80MB, out of 183
      bodies) move to top-level `__hiN` declarations, so JSC does not
      re-lex them when the init runs. The output stays flat 2, wrapped.
    - `--stubs MANIFEST` (opt-in): applies a lazy-chunk stub manifest
      (2.1.310: 269/269 items, 20747 edits). It is refused when the manifest
      version differs from the bundle's.
    - `--program` (opt-in): drops the CommonJS wrapper. Line 1 ends in
      ` program`; `bootstrap.js` sets `exports/require/module/__filename/
      __dirname` as globals and `host.compileFile(path, true)` runs the file
      as a program, parsing the body once. It is refused when a top-level name
      would shadow a global or the top level uses `this`/`arguments`. It
      needs a host with this change: an older one fails on such a file.
    - `--bench-drop-plugins all|NAME,...|time`: BENCH ONLY, never shipped.
      It drops the built-in `cc-plugin-*` registrations (line 1 gets
      ` bench-only`); `time` drops none and writes the load ms per plugin
      to stderr.
    - Mac, JIT off, to `❯`, median of 5 interleaved runs (load average
      8-16, so about +-300ms noise). Each cell is ms to `❯` / first-prompt
      answer ms / RSS at `❯`:
      | variant | round 1 | round 2 |
      | --- | --- | --- |
      | flat 2 | 4566 / 859 / 234MB | |
      | split | 3113 / 1384 / 235MB | |
      | + fs cache | 2422 / 1068 / 239MB | 2512 / 1220 / 236MB |
      | + preload | 2482 / 769 / 241MB | |
      | + hoist, no preload | | 2568 / 1600 / 205MB |
      | + hoist | 2594 / 680 / 242MB | 2440 / 1063 / 215MB |
      | + stubs | | 2773 / 759 / 232MB |
      | + program | 2345 / 655 / 249MB | 2688 / 913 / 210MB |
      | + program + stubs | 1889 / 956 / 246MB | |
      | + program, no plugins | | 2933 / 816 / 236MB |
      - Neither stubs nor program beat the noise, so both stay opt-in.
      - Plugin load (`time`, 3 runs) is 15-25ms for all 12 together:
        claude-test 5-10ms, you-should-know 2.5-3ms, diff 1-3ms, and under
        3ms each for the rest.
      - iPad Air 5 (iOS 27.2.1), 2026-12-01: `ClaudeCommandTests/
        testClaudeTuiStartupBench`, 5 interleaved runs after a warm-up, median.
        Mock on the Mac's LAN IP, fake key. Cells are ms to `❯` / first-prompt
        ms (Enter to the mock's `ok` on screen) / RSS growth over the start.
        RSS is the whole app's, so only the growth means anything.
        | variant | iPad |
        | --- | --- |
        | flat 2 | 1260 / 434 / 38MB |
        | + bunfs file | 1283 / 422 / 42MB |
        | + split | 1083 / 667 / 37MB |
        | + preload | 1077 / 411 / 19MB |
        | + hoist | 1083 / 422 / 19MB |
        | + program | 1044 / 412 / 19MB |
        | + program + stubs | 1038 / 389 / 37MB |
        | default flatten (flat 2 + hoist, no split) vs flat 2 | 1348 / 455 vs 1350 / 444 |
        | WARM=2, flat 2 / + hoist (prewarm waited 824 / 602) | 570 / 425 vs 667 / 413 |
        - Env variants, split / hoist (preload on):
          base 1076 / 660 and 1077 / 422; `CLAUDE_HOST_FS_CACHE_MS=0`
          1077 / 635 and 1067 / 414; `CLAUDE_HOST_COLD_PRELOAD=0`
          1081 / 689 and 1074 / 655; `CLAUDE_CODE_ENTRYPOINT=local-agent`
          1042 / 658 and 1041 / 422.
        - On the iPad, the split saves about 180ms to `❯`. The preload gives
          back the 230-250ms that the split moves to the first prompt. The
          fs cache, hoist, program and stubs are each within about 40ms,
          which is within noise.
        - Yolo (`--dangerously-skip-permissions`) loads the cold file before
          `❯`, so a split loses its lead: flat 2 1293 / 423 vs hoist
          1380 / 412. HOT lacks that path; profile a yolo start into it.
        - Full `ClaudeCommandTests` on the default flatten:
          `Documents/claude/cli.js` passed 11, skipped 2 (the live Bash tool
          needs a real key; the builtins script needs the Mac path).
        - The bench now takes `TEST_RUNNER_BERRRY_CLAUDE_BENCH_ASK=1` to time
          the first prompt. Variants are cleared with `unsetenv`, since the
          terminal has no `unset`: before this, a variant's variable stayed
          set for every later run. The seed trusts `/tmp/claude-tui-bench/work`,
          the cwd Claude sees; without it, the trust dialog's own `❯` passed
          for the prompt. A dialog on screen at `❯` now fails the run.
      - The functional checks passed on hoist, program and stubs: `--version`,
        start to `❯`, a mock round trip, `/help`, `-p hi`, `--resume`, and the
        Read/Edit/Bash round trip, with and without
        `--dangerously-skip-permissions`.
  - Startup fs cache (`js/node.js`): for 4s after start
    (`CLAUDE_HOST_FS_CACHE_MS`, 0 = off), and only until the first stdin
    byte, `stat`/`lstat`, `realpath`, `readdir` and UTF-8 `readFile` of
    absolute paths are memoized, ENOENT included. Any write, mkdir, unlink,
    rename, symlink, chmod, utimes or truncate clears the whole cache, as
    does an open for writing or a spawn. While a child runs, nothing is
    cached. Without the cache, startup on the split bundle makes 779 stats
    (247 unique), 84 readFiles (62 unique) and 56 readdirs (12 unique).
    `normalizeString` results are memoized (4096 entries, then reset). The
    `$bunfs` wrapper skips any path whose second character is not `$`.
- Upload to the iPad: the script prints this command, and `--upload` runs it:
  `ios-deploy --id $IPAD_UDID --no-wifi --bundle_id
  com.berrry.os --upload build/claude-ios/<version>/cli.js --to
  Documents/claude/cli.js`.
- Installing `cli.js`: it is not redistributable and is never committed or
  bundled.
  - Copy it to `Documents/claude/cli.js`, or set `BERRRY_CLAUDE_CLI`.
  - If the file is missing, `claude` exits 127 and says where to put it.
- Host layer: `hosts/ios/ClaudeHost/`.
  - The Node builtins live in `js/node.js`; MIT polyfills are under
    `vendor/`.
  - `tools/ios/stage-claude-host.sh` stages them with the `agents/claude-node`
    Bun shim into the app's `claude-host` resource folder.
  - The command is `CommandClaude.m`.
  - Everything is behind `BERRRY_CLAUDE_HOST=1` (set in `project.yml`), so a
    limited build can drop it by turning that flag off.
  - The Mac harness is `tools/ios/build-claude-host-mac.sh`.
- Platform choices:
  - HTTP goes through `fetch` (NSURLSession). Node's `http`/`https`
    `request`/`get` run on top of it (2026-10-26), so axios's http adapter
    works. Claude forces that adapter for policy limits, and sometimes for
    remote/bootstrap settings and telemetry. Before, those requests failed
    with "adapter http is not supported by the environment", because
    `process` was tagged `Object` to keep axios on fetch. It is tagged
    `process` now, as in Node, and every axios request takes the http
    adapter. What the client does:
    - `ClientRequest` emits 'socket' and then 'response' or 'error'.
      `IncomingMessage` streams the body with backpressure, has lowercase
      headers and keeps `set-cookie` as an array.
      NSHTTPURLResponse joins repeated Set-Cookie headers, and `web.js`
      splits them again.
    - Redirects are not followed: a 3xx comes back as is, as in Node.
      follow-redirects, bundled with axios, follows them.
    - `setTimeout` is an idle timer that only emits 'timeout'.
      `abort()`, `destroy()` and an AbortSignal cancel the transfer, and the
      errors are Node's (ECONNRESET "socket hang up", AbortError,
      ECONNREFUSED). 'close' comes last.
    - The body is sent when the request ends. NSURLSession picks
      Accept-Encoding and decodes the body, so no Content-Encoding reaches
      axios. `statusMessage` is the standard phrase, since NSURLSession does
      not expose the server's. `socketPath` fails with ENOTSUP.
  - Children use `berrry_process_*`, so `git` and `sh` go through ios_system.
  - `process.platform` is `linux`, so the keychain is never used.
  - TLS trust is NSURLSession's system store. 2.1.310 refuses to start when
    `tls.rootCertificates` is empty ("No certificate authority to trust"). In
    the host that showed up as a silent exit 0. `node.js` therefore exposes
    one placeholder PEM that says where trust really comes from. It is not a
    certificate: `X509Certificate` rejects it, and the debug log says "CA
    certs: A bundled root does not parse". That line is expected and
    harmless.
- Account login (`claude auth login`, Claude subscription OAuth):
  - `ClaudeHost.m` has a loopback-only TCP listener: `tcpListen`, `tcpWrite`,
    `tcpShutdown` and `tcpClose`, with an accept/read thread per socket.
    Binding 0.0.0.0 or any other address fails with `EADDRNOTAVAIL`.
  - On top of that listener, `node.js` provides `net.Server`/`net.Socket` and
    a minimal `http.createServer`: one request per connection, `Connection:
    close`. Outbound TCP `net.connect` is still `ENOTSUP`, and so is
    `https.createServer`.
  - Unix-domain sockets (2026-10-26): `unixListen`/`unixConnect` in
    `ClaudeHost.m` back `net.Server.listen(path)` / `listen({path})` and
    `net.connect(path)` / `connect({path})`. `address()` is the path,
    `close()` unlinks it, and accepted sockets have no address, as in Node.
    A peer's EOF only ends its half, so an `allowHalfOpen` server can still
    reply (TCP sockets too: the reader thread keeps the fd until JS closes
    it). Claude Code's uds-messaging inbox now starts ("[uds-messaging]
    Listening: $TMPDIR/cc-socks/<pid>.sock" instead of "listen ENOTSUP"),
    and a line injected with `nc -U` is routed to the session queue (checked
    by hand on the Mac host). Its path must fit in 103 bytes. An app's
    `/private/var/mobile/.../tmp` is 108 with the socket name, and Claude's
    fallback `/tmp/cc-socks-<uid>` is not writable on iOS, so `node.js`
    sets `XDG_RUNTIME_DIR` to the same directory through the `/var` symlink
    when that fits and the user set neither it nor `CLAUDE_CODE_TMPDIR`. The
    simulator's container path is too long either way and uses the
    fallback, which the Mac's `/tmp` allows. `http.request({socketPath})`
    is still ENOTSUP.
  - Flow: claude starts its localhost callback listener and prints "If the
    browser didn't open, visit: https://claude.com/cai/oauth/authorize?...",
    then "Paste code here if prompted >". The terminal's canonical line mode
    feeds the pasted `code#state` to its readline. The redirect is
    `platform.claude.com/oauth/code/callback`, which shows the code to copy.
  - Nothing is opened automatically: there is no `BROWSER` and no `DISPLAY`
    (and no `xdg-open` command on iOS). The terminal widget spots the auth
    URL on screen and shows it in an Open / Dismiss banner under the header;
    any http(s) link in the output can also be tapped into that banner. Only
    the tap on Open hands it to `env.openUrl` (every host, Android too).
  - Credentials go to `$HOME/.claude/.credentials.json` (mode 0600), or to
    `$CLAUDE_CONFIG_DIR`. `claude -p` reads them and refreshes them through
    `fetch`.
  - Mac harness regression: `bash tools/ios/test-claude-host-mac.sh`, 22/22 on
    2.1.310 (2026-10-26, `build/claude-fix-mac5.log`), covers:
    - `--version` and `auth status`;
    - the loopback http server, and refusal of a non-loopback listen;
    - `auth login`: URL printed, the code read from stdin, and a bogus code
      giving "Login failed: Request failed with status code 400";
    - `-p` with a dummy key giving "Invalid API key";
    - a bogus credentials file picked up by `auth status`
      (`authMethod: claude.ai`), and `-p` reaching the refresh endpoint ("OAuth
      session expired and could not be refreshed");
    - the host-builtins script, a debug log of `-p` showing "Watching for
      changes in setting files", and no unsupported-crypto errors in that
      log;
    - in the same debug log: the ripgrep first-use test PASSED in system
      mode, no "adapter http is not supported", the policy-limits request
      answered "auth 401", the uds-messaging inbox listening with no
      errors, and no "Graceful shutdown failed";
    - self-kill with SIGTERM/SIGKILL exiting 143/137 silently, and the
      forceExit pattern exiting 0 silently.
    `NO_NET=1` skips the network checks.
  - A pasted line must arrive after the prompt. A non-TTY stdin that already
    holds data at startup is consumed by claude as a piped prompt. That is
    what typing in the terminal does anyway, and the test sleeps first.
- Simulator status (iPhone 16 Pro, iOS 18.2): `NativeTests/ClaudeCommandTests`
  4/4 pass. On 2026-10-26, with the flattened 2.1.310 bundle and the auth login
  test, 5/5 passed on a private simulator (`build/ios-claude-auth-tests.log`).
  `auth login` up to the server's 400 took about 11s.
  - `claude --version` and `claude --help` pass both as typed commands and
    through `executeArguments`.
  - `claude -p hi` with a dummy `ANTHROPIC_API_KEY` POSTs to
    `api.anthropic.com/v1/messages`, gets a 401, and prints "Invalid API key"
    (about 5s).
  - Test-host RSS is about 450MB.
  - Bare `claude` runs the Ink TUI. `stdin.isTTY` is true, and
    `setRawMode` sets the job's `rawTerminalInput`: TerminalSession then
    passes keys through unedited, Ctrl-C included. A terminal resize emits
    'resize' on stdout/stderr and `SIGWINCH`. TERM is xterm-256color.
    `testBareClaudeRunsInteractiveOnboarding` covers the theme picker,
    arrows, resize, Esc, Enter to the login method and Claude's own double
    Ctrl-C. On exit Claude leaves the cursor parked in its last frame, as
    the real CLI does on a Mac tty.
- Node builtins added for Claude Code (2026-10-26):
  - `fs.watch`, `fs.watchFile`/`unwatchFile` and `fs.promises.watch` now work.
    Claude uses them for the settings files, the `.claude` directory
    appearing, git HEAD, `~/.claude.json`, skills (chokidar), task lists and
    the write observer. Before, they were silent no-ops, so settings edits
    went unseen.
    - Natively, `host.watchStart`/`watchClose` in `ClaudeHost.m` open kqueue
      vnode sources (`O_EVTONLY`).
    - `node.js` builds Node's semantics on top of them. A file gets
      'change'/'rename'. A directory gets 'rename' for entries created,
      removed or replaced, found by a coalesced rescan. It also gets 'change'
      for in-place child writes, which kqueue does not report on the
      directory, so every regular child file has its own vnode watch.
    - Also supported: `recursive`, `persistent: false`, `signal`,
      `encoding: 'buffer'`, `close`/'close', `ref`/`unref` and ENOENT.
    - The budget is 256 file and 512 directory watches, with at most 64
      watched files per directory. `/$bunfs/` paths get an inert watcher.
    - `watchFile` polls `stat`, like Node.
    - Unlike Node, no watcher keeps the process alive, persistent or not
      (`WATCH_KEEPALIVE` in `node.js`). Claude ends some paths by letting the
      loop run dry. With a double Ctrl-C during onboarding, its persistent
      chokidar keybindings poll would otherwise keep `claude` running after
      the user quit.
  - Crypto in `js/crypto.js` (loaded on first `require('crypto')` or the first
    `subtle` call beyond digest):
    - AES-128/192/256 in ECB, CBC, CTR and GCM, through `createCipheriv`.
      CommonCrypto does the AES. GCM's GHASH is ours, because CommonCrypto
      has no public GCM.
    - `KeyObject`, `createSecretKey`, `createPrivateKey` and
      `createPublicKey`, for RSA and EC P-256/384/521 keys in PEM/DER
      (pkcs8, spki, pkcs1, sec1, certificate) or JWK.
    - `createSign`/`createVerify` and `crypto.sign`/`verify` with
      PKCS#1 v1.5 and PSS. ECDSA signatures can be DER or `ieee-p1363`. These
      run on Security.framework `SecKey`.
    - `generateKeyPair(Sync)` for rsa (exponent 65537) and ec, and
      `generateKey(Sync)`.
    - `publicEncrypt`/`privateDecrypt` (OAEP, PKCS#1), `pbkdf2` (CommonCrypto)
      and `hkdf`.
    - `X509Certificate`: subject, issuer, validity, fingerprints, serial,
      SAN, `ca`, `checkHost`/`checkIP`/`checkEmail`, `checkIssued`,
      `checkPrivateKey`, `verify` and `publicKey`.
    - WebCrypto `subtle`:
      - import/export (raw, jwk, spki, pkcs8);
      - generateKey;
      - HMAC, RSASSA, RSA-PSS and ECDSA signatures;
      - AES-GCM/CBC/CTR and RSA-OAEP;
      - ECDH, HKDF and PBKDF2 derivation;
      - wrapKey/unwrapKey through encrypt/decrypt;
      - a `CryptoKey` global.
    - Claude's users of these include:
      - the MCP discovery cache seal (aes-256-gcm);
      - JWT/Vertex signing;
      - the remote device key (EC P-256, p1363);
      - JWKS and x5c checks;
      - CA certificate filtering;
      - mTLS key checks;
      - remote/bridge sealed channels (ECDH + AES-GCM).
  - Fixed a pre-existing bug in `bytesOf`/`mutableBytesOf`.
    `JSObjectGetTypedArrayBytesPtr` returns the start of the backing
    ArrayBuffer, so a `Buffer.subarray()` view handed to any native call
    (`fs.writeSync`, hashes, sockets) used the wrong bytes. They now add the
    view's byte offset.
  - Regression: `tools/ios/claude-host-builtins-test.js` is a plain script.
    It also runs under real node: 29/29 there, 33/33 on the host (the
    extra four are host-only Bun.spawn and argv0 checks).
    - It is run by `test-claude-host-mac.sh` and by
      `ClaudeCommandTests/testHostBuiltinsScript` through
      `BERRRY_CLAUDE_CLI`.
    - It checks the NIST/RFC vectors (GCM, CBC, CTR, PBKDF2, HKDF) and
      signatures that must match openssl's byte for byte.
    - It checks fs.watch and watchFile events.
    - It exits with a `persistent: false` watcher still open.
    - Results on 2026-10-26:
      - Mac harness: 12/12.
      - Private iPhone 16 simulator (iOS 18.2): `ClaudeCommandTests` 7/7,
        onboarding included (`build/ios-claude-builtins-tests.log`).
    - After the ripgrep, http, exit and Unix-socket fixes (2026-10-26):
      Mac harness 22/22. On a private iPhone 16 Pro simulator (iOS 18.2),
      `ClaudeCommandTests` 8/8 and `RipgrepCommandTests` 6/6
      (`build/claude-fix-sim-tests3.log`).
      - `testClaudePrintDebugLogIsClean` runs `claude -p hi --debug-file`
        with a dummy key and checks the log: ripgrep first-use PASSED, no
        axios adapter error, policy limits "auth 401", uds-messaging
        listening, no ENOTSUP, no EADDRINUSE, no "Graceful shutdown failed".
      - In-app runs share the test host's pid, so Claude's inbox is the
        same `<pid>.sock` every run. `ClaudeHost.m` unlinks the Unix
        sockets a run left bound when it ends, so the next run binds without
        an EADDRINUSE.
      - Flake seen: 3 of about 40 suite runs hung `testHostBuiltinsScript`
        in its first `Bun.spawn(['echo'])` (`stdout.text()` plus `exited`)
        until the 180s limit (`build/claude-fix-sim-tests2.log`). It did not
        reproduce in the 26 runs after that, with or without tracing, so the
        cause (child-stream EOF or exit not delivered) is not found.
- Not done yet:
  - A real `claude auth login` on the iPad with a Claude account. Everything
    up to the token exchange is verified on the Mac and in the simulator.
  - Not implemented, and not needed for normal use (checked against the
    2.1.310 bundle):
    - `worker_threads` and a global `Worker`. The only real user is the
      plugin function-hooks worker, which runs one ESM worker per plugin that
      ships a hooks module. It needs separate JS threads and the bundle's
      chunk imports, so plugin function hooks do not run. fflate only probes
      for it, and its async zip paths are not in the bundle. The checkout-hook
      TTY writer catches the failure and falls back. node-forge needs
      `Worker` to stay undefined, so that it uses its pure-JS path.
    - WebAssembly. JSContext has none, even with the JIT on. `bun-extra.js`
      installs a stub that throws a clear error. The only use is Long.js,
      which tries `new WebAssembly.Instance` and falls back to JS. Tree-sitter
      and yoga are not wasm in this bundle.
    - Ed25519/X25519, DSA, DH/`createECDH`, `scrypt`, encrypted PEM keys,
      AES-KW and RSA-OAEP labels. The bundle does not use them.
  - Exit and self-signals (fixed 2026-10-26). Claude's `forceExit` ends
    shutdown with `try { process.exit(c) } catch { process.kill(process.pid,
    'SIGKILL') } throw Error('unreachable')`. `process.exit` unwinds with a
    `ProcessExit` marker, so the catch ran, the old `process.kill` only
    emitted 'SIGKILL', and the debug log got "Graceful shutdown failed:
    Error: unreachable". Now:
    - `process.kill(process.pid, sig)` acts like the signal arriving. A
      signal with listeners reaches them asynchronously. SIGKILL, and any
      unhandled signal whose default action terminates, ends the process
      with 128+n (SIGTERM 143, SIGKILL 137) and no 'exit' event, as in Node.
      SIGCHLD, SIGCONT, SIGWINCH and SIGURG are ignored, signal 0 is a probe,
      and other pids give ESRCH.
    - After `process.exit` the first status stands. The `ProcessExit`
      marker refuses to become a string (`toString`/`Symbol.toPrimitive`
      rethrow it), so a catch-all that logs `${err}` unwinds instead of
      logging. The native exception handler ignores the marker.
    - Checks: the Mac harness runs a self-kill script (143/137, no output)
      and the forceExit pattern (exit 0, no output), and asserts that the
      `-p` debug log has no "Graceful shutdown failed".
  - Unhandled rejections are reported through the private
    `JSGlobalContextSetUnhandledRejectionCallback`, looked up with `dlsym`.
- Tests: `-only-testing:BerrryNativeTests/ClaudeCommandTests`.
  - It copies `cli.js` from `$BERRRY_CLAUDE_TEST_CLI` (default: the newest
    `build/claude-ios/<version>/cli.js`, else the dev checkout's
    `agents/claude-node/cli.js`) into the simulator app's Documents.
  - `testClaudeAuthLoginThroughTerminal` (flat bundles only, needs network)
    types `claude auth status` and then `claude auth login`. It waits for the
    paste prompt, types a bogus code and expects "Login failed: ... status
    code 4xx". It then writes a credentials file and expects `auth status` to
    report `claude.ai`.
  - `xcodebuild test` does not restage `build/ios-resources/claude-host`, so
    copy `hosts/ios/ClaudeHost/js/*` over it first.
  - It is skipped when no bundle is found. On hardware the Mac path does not
    exist, so upload the bundle first:
    `ios-deploy --id <udid> --no-wifi --bundle_id com.berrry.os --upload
    agents/claude-node/cli.js --to Documents/claude/cli.js`. With that, 4/4 pass
    on the iPad Air 5 (iOS 16.5.1) in about 9s
    (`build/ios-claude-ipad-tests.log`).

**iOS 16 JavaScriptCore (2026-10-26).** The first iPad run of 2.1.310 died at
startup with `Promise.withResolvers is not a function`: iPadOS 16.5's JSC
(Safari 16.x) predates it (iOS 17.4), and the simulator runs iOS 18.2, so only
hardware showed it. `ClaudeHost/js/es-compat.js`, loaded first by
`bootstrap.js`, adds guarded copies of the ES2023-2025 library built-ins that
iOS 16 lacks: `Promise.withResolvers`/`try`, `Object.groupBy`/`Map.groupBy`,
the Set methods, iterator helpers and `Iterator.from`, `ArrayBuffer.transfer`,
`RegExp.escape`, change-by-copy arrays, `Array.fromAsync`, well-formed
strings. Newer iOS keeps its native versions. The other newer built-ins the
bundle names (`Error.captureStackTrace`, `Uint8Array.fromBase64`,
`Float16Array`, `SuppressedError`) are already feature-tested in the bundle.
Syntax cannot be polyfilled; a future bundle that needs newer syntax fails at
compile. After the fix, on the iPad Air 5 (iOS 16.5.1): ClaudeCommandTests
5/5, CodexCommandTests 7/7 (device auth with the network opt-in), BerrryFx
17 pass + 1 opt-in skip (`build/ipad-2026-10-26/`).

#### Bash tool on just-bash (2026-11-12)

Claude Code's Bash tool runs on just-bash (vercel-labs, Apache-2.0), in the
host's JS context. There is no process to spawn.
- `tools/just-bash/build.sh` builds `build/jb.cjs` from a pinned commit plus
  `just-bash-host.patch`. `jb-shell.js` is the glue between the host and the
  shell. It answers `bash --version`, maps `-c SCRIPT NAME ARGS` to `$0`/`$@`,
  and runs `tail -f` as a JS follower that can be killed.
- `bin/bash` is the same shell for the desktop:
  `CLAUDE_CODE_SHELL=$PWD/tools/just-bash/bin/bash claude`.
- Upstream tests: `sh tools/just-bash/test.sh` runs upstream's CI suites
  (`test:unit`, `test:comparison`, `test:wasm`, `test:dist`) on the patched
  tree. A plain clone gives a Git LFS pointer instead of `python.wasm`, and
  pnpm skips the native tar addons, so the script fetches and builds both.
  On 2026-11-12 all four suites passed (15388 + 1059 + 754 + 17 tests).
- iPad tests: `WasiCommandTests/testClaudeHostBashToolRunsJustBash` runs the
  shell checks. `ClaudeCommandTests/testClaudeLiveBashToolRunsOnJustBash` is
  opt-in (`TEST_RUNNER_BERRRY_CLAUDE_LIVE=1`) and uses the logged-in account.

#### Terminal shell on just-bash (2026-11-30; the default since 2026-12-29)

`BERRRY_TERMINAL_SHELL=just-bash|legacy` picks what runs a line typed into
the terminal and Codex's `sh -c`. Since 2026-12-29 just-bash is the default
in every build that compiles `BERRRY_CLAUDE_HOST` and bundles
`claude-host/just-bash/jb-terminal.js`; `legacy` (the hand-written parsers in
`CommandMixed.m`/`CommandCodex.m`, which fail on `VAR=x claude`, `$(...)`,
`if`, functions and scripts) is the opt-out. A build without the Claude host
has only `legacy`. The variable is read from the session's environment
first, then the app's (tests: `TEST_RUNNER_BERRRY_TERMINAL_SHELL`). The
shared shell is prewarmed when a terminal opens, so every terminal now pays
for it (see the memory numbers below).

Routing rule (`BerrryShellLineWantsTerminal`, `CommandShell.m`): a typed
line skips just-bash and takes TerminalSession's native path when it is one
terminal program and nothing for a shell to do:
- the first word is `claude`, `codex`, `fx` or `js` (TerminalSession's own
  starters: the warm Claude context, fx screen mode and raw keys), or
  `node`, `agy`, `linux`, `ssh`, `less`, `more`, `vim`, `vi`, `nano` or `top`
  when that name is a registered command;
- and the line has no unquoted `` | & ; < > ( ) $ ` * ? [ ] { } `` or
  backslash, no `$`, backtick or backslash inside double quotes, no word
  starting with `~` or `#`, no `VAR=value` prefix and no unclosed quote.
  Single-quoted text is literal (`claude 'fix $x'` routes).

Everything else (`claude "$(cat prompt)"`, `FOO=1 codex`, `cd x && claude`,
`claude | tee log`) runs in just-bash, whose own terminal handoff (below)
still gives a lone foreground program the TTY. Codex's `sh -c` never routes:
it is non-interactive.

Native commands by name: both just-bash shells (the terminal's and Claude's
Bash tool) find host programs through `BerrryCommandStubDirectory()`, one
empty stub per registered ios_system command. Since 2026-12-29 it also
stubs each `<name>.wasm` in `Documents/bin` (`pkg install`) and the bundled
`wasi-bin`, so `jaq`, `sd`, `hexyl` and pkg-installed tools run by name from
scripts and pipelines too; the stub maps back to the bare name and
ios_system resolves it to its `.wasm` (`berrry_wasi_resolve`). An ssh/scp
command registered later gets its stub the same way, on the next line.

Re-measured 2026-12-29 on the Mac host (`build/claude-host-mac`, JIT off,
`--node jb-terminal.js`, open + three lines): peak RSS 90 to 105 MB over 4
runs, against 16 MB for the bare host with an idle script. Same figure as
the 105 MB measured before the design. Times from that run are not
comparable: an Xcode build was using the CPU.

Measured on the Mac host (`build/claude-host-mac`) before the design:
- `jb.cjs` is 6,761,083 bytes and 168,893 lines (6,762,787 bytes with this
  patch).
- A fresh JS context plus `echo ok`: 360 ms median of 8 warm, 670 ms cold
  (30 ms host bootstrap, 248 ms to load `jb.cjs`, 75 ms for the first exec).
  Later execs in the same context take 0.6 ms. Each context costs about
  105 MB of RSS (13 MB bare host, 118 MB with `jb.cjs`).
- just-bash cannot give a child a TTY. stdin is a captured string, and there
  is no raw mode, size or process group. Ctrl-C is an `AbortSignal`, and `&`
  runs on a copy of the state.

The design follows from those numbers:
- One shared JS context (a node-mode `BerrryClaudeHost` running
  `tools/just-bash/jb-terminal.js` on its own 8 MiB thread) serves every
  tab. It is prewarmed when a terminal opens.
- Each tab has one persistent `Bash`. The patch's `persistState` exec option
  carries variables, exports, cwd, functions, options and jobs from one
  line to the next.
- Native code and JS talk in JSON lines: control on the host's stdin
  (`open`, `run`, `cancel`, `close`), replies on its stdout (`ready`,
  `done` with status, cwd and exported env). Command output goes straight
  to the line job's descriptors (`fs.writeSync`).
- A typed line is one concurrent embedded `BerrryCommandJob`
  (`CommandShell.m`). `TerminalSession` keeps its line editing, history,
  prompt and `[exit N]`, and adopts the cwd and env from `done`.
- Host programs: `hostPath` (patch) resolves every registered native
  command, plus `claude`, `codex` and `fx` from a second stub directory, by
  name, whatever PATH holds. Names that run other commands, or that are
  cheap in JS (`bash sh env xargs timeout time nohup nice which find sleep
  yes seq true false echo printf test [ pwd command type exec`), stay in
  just-bash. `setenv` and `unsetenv` are shell functions.
- The terminal handoff: a foreground command whose output streams and whose
  stdin is not redirected, piped or a group's gets `terminal: true`
  (patch). `jb-terminal.js` then adds `BERRRY_SHELL_TTY=1` to its spawn
  env. `CommandShell.m`'s process API strips the marker and starts the
  real starter (`BerrryStart{Claude,Codex,FxTerminal,JS}CommandWithSize`
  or `startArguments`). A relay thread moves bytes between the child job
  and the line job's descriptors. The child's `rawTerminalInput` mirrors
  onto the line job (fx full-screen arguments force raw). Resize goes
  line → child. Ctrl-C cancels the child and sends `cancel` to the shell.
  Other children are adopted normally (`BerrryProcessAdoptJob`) with the
  line's terminal size.
- A pipeline's first stage reads the terminal (`cat | js ...`): when it has
  no `<`, the patch sets `terminalInput` and `jb-terminal.js` marks stage 0
  with `BERRRY_SHELL_STDIN=1`. `CommandShell.m` relays the line's input into
  the adopted child's stdin and gives the shell `/dev/null`. The child job's
  `keepsTerminalInput` keeps `isatty(0)` true (`BerrryCommandStreamIsTerminal`),
  so `rg -l x | sort` searches files instead of waiting on stdin.
- `<` from a FIFO or socket is refused ("only files and devices can be
  redirected"): on one shared JS thread a blocking read would freeze every
  tab. `cd` stats only the final directory unless the path has `..`, because
  iOS hides `/home` but not `/home/berrry`.
- Ctrl-C in a loop of builtins: `yieldToHost` (patch) lets the event loop
  run at least every 20 ms, so the `cancel` message gets through. Without
  it, a `while :` loop starves timers and stdin. A shell that has not
  answered a cancel within 5 s is abandoned, and the next line starts a
  new one.
- Codex `sh -c` runs in a one-line, non-interactive tab
  (`BerrryStartJustBashScript`).
- Tests: `ShellTerminalTests` (forces the switch on). It covers shell
  features across lines, a foreground program owning the terminal, Ctrl-C
  on a busy program and on a builtin loop, background jobs, Codex's
  `sh -c`, and a startup bench (`SHELLBENCH` in the log).
- Not done: background-job output while no line runs is buffered (1024
  chunks) until the next line. Job control (`fg`, `bg`, Ctrl-Z) does not
  exist. A builtin that reads stdin (`read`) sees no terminal input.
  Interactive programs started inside a compound line (`cd x && vim f`) get
  the TTY only through the handoff; a lone one goes native (routing rule).

#### Developer commands (2026-12-29)

In-process ios_system commands for scripts and agents, all in
`CommandDevTools.m` (registration, checksums) and four C files. Each has
`--help`, documented exit codes and works in pipes. File paths go through
the virtual-path stand-ins (`berrry_vfs_redirect.h`), so `/Documents/...`
and `/home/berrry/...` work. Ctrl-C stops each one (status 130).

| Command | Flags | Notes |
| --- | --- | --- |
| `sha1sum` `sha224sum` `sha256sum` `sha384sum` `sha512sum` `md5sum` | `-c/--check`, `--quiet`, `--status`, `--strict`/`-w`, `-b`, `-t` | CommonCrypto. `-c` reads GNU (`HASH  NAME`) and BSD (`SHA256 (NAME) = HASH`) lines; exit 1 on a mismatch or unreadable file |
| `shasum` | `-a 1/224/256/384/512`, same `-c` flags | `-c` without `-a` picks the algorithm from the hash length |
| `sqlite3` | `-json -csv -tabs -line -list -column -table/-box -markdown -header -noheader -separator -newline -nullvalue -cmd -init -bail -readonly -echo -batch -interactive -version` | `CommandSqlite.c`, a compact shell over the SDK's libsqlite3 (not SQLite's `shell.c`: its 30k lines, globals and newer-API calls do not fit an in-process command on iOS 16). `sqlite3 DB "SQL" ...`, or SQL/dot commands on stdin. Dot commands: `.tables .schema .indexes .dump .import FILE TABLE .read .mode .headers .separator .nullvalue .output/.once .open .databases .print .show .bail .echo .timeout .quit`. Exit 1 on an error |
| `patch` | `-pN -R --dry-run/-C/--check -N -s -d DIR -i PATCH -o OUT` | `CommandPatch.c`: unified diffs, git headers (new/deleted files, `\ No newline`), offsets and fuzz up to 2, already-applied detection, `FILE.rej` on failure. No renames or binary patches. Exit 0/1/2 like GNU patch |
| `git apply FILE` | none | lg2's own `apply` (libgit2 `git_apply`), unchanged |
| `unzip` | `-l -v -Z -t -p -q -o -n -j -d DIR -x PATTERN` | `CommandZip.c` over zlib: stored + deflate, Zip64 reading, CRC check. Refuses `..` and absolute names; symlinks only to safe relative targets; encrypted entries refused. Without `-o`/`-n` an existing file is skipped (exit 1) instead of prompting |
| `zip` | `-r -q -j -0..-9 -x PATTERN` | Writes a temp file and renames it; updating an archive keeps its other entries. No Zip64 writing (4 GB, 65,535 entries), no encryption, symlinks followed |
| `nc` | `-l -p PORT -z -w SECS -v -n -u -4 -6` | `CommandNetTools.c`: connect (stdin -> socket -> stdout, stdin EOF half-closes), `-l` serves one TCP connection, `-z HOST P[-P]` port scan (exit 0 if any open). No `-l -u`, no `-e` |
| `ping` | `-c N -i SECS -W MS -t SECS -s BYTES -q -4 -6` | Unprivileged ICMP datagram socket. Defaults to 4 packets (not forever like BSD ping); `-c 0` = until Ctrl-C. Exit 0 any reply, 2 none, 68 unknown host |
| `dig` `nslookup` `host` | `@SERVER -p PORT -t TYPE -x ADDR +short +time=S`; `nslookup -type=T NAME [SERVER]`; `host [-t T] NAME [SERVER]` | Types A AAAA MX TXT CNAME NS SOA PTR SRV CAA HTTPS and `TYPEn`. Without a server the system resolver answers (`DNSServiceQueryRecord`): it cannot tell NXDOMAIN from "no record", and dig prints no header flags. With `@SERVER`, one UDP query (TCP when truncated) and the real status line |

Mac harness: `bash tools/ios/test-devtools-mac.sh` builds the C code with
ASan + UBSan (`-DBERRRY_DEVTOOLS_HARNESS`, a small `devtools-harness`
driver) and checks it against the Mac's own `shasum`, `md5`, `sqlite3`,
`zip`/`unzip`, `nc`, `dig` (`NO_NET=1` skips the off-machine DNS and ping).
2026-12-29: 65 passed, 0 failed.

#### Workdir repo (2026-11-12)

`scripts/ios-setup-device.sh` wraps the steps below (New device checklist).

As on Android, where the terminal starts in the `/sdcard/berry-os` checkout,
the iPad terminal, and the agents it runs, start in `Documents/berry-os` once
that directory is a git checkout.
- Set it up with the opt-in test `Lg2CommandTests/testProvisionWorkdirRepo`,
  run with `TEST_RUNNER_BERRRY_WORKDIR_REPO=<ssh url>`. Optional:
  `TEST_RUNNER_BERRRY_WORKDIR_NAME` and `TEST_RUNNER_BERRRY_WORKDIR_EMAIL`.
- The first run makes `~/.ssh/id_ed25519` on the device and logs its public
  key. Authorize that key on the remote, for example as a deploy key. The
  next run clones. Re-running is harmless.

#### Concurrent agents (2026-11-12)

claude, codex and fx used to share one serial queue, so a `codex` started
while Claude was open in another tab waited with no output, and Ctrl-C
could not end it either: a cancel only took effect once the job reached the
front of the queue.
- `CommandJob.m`: one lock per agent name, taken in the agent's thread. A
  queued run prints `<name>: waiting for the <name> already running in another
  tab (Ctrl-C to give up)`, and Ctrl-C ends it at once. Different agents run
  side by side, so Claude's Bash tool can also start `codex`.
- Codex needs no lock (`startConcurrentEmbeddedArguments`). Several runs live
  in one process as instances (`cli/src/ios_process.c` in the Codex patch):
  - Libc stand-ins are defined hidden, so they bind only inside the framework.
    They route fds 0-2 (`read`/`write`/`poll`/`kevent`/`fcntl`/...), the
    terminal (`isatty`/termios/`TIOCGWINSZ`), env (`getenv`/`setenv`/
    `_NSGetEnviron`) and cwd (per-thread, `pthread_fchdir_np`) to the calling
    thread's run.
  - A `pthread_create` wrapper hands the run on to every thread it starts:
    tokio workers, std threads, the blocking pool.
  - When a run returns, threads it left behind see `/dev/null`, so the host
    can drain the job and finish.
  - Rust state that is one per process becomes one per run
    (`codex_arg0::InstanceLocal`): argv, the TUI's alternate-screen and status
    caches, and the renderer's stdout buffer. std's stdout buffer is shared by
    the whole process and would mix frames between runs.
  - crossterm's event reader and saved raw-mode termios are also once per
    process. `tools/ios/patches/crossterm-ios.patch` on Codex's pinned fork
    (`build/codex-ios-crossterm`, fetched by `fetch-codex.sh`) keeps them per
    run. Without it, the second TUI stalled at "loading", waiting on the first
    run's stdin.
- `CodexCommandTests/testTwoCodexTuisRunConcurrently`: two TUIs draw at once,
  Ctrl-C ends one and the other keeps redrawing.
- Claude runs concurrently too: each run is its own JSContext, and
  `ClaudeHost.m` changes:
  - cwd is per-thread (`pthread_fchdir_np` on the JS thread, reset when the
    run returns) instead of a process `chdir`.
  - Each run gets a virtual `process.pid` (20000+), so `cc-socks/<pid>.sock`
    can't collide.
  - The job that sizes child terminals is `_Thread_local`; it used to be the
    `activeClaudeJob` global.

  Tests: `ClaudeCommandTests/testTwoClaudeHostsRunConcurrently` (cwd stays
  stable, pids differ) and `testTwoClaudeCodeBundlesStartConcurrently`.
- fx (Zig, ~160 globals) runs concurrently through image slots:
  - The app embeds `FxEmbedded` plus copies `FxEmbedded2..4`.
    `build-fx-framework.sh` makes the copies, each with its own install
    name, so dyld loads separate images with separate globals.
  - A run takes a free slot. When all are busy it prints `fx: waiting for one
    of the 4 fx already running in other tabs (Ctrl-C to give up)`.
  - fx resolves host callbacks by name, so the app finds the right run from
    the caller's return address (each slot's `__TEXT` range). A thread-local
    slot is the fallback.
  - The slot count lives in three places and must match: `FX_SLOTS` in
    `CommandFx.m`, `FX_SLOTS` in the build script, and the `project.yml`
    dependencies.
  - Test: `FxProbeTests/testTwoFxAsksRunConcurrently` (two rounds, with the
    gateway holding each reply until both runs arrive).
- Native ios_system commands run side by side too (`CommandJob.m`):
  - Each native job gets its own NSThread and one of 64 ios_system sessions
    (`berrry-command-N`). ios_system keeps `currentSession` and the tool
    globals (`ls`'s flags etc.) per thread already.
  - Environment is per job: `berrry_scoped_environment` (a `__thread` in
    ios_system's `libc_replacement.c`) holds the job's env, getenv/setenv
    use it, and `export` in a job is snapshotted back into `job.environment`.
    A command runs on its own ios_system thread with a copy of that env;
    `export`/`setenv`/`unsetenv` also write the starting thread's copy
    (`berrry_scoped_parent`), the way they wrote `previousPid`'s table.
  - Callbacks find their job through `ios_context()` in a context-to-job
    map (`runningNativeJobs`), not a global "active job".
  - `tools/ios/patches/ios-system-concurrent.patch`: a lock around
    `sessionList`, per-thread `parentSession`, the parent env pointer
    (`libc_replacement.c`), PATH split per lookup, relay
    threads carry the starting thread's context, and getopt state per thread.
    `tools/ios/runtime/berrry_getopt_tls.h` is force-included into every
    command source and maps `optind`/`optarg`/... to the thread's copy, the
    way `errno` works.
  - When all 64 sessions are busy, a job prints `<cmd>: waiting for one of
    the 64 native commands already running to finish (Ctrl-C to give up)`
    after 300 ms; Ctrl-C ends a waiting job at once with exit 130.
  - A HOME the app can't write to becomes the user home, but an explicit
    environment without HOME stays HOME-less (fx strips it on purpose).
  - Tests (`CommandJobTests`): `testNativeCommandsRunSideBySide` (two js
    runs blocked on stdin, an echo still finishes, each run reads its own
    stdin, env and cwd), `testConcurrentNativeToolsKeepTheirOwnOptions`
    (5 rounds of 16 concurrent `ls -1` / `ls -1 -a` / `wc -l` in 4 dirs),
    `testExportAndUnsetenvReachTheJobEnvironment`,
    `testWaitingNativeCommandCancelsAtOnce` (uses the tests-only
    `BerrryCommandJobHoldNativeStarts`).

#### Second `claude -p` hung (2026-11-30)

On the iPad, the first `claude -p` in an app process worked and every later
one hung for good, flat and split bundle alike. The last trace line was the
startup `git ls-files --error-unmatch -- ':(icase).claude/settings.local.json'`
(a `spawnSync` with a 2 s timeout).
- ios_system ran every file command (rg, git, ...) inside
  `NSFileCoordinator coordinateWritingItemAtURL:<process cwd>` for its whole
  run. Every job shares that cwd, so file commands across the app ran one
  at a time. The previous run's background `rg --files --hidden /tmp` never
  stopped and held the coordination; the next `git` queued behind it.
- The host's `spawnSync` then cancelled at its timeout and waited for the
  exit with no limit, on a job that had not even started.
- Fixes:
  - `tools/ios/patches/ios-system-no-file-coordinator.patch` (applied by
    `build-command-frameworks.sh` after the VFS patch): no file coordinator.
  - `ClaudeHost.m` `spawnSync`: the timeout covers streams and exit; after
    cancel it waits 1 s more, then returns node's shape (`status: null`,
    `signal: 'SIGTERM'`, `error.code: 'ETIMEDOUT'`, in `node.js`) and the
    job is reaped in the background.
  - When Claude exits, its children are cancelled with 1 s to stop;
    `CLAUDE_HOST_TRACE=1` prints `[claude-host] child still running 1 s
    after cancel: <argv>` for any that don't.
  - `bun-extra.js` answers that startup `ls-files` check itself (status 1,
    git's "did not match" text) when the directory has no
    `.claude/settings.local.json`, so git doesn't run at all.
- iPad (2026-11-30), one app process: 10 `-p` in a row pass, flat
  2823 ms and split 2776 ms median (n=5 each); before, run 2 onward hung
  180 s. Benches: `ClaudeCommandTests/testClaudeStartupBench` (`--version`,
  `-p`) and `testClaudeTuiStartupBench` (bare `claude` to its `❯`, then
  double Ctrl-C), opt-in with `TEST_RUNNER_BERRRY_CLAUDE_BENCH=1`,
  `TEST_RUNNER_BERRRY_CLAUDE_BENCH_URL=<mock>`; they time
  `Documents/claude/cli.js` and `Documents/claude/split/core.js` when present.
- Not known: why that `rg` ignored its cancel.

### Apps merged from main, QR Scan on iOS (2026-10-17)

After merging main (inkas, qrscan, einktune, refreshlab, appdrawer, view
slides), `tools/ios/app-sweep.sh build/ios-app-sweep5` opens all 80 apps with
rc=0. The four apps with error lines (calendar, contacts, roadtrip, the dev-only
present_lab) are the same ones as in `build/ios-app-sweep4`. einktune,
refreshlab and appdrawer require `androidJni`, so iOS hides their tiles.
Inkas is plain JS and lays out at 820x1180.

`app.qrscan` was Camera2-over-JNI only, yet iOS advertises `camera`, so its
tile appeared and opened "Scanning needs a camera". It now has an `env.camera`
backend. The host draws the preview into the scan square, and its
AVCaptureMetadataOutput QR detector reports the payload as
`camera.status().qr`. The result and history screens are shared. Share is
hidden without JNI, and Open uses `env.openUrl`.
`SmokeTests.testQRScanUsesNativeCameraDetector` (with
`BERRRY_CAMERA_QR_FIXTURE=1`) passes on the iPad simulator
(`build/ios-qrscan.xcresult`). A live scan on hardware still needs a device.

### Fx file tools on hardware (2026-10-17)

The first physical-iPad Fx run (iPad Air 5, iOS 16.5.1) failed all three
file-mutation tests with `file mutation target resolution failed:
access_denied`, although they pass on the simulator. Fx proves a write target
by opening every directory from `/` down with O_RDONLY. The app sandbox refuses
that open on the container's ancestors (`/private/var/mobile/Containers/...`),
though lookups through them are allowed. On the simulator those ancestors are
ordinary Mac folders. `tools/ios/patches/fx-ios-sandbox-search-open.patch`
retries a denied open search-only (O_SEARCH = O_EXEC | O_DIRECTORY, still
O_NOFOLLOW). The search-only fd is enough for the openat/fstatat walk. With it
the iPad Fx suite passes 17/0/1 (`build/ios-ipad-fx3.xcresult`), and the
simulator stays 17/0/1.

A bare `xcodebuild ... test` does not restage widget JS: the bundle copies
`build/ios-resources/widgets`, which only `scripts/build-ios.sh` refreshes. After
pulling widget changes, run its rsync line (or the whole script) first, or the
test runs against the old widget tree.

The first iPad UI run then killed the app the moment the Agent panel opened Fx
(`testAgentLaunchesBundledFx`, `testBusyAgentLaunchCanRetry`): SIGILL at
FxEmbedded+0x698 on the embedded-agent thread (pulled with `pymobiledevice3
crash pull`). For `aarch64-ios`, zig links the dylib with no signature slot and
no header padding: `__text` starts right after the load commands. Xcode's
codesign inserts a 16-byte LC_CODE_SIGNATURE there, which overwrites the first
instruction with `udf`. The simulator target gets a zig ad-hoc signature slot
that codesign reuses, so it never showed. `fx-embedded-entry.patch` now sets
`headerpad_max_install_names`, and `build-fx-framework.sh` fails when there
are fewer than 16 bytes between the load commands and the first section. Both
tests pass on the iPad.

The rest of the first iPad UI run (23/15/2) failed on system UI language and
hardware differences, not app bugs. The test iPad runs in Ukrainian, so
permission alerts, Files, Control Center and edit-menu labels did not match
English strings. The fix was not just localization: a real camera goes live
instead of showing Retry, an iPad offers a Phone tile through call hand-off, and
the iPad keyboard bar adds a second, hidden Paste. `SmokeTests.swift` now
matches system UI through `labeled(...)`, `allowButton` and `denyButton`
(English + Ukrainian), and dumps the hierarchy when a system element is
missing. The full iPad UI suite is now 38/0/2 (`build/ios-ipad-full.xcresult`).
Do not run the device and simulator suites at the same time: under that load
three simulator tests timed out, and they pass when run alone.

A rerun on 2026-10-18 gave 37/1/2. `testClockNativeAlarms` could not find the
Clock tile while a notification banner covered the launcher, and passed alone
(18.5s). The two skips are the iPhone-only handoff test and Pinyin, which needs
the Chinese keyboard installed. Earlier entries that call terminal, Fx, agent
panel, Notes or keyboard behavior "unverified on the physical iPad" predate
these runs; the native (117/0/6), Fx (17/0/1) and UI suites now exercise them
on the iPad Air 5. Still unverified on hardware: Split View/Stage Manager
resize, live radio streams, lock-screen media controls, physical Command-key
shortcuts and iCloud/external file providers.

### Fx and JS in terminal pipelines (2026-10-17)

`cat notes.txt | fx ask -- 'summarize' | head -n 5` and
`echo x | js -e '...' | cat` now run. `hosts/ios/CommandMixed.m` handles any
pipeline naming `fx` or `js`, typed in the terminal or passed to JS
`execPipeline`. ios_system cannot run these stages itself: its stages share one
serialized command queue, and Fx's own tool commands need that queue.

- Each `fx`/`js` stage runs as its own embedded or isolated job.
  Consecutive native stages are grouped into one ios_system pipeline.
- The mixed job's thread relays stdout between stages with `poll`.
  Stderr is shared, and the status is the last stage's.
- A native group *after* an fx/js stage starts only when everything upstream
  has finished; until then its input is buffered (64 MiB cap, then the
  pipeline fails). Otherwise a waiting `head` would hold the queue while Fx
  needs it for a tool command, and the pipeline would deadlock. As a result
  `fx ask ... | head` delivers output when Fx finishes, not while it streams.
- A stage whose reader has finished is cancelled, the way a closed pipe would
  end it. Ctrl-C cancels every stage. Children follow the terminal's live size.
- Fx stages run non-interactively, so a write that needs approval is refused
  as it is for any automated caller.
- `fx ask` does not add piped stdin to its prompt. That is Fx's own behavior,
  the same as on the other hosts; pipe into `fx` to sequence work, and pass
  content as an argument or a file.

Tests:

- `TerminalSessionTests.testMixedPipelineParsing` covers stage splitting,
  quoted pipes and the rejected forms.
- `testFxAndJSRunInsideTerminalPipelines` runs `fx --version | cat | cat`; a
  JS stage that calls Fx between native stages; last-stage status;
  `execPipeline` with Fx; and Ctrl-C of `cat | fx acp | cat`.
- `FxProbeTests.testFxInsideNativePipelineRunsToolsCancelsAndRecovers` runs
  `echo | fx ask | cat` through the gateway fixture's full read-file and
  native-command loop. It also cancels before headers and mid-stream, then
  recovers.
- Runs: `build/ios-mixed-pipeline-3.xcresult` (120 native tests) and
  `build/ios-mixed-fx-gateway.xcresult` (all Fx probe tests).

### Fx full-screen UI, login and setup (2026-10-17)

Typing `fx` alone in the terminal opens Fx's normal full-screen interface.
`fx login` and `fx setup` run too.
Fx expects a real terminal: it reads termios, asks the kernel for the window
size, and listens for resize and termination signals. iOS gives a
process-hosted library none of that. So the patch
`tools/ios/patches/fx-ios-interactive-terminal.patch` (applied by
`tools/ios/probe-fx-native.sh`) asks the host instead:

- `berrry_fx_terminal_interactive()` and `berrry_fx_terminal_size()` are
  exported by `hosts/ios/CommandFx.m` and found with `dlsym`. They are set only
  while bare `fx`, `fx login` or `fx setup` runs from the human terminal
  (`BerrryFxArgumentsUseTerminal`). API, JS and pipeline callers are refused
  for these forms.
- With the hook set, Fx skips its TTY check, termios save/restore and raw-mode
  switch. The host terminal already delivers raw bytes without echo.
- Fx reads its size from the hook. Resize is polled: a changed host size counts
  as one resize signal, so Fx's own debounce and redraw path runs.
- Fx installs no SIGWINCH/SIGTERM/SIGHUP handlers, never raises SIGTSTP
  (Ctrl-Z suspend is a no-op), and refuses to hand the terminal to an external
  interactive program. The handlers are process-wide, and a re-raised SIGTERM
  would kill the app.
- `fx setup`'s hidden key prompt and `fx login`'s team picker read from the
  host stream rather than fd 0, which inside the app is the app's own stdin.
  They skip termios when the hook is set.
- The host sets `TERM=xterm-256color` for these launches. Bare `fx` gets the
  agent panel's Fx settings, as `ask`/`acp` do.

Terminal side (`TerminalSession.m`): while one of these runs, every input byte
goes through unchanged. Enter stays `\r`, and Ctrl-C and Ctrl-D are ordinary
keys for Fx (in the UI the first Ctrl-C clears the draft and the second quits;
at the setup prompt Ctrl-C cancels). Three Ctrl-C in a row cancel the job
(exit 130). That is the way out of an Fx that is not reading input, such as
`fx login` while it polls for approval.
Output keeps the usual `\n` -> `\r\n` mapping, because Fx leaves output
processing on. The prompt reset after the job leaves the alternate screen and
restores modes, even if Fx exits uncleanly. Fx's capability queries (OSC 11,
CSI 6n/?6n, ?996n) are answered by the display parser where supported, and
otherwise time out on Fx's side.

Storage: on iOS Fx's stored-key backend is its "profile file" under `$HOME`
in the app container, not the Keychain. The agent panel's sheet stores in the
Keychain and passes the key as an environment override. Fx tries env keys
before `fx login` and the stored key, unless Fx itself recorded a preferred
source (`credentials.zig` load order).
iOS has no URL launcher for Fx, so `fx login` prints the URL and code to open
manually (on this device's browser or any other).

Not adapted: Ctrl-Z, and launching an external editor from inside Fx.

Tests (`TerminalSessionTests`):

- `testBareFxRunsFullScreenInterfaceAndReturnsToShell` starts `fx` at 72x20
  and waits for the full-screen mode switch. It resizes, types a draft, then
  sends Ctrl-C twice and checks that Fx itself quits with status 0, with no
  `^C` and its modes restored. It then relaunches, quits with `/quit`, and runs
  a native command.
- `testFxSetupTakesMaskedKeyAndStuckFxCanBeInterrupted` uses a temporary
  `HOME`. Ctrl-C at the hidden prompt gives "API key was not saved". A typed
  key gives "Saved API key to profile file." and is never echoed. A Ctrl-C
  burst in the UI returns to the shell.
- `testLiveFxLoginShowsDeviceCodeAndCancels` is opt-in
  (`TEST_RUNNER_BERRRY_FX_LOGIN_LIVE=1`). It gets a real Vercel device URL and
  code, then cancels the poll with the Ctrl-C burst (exit 130). Completing an
  approval with a real account has not been tested.

Verification: `build/ios-js-managed-final.xcresult` passes 57 tests with one
external HTTPS probe skipped. The new JS-to-Fx test exercises the complete
local gateway fixture, file access and native tool execution, cancellation
before headers and during SSE, and recovery. The same native/JS/WASM child,
pipeline, cwd/env, cancellation and capture-limit contract checks pass on the
isolated backend. A 31-second native child followed by further JS execution
passes (31.029 seconds), verifying that child wait does not exhaust the script
watchdog. The signed device build passes in `build/ios-js-managed-device.log`;
these results do not claim execution on the physical iPad.

The native agent file tools are now verified through the complete gateway/tool
loop: `write_file` creates a workspace file, `edit_file` changes its contents,
and `read_file` returns the edited result in the next model request. Both direct
Fx and JS-to-Fx invocation pass. The fixture separately serves the automatic
permission review requests; it verifies the first write is absent before its
review, then checks actual on-disk contents after each approved mutation.

The refusal case returns `ask` from the fixture reviewer. Headless Fx exits with
status 1 and `noninteractive_permission_prompt_unavailable`, and creates no file;
the JS caller preserves the failure. Direct terminal jobs now have the approval path described below; automated
calls remain noninteractive. These tests use a local simulated gateway/reviewer and placeholder
credentials; they do not prove live model/reviewer decisions. The focused Fx
suite passes 13 tests with one external test skipped in
`build/ios-fx-mutation-policy-final.xcresult`. No runtime change was needed for
the built-in file mutation tools; the added tests establish that part of parity.

Direct terminal Fx jobs now offer the existing one-action `Approve? [y/N]`
prompt over their borrowed stdin/stderr streams. The host explicitly enables
this only for `BerrryStartFxTerminalCommand`; API and JS child calls remain
noninteractive. File prompts include the prepared, bounded path/diff preview
before consent. The patch does not pretend that the terminal is a real TTY or
enable Fx's full-screen UI. Answer `y` followed by Enter to approve the current
action; `n` or EOF denies it, and Ctrl-C cancels the job.

`build/ios-fx-permission-preview-cancel.xcresult` verifies approval for write and
edit, denial and EOF without creating the file, cancellation at the prompt in
under two seconds, automated refusal after an interactive invocation, and
successful subsequent approval (all cases together: 1.143 seconds). The first
attempt exposed an outer-CLI-thread output wait after cancellation. A captured
worker sample (`build/ios-fx-permission-wait-sample.txt`) located that wait in
`berrry_io_write`. Embedded I/O now checks the host job's latched cancellation
as well as Zig task cancellation, covering CLI threads outside Threaded tasks.
The failed run was explicitly interrupted after those assertions and the worker
sample established the defect; the corrected test passes.

The combined runtime suite passes 62 tests with one external probe skipped in
`build/ios-fx-interactive-runtime.xcresult`. Both Fx frameworks and the signed
device test build succeed (`build/ios-fx-interactive-device-build.log`). The
current app installs successfully on the target iPad via ios-deploy, but launch
is still rejected because the device was not or could not be unlocked
(`build/ios-fx-interactive-ipad-launch.log`). The approval flow is simulator-tested
and installed on hardware; it is not yet verified running on the physical iPad.

The terminal now supplies basic canonical input for running commands: local
echo, Enter to submit a line, Backspace to erase a complete Unicode grapheme,
and Ctrl-U to erase the pending line. Ctrl-D flushes a nonempty pending line
without a newline; on an empty line it closes stdin. Ctrl-C discards queued and
editable input and cancels the job. CRLF input is normalized to one Enter.
An editable line is bounded to 4095 UTF-8 bytes; overflow rejects a whole
character, and the existing downstream queue/backpressure limit remains.
Tabs are preserved in stdin and displayed as `^I` while editing. Escape-key
sequences are ignored during basic line input. Fx ACP retains its byte-stream
input without local echo. Full raw-mode negotiation and wrapped-line editing
remain unfinished; this is not a PTY implementation.

The terminal and Fx suites pass 19 tests with one external probe skipped in
`build/ios-terminal-input-fx.xcresult`. A native byte-reading fixture verifies
that edited input reaches the command, CRLF does not inject an empty line,
nonempty Ctrl-D does not close stdin, empty Ctrl-D does, and the next command
works. Coverage includes Unicode/combining deletion, Ctrl-U, ACP recovery,
queued-input cancellation, and rejection of an oversized Unicode character
without leaving a partial sequence in the next submitted line.
The signed device build passes (`build/ios-terminal-canonical-device.log`), and
installation on the target iPad completes successfully
(`build/ios-terminal-canonical-ipad-install.log`). Launch was not retried in this
iteration; the preceding physical-device unlock failure remains unverified.

- Browser: native WKWebView tabs, URL/title/loading, navigation, text forwarding,
  scroll, Retina coordinates, and overlay cleanup through the existing env.web
  contract. Native service tests and launcher tests cover this integration.
- Local text processing now includes the pinned ios_system `awk` framework.
  The build and command registry bundle the real upstream interpreter, available
  to terminal commands and JS/native child pipelines. The local patch preserves
  application signal handlers, scopes a C locale to the command thread, and
  checks cancellation in interpreted execution (including CPU-only loops).
  Cancellation skips END actions and follows the interpreter's existing cleanup.
  `build/ios-awk-runtime.xcresult` passes all 33 command job tests, including
  repeated JS-to-native CSV aggregation, per-job ENVIRON, infinite-loop
  cancellation and subsequent command recovery. Both SDK framework builds and
  the signed app build pass (`build/ios-awk-device.log`), and iPad installation
  succeeds (`build/ios-awk-ipad-install.log`). Hardware execution is unverified.
  This does not establish arbitrary AWK child-process compatibility or bounded
  memory across long-running sessions: upstream notes incomplete parse-tree
  teardown in `run.c`, and the regression exercises three repeated invocations.
- Map: iOS advertises `maps` for the existing portable canvas/HTTP widget.
  Overpass geometry, Nominatim search, cache storage and location use shared
  host APIs. Input actions now run in `onInput`, allowing search navigation
  to happen in the same dispatch; redundant button hit zones were removed.
  Location requests can retry after rejection or refresh after success. Locate
  displays cached coordinates immediately while keeping the live update pending;
  a delayed cache response cannot overwrite a newer live fix. Synchronous
  provider failures also release the request flags, allowing subsequent retries.
  The canvas includes OpenStreetMap contributor attribution.
  `build/ios-map-input.xcresult` passes zoom, swipe pan, search typing/result
  selection, zoom-out and back navigation after location permission denial.
  Its retained screenshot shows fixture roads, park and attribution; persisted
  state confirms the selected result at 40.759, -73.984 and zoom 16.
  HTTP responses in this test come from a Debug-only NSURLProtocol fixture,
  enabled only for a UUID-scoped test run. This does not verify live public
  servers or physical-device location. `node tools/ios/tests/map-location.cjs`
  passes request deduplication, retry, zero coordinates, cached-to-live recenter,
  out-of-order responses and synchronous provider-failure recovery checks.
  After these location fixes, the map UI regression also passes in
  `build/ios-map-location-refresh.xcresult`, and the signed device build passes
  in `build/ios-map-refresh-device.log`.
  The signed device build passes (`build/ios-map-device.log`) and iPad installation
  succeeds (`build/ios-map-ipad-install.log`); hardware execution is unverified.
- Light: the shared flashlight widget uses `env.light.status()`, `torch(on)`
  and `brightness(level)` on iOS. Screen light works without torch hardware;
  `status().available` describes the torch separately. Brightness accepts 0–1,
  with -1 restoring the original value. Invalid values are rejected. Leaving
  the widget or backgrounding restores brightness and turns off an app-owned
  torch. This service never turns off a torch it did not enable.
  Torch activation uses AVFoundation and requests camera authorization only
  when the user turns it on. Missing hardware, denial and temporary hardware
  unavailability are reported through status; pending permission callbacks are
  invalidated on exit/backgrounding. Camera capture has its own service described below.
  `build/ios-light.xcresult` passes the actual screen-light UI flow (open,
  brightness down/up, exit, back) and a native brightness lifecycle test with
  an injected screen. The latter verifies restoring the original value across
  repeated changes, invalid levels and background notification. The UI screenshot
  was inspected. This does not verify physical torch operation, its permission
  dialog, or measured display brightness on hardware.
  Signed device build and iPad installation succeed in `build/ios-light-device.log`
  and `build/ios-light-ipad-install.log`; hardware execution remains unverified.
- Contacts backend: `env.contacts.list/getByPhone/add/remove` return Promises
  through the common native asynchronous bridge. The shared contacts provider
  dispatches to these methods when available and retains opaque string IDs.
  CNContactStore authorization precedes access; reads and saves execute on a
  serial worker queue. Lists include multiple phone numbers, phoneless contacts,
  email, name filtering and a bounded limit. Phone lookup also compares digits
  with formatting removed, without guessing country codes. Adds use the user's
  default Contacts container, which may sync through the configured account;
  this is not Android's local-only raw-contact store. Deletes use iOS identifiers.
  Three injected-store tests pass in `build/ios-contacts-native-verified.xcresult`,
  covering reads, add/delete, permission rejection, invalid input and save
  failure without accessing real contacts. `node tools/ios/tests/contacts-native.cjs`
  verifies shared-provider dispatch; `build/ios-contacts-bridge-verified.log`
  verifies actual QuickJS argument forwarding, Promise results and the existing
  location success/failure/duplicate-completion regression.
  The Contacts widget now uses native authorization through the provider and
  advertises `contactsProvider`. Form input, save and contact navigation run in
  `onInput`; input fields use managed drawing. Errors expose a Retry action.
  Contact detail loads the current navigation parameters instead of retaining
  the previously viewed person's fields. Call/SMS actions hand off to system
  URLs on iOS; those actions are hidden for phoneless entries. This does not
  add in-app telephony or SMS access. Simulator local-store verification is described below.
  `build/ios-contacts-ui-verified.xcresult` passes two UI tests: list/detail,
  typing and saving a new phoneless contact, opening its correct details and
  returning to the launcher; and the actual system permission-denial prompt
  followed by the Retry/error state and back navigation. The data-flow test
  uses a Debug-only, UUID-scoped in-memory fixture, so it writes no real contacts.
  The retained screenshot confirms the newly typed name and no phone actions.
  Signed build and iPad installation pass in `build/ios-contacts-ui-device.log`
  and `build/ios-contacts-ui-ipad-install.log`. System Call/SMS handoff and
  physical-device contact access remain unverified.
  Refresh failure now clears previously loaded records instead of leaving stale
  contacts visible. Init/destroy advance a generation counter; old read, permission
  and save completions cannot mutate a later widget instance or schedule redraws
  after closing it. `node tools/ios/tests/contacts-lifecycle.cjs` covers failed
  refresh, retry, late responses, synchronous provider failure and late save.
  `build/ios-contacts-search.xcresult` passes search typing, filtering to the new
  contact, opening the filtered result, and the permission-denial regression
  (two tests). These lifecycle changes are simulator-verified; the earlier iPad
  installation predates them.
  The signed device build succeeds (`build/ios-contacts-device.log`).
- Calendar backend: `env.calendar.listCalendars/listEvents/addEvent/updateEvent/
  removeEvent` use EventKit through the native Promise bridge. iOS 17+ requests
  full event access; iOS 16 uses the legacy authorization API. Store work runs
  on a serial queue. Calendar/event identifiers remain opaque strings, dates
  are epoch milliseconds. Shared all-day dates use UTC midnights; the adapter
  converts those to/from EventKit floating dates in the default timezone. Read-only calendars reject writes. Edits/deletes fetch the first
  occurrence and use `EKSpanFutureEvents`, preserving the provider's whole-series
  behavior rather than silently editing a selected occurrence only.
  EventKit expands query occurrences; yearly query windows avoid its four-year
  predicate truncation, with identifier/start deduplication across boundaries.
  Queries sort by start and preserve multiple occurrences of one event.
  Store-change notifications increment `env.calendar.revision()` and request
  a widget repaint. Calendar visibility is currently all accessible calendars;
  EventKit does not expose the Apple Calendar app's checked-calendar UI state.
  Three injected-store tests pass in `build/ios-calendar-native-verified.xcresult`:
  CRUD, unchanged-save handling, query window/dedup behavior, invalid edits,
  read-only/permission/save failures and notification revisions. They do not
  verify actual store persistence or recurrence expansion by EventKit.
  `node tools/ios/tests/calendar-native.cjs` verifies native dispatch and opaque
  IDs. Calendar is now enabled: the widget uses native authorization, timezone
  and store revisions. Changed revisions invalidate cached calendars/events;
  responses overtaken by a change or a closed widget are ignored. Denied access
  stays idle until the user retries. `node tools/ios/tests/calendar-lifecycle.cjs`
  verifies those query/change/close races. Simulator local-store verification is described below.
  `build/ios-calendar-bridge.log` passes the actual QuickJS calendar Promise
  argument/result test and existing location/contacts bridge regressions. The
  signed device build succeeds in `build/ios-calendar-device.log`.
  `build/ios-calendar-ui-verified.xcresult` passes event creation, returning to
  Calendar, reopening the event editor, cancel/back navigation, and the actual
  system calendar-permission denial flow (two UI tests). Event data uses a
  Debug-only UUID-scoped memory fixture; no real calendar data is changed.
  The retained screenshot confirms the saved title, time and calendar.
  Physical-device access still needs verification.
  Saving exposed a runtime gap: Promise callbacks could request navigation
  without it being processed until another input arrived. `berrry_tick()` now
  processes pending routes after draining Promise jobs and clears an active
  gesture when the route changes. `build/ios-calendar-async-navigation.log`
  covers Promise-driven Back with no input, alongside the existing host tests.
  Signed build and iPad installation succeed in `build/ios-calendar-ui-device.log`
  and `build/ios-calendar-ui-ipad-install.log`; hardware execution is unverified.
  The event editor now allows only one pending save, displays Saving while it
  runs, and releases the guard on failure for retry. Closing/reseeding an editor
  prevents an old completion from navigating or changing a later draft (it does
  not undo an already submitted store write). Failed calendar-list requests
  wait for an explicit Retry instead of restarting on every render.
  `node tools/ios/tests/eventedit-lifecycle.cjs` covers save deduplication,
  failure retry, late completion isolation and calendar-list failure handling.
  `build/ios-calendar-edit-delete.xcresult` additionally passes fixture-backed
  update/reopen/delete: the inspected editor screenshot shows the saved start
  time changed from 09:00 to 10:00, and deletion removes its agenda row.
  These editor changes are simulator-verified; the earlier iPad installation
  predates them.
- Real local-store verification: `build/ios-providers-live-verified.xcresult`
  passes eight tests, including simulator-only opt-in tests against actual
  CNContactStore and EKEventStore. The contacts test checks that the default
  container is local, creates one uniquely named contact, verifies its fields
  from a fresh store, exercises name search/phone lookup, then deletes that
  identifier and verifies removal. The calendar test creates a uniquely named
  local calendar, checks event create/update/delete using fresh store instances,
  verifies UTC all-day boundaries, expands a real daily recurrence to three
  occurrences, deletes the whole series, and removes the temporary calendar.
  Remote accounts are never selected. Both permission overrides were reset
  afterward. This proves simulator local persistence, not physical-device or
  account-sync behavior. Test opt-ins are `BERRRY_CONTACTS_LIVE=1` and
  `BERRRY_CALENDAR_LIVE=1` (prefix with `TEST_RUNNER_` when invoking xcodebuild).
  The real-store test found an all-day bug hidden by the fixture: assigning an
  EventKit timezone after setting allDay converted it back to timed. The adapter
  now sets a nil timezone before allDay and converts floating calendar dates
  explicitly. Query windows include a one-day margin before filtering normalized
  dates, so timezone offsets do not drop all-day boundary events.
  The updated signed app builds and installs on the iPad
  (`build/ios-providers-live-device.log`, `build/ios-providers-live-ipad-install.log`).
- Clipboard and URL opening: native services exposed through the shared helpers.
- Camera: `BerrryCameraController` owns an AVFoundation
  session on a serial queue and a native preview layer. It supports photo capture,
  front/back switching, flash, exposure bias and tap focus. Backgrounding stops
  the session; permission completions are invalidated on stop. Interruption and
  runtime-error notifications update status. Duplicate captures are suppressed
  while one is pending; unavailable alternate lenses leave the current session
  intact. Saved JPEGs use unique filenames in the supplied app-owned directory
  and normalize orientation for the shared bitmap viewer.
  `build/ios-camera-native.xcresult` passes two tests: simulator no-camera/start/
  stop behavior, and photo storage with a rotated JPEG (upright 20x30 output),
  unique filenames and invalid-data rejection. These do not verify real capture,
  hardware focus/exposure/flash, interruptions or the camera permission dialog.
  The signed backend build succeeds (`build/ios-camera-device.log`). The shared
  camera widget now selects `env.camera` and exposes native preview/capture,
  lens, flash, exposure, focus, timer and monochrome photo controls. Native
  preview stays in color; the B&W setting applies to the saved photo. Leaving
  the camera hides the preview and stops capture. Gallery reads the camera's
  `Documents/data/photos` directory (UUID-scoped under TestRuns in UI tests).
  No Photos-library permission or external photo-library write is involved.
  `build/ios-camera-ui.xcresult` passes simulator no-camera/retry UI, control
  toggles, Gallery/photo viewing and back navigation plus the native tests.
  Its photo is generated by a Debug-only fixture; the inspected screenshot
  confirms it renders through the real shared image viewer. This does not
  simulate a successful hardware capture. `build/ios-camera-monochrome.xcresult`
  also verifies equal RGB channels in the saved monochrome JPEG, upright storage,
  unique paths and invalid-data rejection. `node tools/ios/tests/camera-controls.cjs`
  verifies a timed monochrome capture fires once and cancellation on a second
  tap, Back or interruption. Real preview, capture and device controls still
  require physical-device verification.
  Signed build and iPad installation succeed (`build/ios-camera-ui-device.log`,
  `build/ios-camera-ui-ipad-install.log`); installation is not a hardware capture test.
  Camera lifecycle fixes preserve interrupted/error/idle state when changing
  flash or finishing a capture, rather than incorrectly reporting ready merely
  because the session still exists. Requested exposure bias is retained and
  reapplied, clamped to each new device's supported range after a lens/session
  rebuild. `build/ios-camera-lifecycle.xcresult` passes four tests, including
  injected session interruption/end/stop and replacement-device exposure checks,
  plus the existing no-camera and photo-storage tests. These validate control
  logic; real hardware interruption and exposure behavior remains unverified.
  Signed build and iPad installation pass in `build/ios-camera-lifecycle-device.log`
  and `build/ios-camera-lifecycle-ipad-install.log`.
- Camera QR: an optional AVCaptureMetadataOutput detects QR payloads alongside
  photo capture. The most recent detected text appears above explicit Copy and
  Open controls. Open is offered only for HTTP(S) text; other payloads remain
  copyable. Detection never opens a URL automatically. Actions use the payload
  shown in the last rendered frame, so a newly detected code cannot change an
  already displayed action. Stop/flip clears detections, and callbacks from
  replaced outputs or interrupted sessions are ignored. Repeated identical
  payloads do not request another render.
  Five camera tests pass in `build/ios-camera-qr-native.xcresult`; the QR test
  injects metadata to exercise routing/lifecycle, not optical recognition.
  `node tools/ios/tests/camera-controls.cjs` checks displayed-payload actions,
  explicit HTTP(S) opening, copyable non-web text, and capture countdowns.
  Two UI tests pass in `build/ios-camera-qr-ui.xcresult`: QR controls with an
  explicit UUID-scoped debug metadata fixture, and the existing unavailable
  camera/Gallery flow. The QR controls screenshot was inspected. The signed
  build and iPad install pass in `build/ios-camera-qr-device.log` and
  `build/ios-camera-qr-ipad-install.log`.
  Live QR decoding through a physical camera remains unverified.
- Location: the shared `location` provider now selects `env.location` on iOS,
  using Core Location with when-in-use authorization. Weather consumes this
  provider directly. `get()` reads cached coordinates without prompting;
  `getFresh()` requests a one-shot fix and returns a Promise. Concurrent callers
  share one request (up to sixteen); denial, system errors, a 30-second timeout,
  or backgrounding reject it. Completion stops location updates. No location
  background mode or always-authorization request is added.
  Results preserve latitude/longitude (including zero), accuracy in meters,
  timestamp and age. The source is `corelocation`; iOS chooses the underlying
  sensors and honors the user's approximate-location setting. Explicit Android
  GPS/network source selection is rejected. Live results older than sixty
  seconds, invalid coordinates and negative accuracy are rejected; cached
  results retain their actual age. Map uses this shared provider too.
  The native transport is `env.location.get()` (data/error), `providers()`,
  and `request()` (Promise). Its asynchronous Foundation bridge settles on the
  widget thread and guards against duplicate completion.
  Verification: three lifecycle tests pass (one opt-in test skipped) in
  `build/ios-location-native.xcresult`; the real Core Location callback returns
  the injected coordinate in `build/ios-location-live.xcresult`. The simulator
  coordinate and permission override were cleared afterward. The portable JS
  provider checks pass with `node tools/ios/tests/location-native.cjs`, and
  `build/ios-location-bridge.log` covers actual QuickJS Promise success/failure
  and duplicate completion handling. Weather's native permission prompt and
  denial/navigation flow pass in `build/ios-location-weather.xcresult`; its
  screenshot was inspected. The signed build and iPad installation pass in
  `build/ios-location-device.log` and `build/ios-location-ipad-install.log`.
  Physical-device location, reduced-accuracy OS dispatch, and live weather
  responses are not established by these checks.
- Microphone: `env.microphone` exposes `start("record"|"listen")`, `stop`,
  `status`, `samples`, and `files`. Recorder now uses AVAudioRecorder for mono
  AAC/M4A files in Documents/data/recordings and AVPlayer for playback. Tuner
  consumes bounded float sample windows from AVAudioEngine with the actual
  input sample rate, retaining its shared YIN detector and string controls.
  Both launcher entries are enabled by `audioCapture`. Android JNI paths remain.
  Capture requests microphone authorization; denial waits for explicit retry.
  Leaving the app/widget, interruption, engine configuration changes, media
  services reset, or starting playback stops capture. Late permission callbacks
  cannot restart a stopped job. Starting capture pauses existing playback;
  playback resume restores the playback session category. Background recording
  and automatic capture restart are deliberately not enabled.
  Native permission-cancellation/interruption and bounded sample-window tests
  pass in `build/ios-microphone-native.xcresult`. Generated six-string tones at
  22.05/44.1/48 kHz are within five cents in
  `node tools/ios/tests/microphone-widgets.cjs`; this also checks explicit retry,
  recorder start/stop/play, and exit during pending permission. The combined
  `build/ios-microphone-verified.xcresult` passes nine native/UI tests, including
  real system permission denial in both widgets and five playback regressions.
  Denial screenshots were inspected; simulator microphone authorization was
  reset afterward. Signed device
  build and iPad install pass in `build/ios-microphone-device.log` and
  `build/ios-microphone-ipad-install.log`. These checks do not establish live
  microphone capture, saved recording fidelity, or hardware audio routes.
  Follow-up lifecycle checks pass eleven tests in
  `build/ios-microphone-lifecycle.xcresult`. Engine taps carry a generation so
  callbacks from a stopped engine cannot refill the current sample window;
  a sample-rate change discards the previous-rate window. Snapshot boxing is
  performed outside the audio callback's lock. Playback now explicitly restores
  both the playback category and default mode; a regression switches the real
  simulator audio session from Record/Measurement and verifies resumed playback
  progresses. The signed device build passes in
  `build/ios-microphone-lifecycle-device.log`.
- Clock alarms and countdowns: `env.alarms` uses UserNotifications for labeled
  one-time/daily/weekday alerts and timer/snooze deadlines. Daily and weekday
  calendar triggers repeat in local time; weekday alarms use five requests.
  Native storage retains disabled alarms and commits enabled changes only after
  scheduling succeeds. Changes are serialized; invalid times, denied permission,
  schedule failures, and request limits return errors to Clock. Disable/delete
  removes matching pending and delivered requests. One-time entries become
  disabled after their scheduled time. Legacy widget-only alarms are imported
  disabled, preserving time, label and repeat; the UI explains how to enable them.
  Touch hour/minute steppers and a countdown keypad complement keyboard input;
  two-digit alarm typing now retains both digits. Existing Android scheduling
  remains in place. These are ordinary local notifications governed by the
  user's iOS notification settings, not system Clock alarms or critical alerts.
  Verification: `build/ios-alarms-verified.xcresult` passes three fixture-based
  native tests plus the real permission/add/toggle/delete Clock UI flow.
  `build/ios-alarms-live.xcresult` passes five tests with no skips, including a
  real notification-store round trip: five weekday requests are inspected and
  removed. `build/ios-alarms-background.xcresult` verifies a touch-entered
  15-second countdown delivers a system banner while Berrry is backgrounded;
  returning to the app shows the completion screen. Screenshots were inspected.
  `node tools/ios/tests/clock-alarms.cjs` checks touch/digit editing, repeat data,
  duplicate-save prevention, denied retry, committed toggles, late callback
  isolation, and timer scheduling/cancellation. Signed build and iPad installation
  pass in `build/ios-alarms-final-device.log` and
  `build/ios-alarms-ipad-install.log`. Physical-device delivery,
  Focus/silent-mode behavior and DST transitions remain unverified.
  Notification taps now queue navigation to Clock, select Alarm/Timer, and pass
  alarm details to its completion screen. An existing Clock route is reused.
  The provider handles only owned default-action responses, including legacy
  requests without payload metadata. The QuickJS host regression in
  `build/ios-notification-reopen-fixed.log` verifies route deduplication and
  expired-timer reopening. It exposed an unguarded Android vibration call that
  sent a reopened completion screen to the fallback widget; both vibration
  helpers now tolerate hosts without JNI. The real UI flow passes in
  `build/ios-notification-tap-verified.xcresult`: leave Clock, background Berrry,
  tap the delivered timer banner, and dismiss/reset the reopened completion
  screen. Five native provider tests pass in `build/ios-notification-tap.xcresult`
  (the opt-in store test is skipped in that run; its UI test failed before the
  vibration fix). Physical-device and cold-process notification-tap delivery
  remain unverified. Signed build and iPad install pass in
  `build/ios-notification-final-device.log` and
  `build/ios-notification-final-ipad-install.log`.
- Haptics: synchronous `env.haptics.supported/play/stop` uses Core Haptics on
  supported hardware. Shared `android.vibrate` and `vibratePattern` helpers
  dispatch to this backend when present, retaining the Android JNI fallback.
  Patterns alternate wait/pulse milliseconds, with at most 64 entries and ten
  seconds total; malformed, nonfinite, negative and silent-only patterns fail.
  Playback replaces the previous pattern and stops on backgrounding, engine
  invalidation, Clock dismissal/snooze or Clock destruction. A private haptics-only
  audio session avoids explicitly changing the shared music/recording category.
  Unsupported hardware returns false without attempting playback.
  `build/ios-haptics-verified.xcresult` passes three tests covering actual Core
  Haptics pattern timing/export, validation bounds, and injected player/engine
  cleanup on stop/background. `node tools/ios/tests/haptics.cjs` and
  `node tools/ios/tests/clock-alarms.cjs` pass dispatch/fallback and Clock cleanup
  regressions. The QuickJS host suite passes in `build/ios-haptics-host.log`,
  including notification navigation and expired-timer reopening. The signed
  device build passes in `build/ios-haptics-device.log`. Physical vibration,
  interruption/reset callbacks and audio coexistence still need supported-iPhone
  verification; simulator tests do not establish those behaviors.
- Chords PCM: `env.pcm.start/stop/status` and asynchronous `write(Uint8Array)`
  provide fixed 44.1kHz mono signed little-endian PCM16 playback using
  AVAudioEngine/AVAudioPlayerNode. The bridge copies the exact typed-array slice
  to NSData, avoiding JSON number arrays and reuse of mutable synth buffers.
  Writes settle after playback, reject on stop/interruption, and are bounded to
  eight queued buffers and four MiB per buffer. Chords feeds three 60ms chunks
  ahead, using the existing JS synthesizer for progression and metronome, and
  also supports individual chord playback. Playback frame position drives the
  existing visual highlighting. Widget exit, backgrounding, audio interruption,
  graph changes, or switching to microphone/AVPlayer stops PCM. Android keeps
  its AudioTrack path.
  `build/ios-chords-pcm.xcresult` passes two native tests for actual playback
  completion, position, cancellation/restart, invalid data, queue bounds and
  interruption. `node tools/ios/tests/chords-pcm.cjs` checks nonzero synthesized
  chunks, bounded refill, progression, metronome and one-shot cancellation.
  `build/ios-pcm-bridge.log` verifies the actual QuickJS typed-array slice and copy
  ownership, Promise completion and invalid element-size rejection alongside
  existing HTTP/provider/resize tests. The native UI progression/metronome flow
  passes in `build/ios-chords-ui-verified.xcresult`. Final layout verification
  passes in `build/ios-chords-final.xcresult`; screenshot review confirms readable
  tempo and playback controls. The menu sizes from measured text and has a
  distinct progression action identifier. Signed device build and iPad install
  pass in `build/ios-chords-final-device.log` and
  `build/ios-chords-final-ipad-install.log`. Physical audio fidelity,
  long-running underrun behavior, and Bluetooth/AirPlay routes remain unverified.
- Audio playback: `env.audio` now uses AVPlayer and AVAudioSession. The shared
  `_player.js` selects this transport on iOS while retaining the Android JNI
  backend, shared queue/job metadata, pause/resume, seek, volume, end-of-track
  advance, and stale-handle recovery. Music scans Documents (including import
  folders, to eight directory levels) for supported audio extensions. Music
  and Radio are capability-enabled; Android system Sound settings still require
  `androidJni`. Radio uses the same native player and refreshes its shared status;
  live station/network-stream behavior has not yet been verified.
  `build/ios-audio-music-ui.xcresult` passes the native transport test and Music
  UI test. A generated silent WAV exercises actual decoder time progression,
  pause, seek, completion, stop, invalid-source rejection and subsequent playback.
  The UI screenshots were inspected: Music shows the four-second local fixture,
  advancing progress and the expected pause/play controls. The JS contract test
  `node tools/ios/tests/player-native.cjs` separately covers queue advance,
  paused track changes, volume, reported failures, adoption, and stop using a
  transport fixture. No test claims audible output on hardware.
  Browser and launcher/Notes UI regression tests also pass in
  `build/ios-audio-launcher-regression.xcresult`. The signed device build passes
  (`build/ios-audio-device.log`) and installs on the target iPad
  (`build/ios-audio-ipad-install.log`).
  Background playback now uses a native queue and the audio background mode;
  details and simulator evidence follow below. Now Playing metadata and remote
  play/pause/toggle/stop/next/previous/seek handlers are implemented with
  MediaPlayer. Native queue skips preserve paused state and the session handle;
  stream entries disable scrubbing, and stopping clears metadata and handlers.
  Five native audio tests pass in
  `build/ios-audio-system-controls-inspect.xcresult`, including metadata, command
  availability, paused skips, and cleanup. This does not prove system-button
  dispatch: the initial Control Center UI test failed because the simulator had
  no playback tile. Its control gallery also lacked a visible media control
  (`build/ios-audio-control-catalogue.xcresult`). The UI test now searches the
  gallery for Now Playing and explicitly skips if unavailable, preserving that
  verification gap. Physical lock-screen/remote-command execution, live station
  tests, and iOS catalogue downloads remain unverified or unfinished.
  The follow-up `build/ios-audio-system-regression.xcresult` passes five native
  audio tests and the background-playback UI test, with the system-controls UI
  test explicitly skipped after searching the gallery. The background verifier
  records 7.15 seconds and two native track transitions in
  `build/ios-audio-system-background-proof.json`. The JS player contract passes.
  The signed device build passes (`build/ios-audio-system-device.log`) and
  installs on the target iPad (`build/ios-audio-system-ipad-launch.log`). The
  debugger launch still fails with the device-unlock error, so installation
  does not establish physical playback or system-control behavior.
  Audio interruptions now remember the interrupted playback intent and resume
  only when iOS reports ShouldResume for the same player generation. Explicit
  pause, stop, or track replacement cancels automatic resume. An explicit resume
  during an interruption waits for the system's permission. Removing an audio
  output route pauses playback and cancels a pending interruption resume, so
  disconnecting headphones does not automatically send audio to the speaker.
  Music reconciles native state even when its cached state says paused, allowing
  system-triggered resume to update controls. The native test posts session
  notifications while a real WAV is decoded: it checks resumed clock progression,
  repeated interruption beginnings, denied resume, explicit pause, stop,
  replacement, and route removal. These are simulated session events, not proof
  of physical headphone or phone-call behavior.
  Both native audio tests and the Music UI test pass in
  `build/ios-audio-interruption-ui.xcresult`; the JS player contract also passes.
  The signed device build passes in `build/ios-audio-interruption-device.log`.
  Installation succeeds in `build/ios-audio-interruption-ipad-install.log`.
  Progressive HTTP audio is now verified with a local, concurrent HTTP fixture:
  AVPlayer issues byte-range requests, advances its decoder clock, seeks,
  completes, reports a 404, and recovers with a subsequent source. Replacing or
  stopping a source whose response body is withheld allows the replacement to
  start within 1.5 seconds, before that fixture's two-second timeout. Replacement
  URLs are unique so the check cannot rely on a cached asset. The original three
  audio tests pass in `build/ios-audio-http-concurrent.xcresult`; the strengthened
  uncached-URL check is recorded in `build/ios-audio-http-fresh.xcresult`.
  Teardown cancels pending seeks/asset loading and detaches the old player item.
  This does not guarantee immediate network teardown: both stalled probe sockets
  remained open before fixture cleanup. Earlier strict socket-close checks fail
  in `build/ios-audio-http-release.xcresult` and
  `build/ios-audio-http-cancel-loading.xcresult`; the documented guarantee is
  replacement playback independent of that cleanup, not prompt socket closure.
  These tests serve finite WAV data over loopback HTTP. They do not establish
  HTTPS, indefinite radio streams, reconnect behavior, or physical-device audio.
  The signed build and iPad installation succeed in
  `build/ios-audio-http-device.log` and `build/ios-audio-http-ipad-install.log`.
  Queue scheduling now lives in the native audio owner. `env.audio.queue`
  accepts tracks and a starting index; completion advances/wraps the queue
  without calling JavaScript, keeps the same session handle, and preserves
  volume. Stream entries do not auto-advance. JS mirrors the native index and
  track label and no longer advances a queue owned by native code. Explicit
  stop or a new queue retires the old session. Invalid queue shapes/indices are
  rejected. Native tests cover advancement with no JS polling, wraparound,
  pause, volume, stream completion, and malformed input; the JS contract checks
  that polling cannot start duplicate playback.
  `UIBackgroundModes: audio` is enabled. `build/ios-audio-background.xcresult`
  passes four native audio tests and the Music UI test, which presses Home for
  eight seconds and returns to the player. A debug-only, UUID-scoped fixture
  probe records native status only while UIApplication is backgrounded.
  `tools/ios/check-background-audio.mjs` verifies that evidence; the report in
  `build/ios-audio-background-proof.json` records 7.23 seconds in background,
  two native track transitions, and a running decoder clock without error.
  This is simulator evidence, not proof of audible playback or locked-screen
  behavior on the physical iPad. Normal launches do not write fixture telemetry.
  The signed build passes (`build/ios-audio-background-device.log`), and the
  built app's Info.plist contains `UIBackgroundModes = [audio]`. Installation
  succeeds, but a fresh direct launch attempt is rejected with the device
  could-not-be-unlocked error (`build/ios-audio-background-ipad-launch.log`).
- File transfer: Files now exposes Documents and Import controls on iOS; the
  file viewer exposes Export. `env.documents.directory/status/import/export`
  bridges to UIDocumentPickerViewController. Imports coordinate provider reads
  off the UI thread and copy into a fresh `Import-<UUID>` folder under the chosen
  Documents directory; duplicate filenames never overwrite existing content.
  Export uses the system copy picker, retaining the source. Cancellation returns
  to Files, and completion triggers a redraw. Other hosts retain their existing
  UI because the controls feature-detect `env.documents`.
  Three native service tests pass in `build/ios-documents-final.xcresult`, covering
  exact copied bytes, repeated-name preservation, cancellation, rejected paths,
  export picker presentation and rejection of a second simultaneous picker.
  The UI test in `build/ios-documents-ui.xcresult` opens Files, presents the real
  import picker and cancels back to Files; its screenshot was visually inspected.
  Import presentation now installs an adaptive-dismissal delegate, clearing a
  pending selection when UIKit reports dismissal without overwriting a copy in
  progress or its result. Five native service tests and the repeated Cancel /
  reopen UI test pass in `build/ios-documents-dismissal-regression.xcresult`.
  This verifies delegate attachment and state transitions, not a swipe gesture:
  the simulator picker snapped back during drag attempts, including a temporary
  page-sheet experiment (`build/ios-documents-page-sheet.xcresult`). The default
  presentation is retained; physical swipe dismissal remains unverified.
  The signed build passes (`build/ios-documents-dismissal-device.log`) and the
  update installs on the target iPad
  (`build/ios-documents-dismissal-ipad-install.log`); no hardware launch is claimed.
  The signed device build passes in `build/ios-documents-device.log` and installs
  on the target iPad (`build/ios-documents-ipad-install.log`).
  The real local Files provider round trip also passes in
  `build/ios-documents-roundtrip-ready.xcresult`: choose a unique fixture through
  On My iPad, import it, use Open imported file, and export into a different
  folder using the Save picker. `tools/ios/check-document-transfer.mjs` verifies
  the original remains and both copies exactly match the fixture bytes; evidence
  is in `build/ios-documents-roundtrip-bytes.json`. The initial attempt tapped
  Save before folder navigation completed; waiting for the destination's
  navigation title resolves that test race. The resulting screenshot confirms
  the imported content is visible in the file viewer. Its iOS title now uses
  the filename rather than the full sandbox path.
  iCloud/external providers and physical iPad operation still need end-to-end
  checks. The test fixture is generated only for a UUID-named debug UI-test run
  with `BERRRY_DOCUMENT_FIXTURE=1`; normal launches do not generate files.
  The final signed build and iPad installation succeed in
  `build/ios-documents-roundtrip-final-device.log` and
  `build/ios-documents-roundtrip-final-ipad-install.log`.
- Terminal/agents: one local command/job API with native, JavaScript, and WASM
  backends. Prefer adapted native tools through `ios_system` or library entry
  points for performance; use embedded JS for scripts and WASM for portable
  compiled tools. All backends must share argv, cwd, environment, byte streams,
  exit status, cancellation, terminal dimensions, and child-command dispatch.
  These are app-managed jobs, not iOS child processes. Native jobs share the
  app's address space; JS needs explicit host APIs and is not automatically
  Node/Bun compatible. Fx already has a WASM terminal and
  injectable host APIs. Its JavaScript SDK requires JSPI; embedding the WASM in
  a native interpreter avoids assuming WebKit supplies that API. Its current
  WASM workspace boundary is narrower than native Fx; merely booting the TUI
  will not establish tool/agent parity. Claude needs its JS runtime dependencies
  and child-process adapters; Codex needs its Rust platform dependencies audited.
- Still required: remaining media playback integration and capture, camera/QR, live map and hardware location verification, physical-device contact and
  calendar store verification, provider-backed file transfer verification, notifications, native text input,
  hardware/multitasking resize verification, and retained rendering/animation parity.
- Restricted equivalents: system-wide SMS/call-log access and Wi-Fi controls,
  replacing SpringBoard, arbitrary native subprocesses, and unrestricted
  background jobs cannot be assumed. Implement permitted user-facing
  alternatives, and document the remaining differences with evidence.

Completion requires actual feature tests and device checks, not enabling
capability flags or substituting an agent-like chat UI for the existing tools.


Local runtime feasibility check: `bash tools/ios/probe-fx-wasm.sh` builds the
pinned Fx terminal WASM, validates and compiles every function with Wasm3, and
writes the required imports to `build/ios-fx-imports.json`. This passed on the
Mac host without JIT. It does not yet execute the terminal or prove iPad
performance. The artifact imports 33 WASI functions plus 23 Fx host functions for terminal
I/O, streaming HTTP, OAuth, settings/history/session storage, URL opening, and
workspace commands. Those imports and the local tool runner remain required.

Native Fx feasibility check: `bash tools/ios/probe-fx-native.sh` extracts the
same pinned source into an isolated build directory, preserving the Kindle
checkout and its patches. The unmodified iOS compile rejects the desktop-only
self-updater. The probe patch disables its background worker on iOS and makes
explicit upgrades report that updates belong to the containing app. It uses
the iPhone SDK's system libraries through Zig's sysroot and search prefix.
This is a compile probe, not an installed command or a runtime parity claim.
The patched probe successfully linked with Zig 0.16.0 and the iPhoneOS 18.2
SDK. `file` identifies an ARM64 Mach-O executable and `vtool -show-build`
reports the iOS platform (minimum 15.0). Its undefined imports still include
`execve`, `exit`, `_exit`, `waitpid`, `wait4`, `ioctl`, `tcgetattr`, and
`tcsetattr`; linking successfully does not make these suitable for an
in-process iOS command. No Fx interaction on the iPad has been verified.
Embedding still needs a validated app adapter around the experimental library
entry point, per-job standard streams and
terminal callbacks, and replacement of native process operations with Berrry
jobs. Fx already passes `std.Io` through its shared I/O module and wraps that
vtable for macOS process spawning; that is a concrete integration point to
investigate for iOS dispatch, alongside its existing host service contracts.
Such an adapter must replace spawn, wait, kill, and process replacement
together: Berrry job identifiers must never fall through to OS PID operations.
It must also preserve argument boundaries, per-job cwd/environment, cancellation,
and streaming pipes across native, JS, and WASM commands. Redirecting only
`system()` would leave Zig's native process and standard-file operations intact.

The experimental `fx-embedded-entry.patch` adds the C symbol
`berrry_fx_main(argc, argv, envp)` to a library build and returns normal CLI
exit statuses through that entry point. `bash tools/ios/probe-fx-native.sh
embedded-host` builds and loads the Mac library in a C harness. Three repeated
help/version/invalid-command cycles passed with expected statuses 0/0/1 and
the host still running, plus rejection of a negative argument count. Calls
are serialized; the library stays loaded. The additional
`berrry_fx_run(argc, argv, envp, input_fd, output_fd, error_fd)` entry point
accepts borrowed blocking descriptors >= 3. Direct CLI writes and Zig standard
file access use these descriptors without process-wide redirection. The
harness also passed three isolated-stream cycles covering help/version,
invalid-command errors, and replay errors in text and JSON (the latter use
Zig's file API). Output and errors reached separate captures, and all borrowed
descriptors remained open afterward. The ABI contract is in
`tools/ios/fx-embedded.h`. The ARM64 iOS library rebuild passed with both entry
points exported. `tools/ios/probe-fx-acp.mjs` also passed two live socket-stream
cycles through the real ACP server: initialize, an unsupported-method error,
session creation/closure, and return after input EOF. Standard error stayed
empty and the borrowed descriptors remained open. The library used the supplied
temporary job home, leaving a different ambient home empty. This required
redirecting ACP's native `read(2)` and making embedded raw-environment lookup
use only the supplied environment. The native iOS rebuild and earlier output
isolation harness both passed after those changes. These are Mac host runtime
checks, not iPad execution, model generation, or tool-execution verification.
This does not establish interactive reentrancy, complete
global-state cleanup, thread safety, or safe unloading. Other process-exit
paths remain in subprocess/sandbox code and must be adapted before app use.
`embedded-ios` builds the corresponding iOS library as a separate compile
check; this passed and the ARM64 iOS dylib exports `berrry_fx_main` without
exporting `main`. It is not linked into Berrry yet.

The optional `BerrryFx` scheme now runs the framework inside Berrry's iOS test
host. Build the probe with `bash tools/ios/build-fx-framework.sh iphonesimulator`,
then regenerate the project with `xcodegen generate --spec hosts/ios/project.yml`
and test that scheme with the same simulator destination used for Berrry tests.
The framework's install name is set at link time; post-link renaming can exceed
Zig's reserved Mach-O load-command space. The framework is embedded only in
`FxProbeTests`, not the normal app or its command registry.

`FxProbeTests/testEmbeddedACPInIOSApp` passed on the iPad simulator (iOS 18.2):
two ACP invocations over borrowed socket input and separate output/error files,
initialize responses, unsupported-method errors, session creation, EOF return,
and streams still open afterward. Standard error was empty. Results:
`build/ios-fx-probe.xcresult` and `build/ios-fx-probe-tests.log`. This closes the
basic iOS runtime-loading check, but does not prove physical-iPad behavior,
model requests, native tool dispatch, cancellation during inference, or TUI
support. The existing Mac ACP probe additionally checks session close.

The native process-adapter boundary is now available in
`hosts/ios/CommandProcess.h`: start a registered command with exact argv, complete
environment, and absolute cwd; receive a Berrry handle and three owned blocking
descriptors; cancel cooperatively; wait/reap on a dedicated caller thread. These
handles are not OS PIDs. The caller drains output and closes its descriptors;
closing stdin delivers EOF. `CommandJob` retains separate cancellation control
so descriptor handoff does not prevent waking a blocked reader or writer.
Its original buffered interface remains available for terminal sessions, but
must not be mixed with descriptor handoff on the same job.

The simulator native suite passed 15 tests after this change. New coverage
includes 1 MiB streaming through native `cat`, JS, and WASM; EOF from closing
the handed-off writer; cancellation while stdin is blocked; exact arguments
(including empty strings, shell metacharacters, and Unicode); explicit
environment; and handle reaping. Evidence: `build/ios-process-bridge.xcresult`.
Fx's experimental Zig spawn/wait/kill vtable now connects to this C boundary
when `berrry_fx_set_process_api` installs callbacks. It currently supports
captured stdout/stderr and ignored or piped stdin (including `std.process.run`).
Other stream modes, process groups, explicit spawn paths,
resource statistics, and process replacement return `OperationUnsupported`.
They never fall through to OS process operations while the adapter is enabled.
Native process paths outside `std.Io` still require separate adaptation.
The Fx invocation must run outside the serialized ios_system command worker to avoid waiting
on its own queue; remaining process-global state still needs review before
agent tool execution is enabled.

The adapter resolves relative working directories in the calling thread and
accepts directory-handle cwd by taking its absolute path. This preserves
symlink/parent traversal when resolving relative paths, but does not preserve
directory identity if it is renamed between dispatch and execution: the C job
API still takes a path, not an owned directory descriptor.
Both Fx simulator tests passed with this implementation in
`build/ios-fx-cwd-paths.xcresult`. The dispatch probe reads a workspace-relative
file via a directory handle and relative cwd, verifies `link/..` follows the
symlink target's parent, rejects a missing cwd without running the command,
and checks that the host cwd is restored. This is adapter coverage, not
foreground agent-tool coverage.
The device Fx framework also built with these changes
(`build/ios-fx-cwd-device-framework.log`, Mach-O platform `IOS`); physical-iPad
execution remains unverified.

The local `fx-ios-direct-executor.patch` connects Fx's real admission planner
and read-only foreground executor to the embedded job runtime when both process
and pipeline callbacks are configured. Direct plans bind known canonical
utility paths to their bundled command names, retain Fx's sanitized environment,
output projection, 64 KiB byte budget, callbacks, and result formatting, and
cancel through job hooks instead of process-group signals. Simulator coverage
verifies native `pwd`, `ls`, `wc`, and `printf`.

Multi-stage direct plans additionally require the metered pipeline callback.
The host charges each intermediate relay chunk against Fx's shared budget
before forwarding it; Fx's output workers charge final stdout and combined
stderr against that same budget. All stages run in one host job, avoiding the
deadlock that can occur when stages separately queue behind each other on
Berrry's serialized command queue. Without metering, multi-stage plans remain
unsupported. The approved-shell executor in
`core/permissions/sandbox.zig` also still needs its process-group and shell
bootstrap assumptions adapted before general agent command execution is enabled.

The headless Fx path had a separate app-wide signal assumption: `fx ask`
installed a SIGINT handler and could redeliver SIGINT during scope teardown.
`fx-ios-headless-cancellation.patch` bypasses both operations for library builds,
while retaining executable behavior. `berrry_fx_cancel_ask()` atomically requests
cancellation through the same flag consumed by the headless agent runtime. It is
for an active ask interrupt scope; scope installation resets that flag, so this
is not yet a cancellation latch for the whole invocation startup interval.

`fx-ios-detached-io.patch` (fx v0.0.20) keeps an invocation's `std.Io.Threaded`
alive for threads that outlive it. A gateway connection open runs on a detached
thread so a request can walk away from a stuck lookup (`OpenJob` in
`src/gateway/client.zig`), and so does the pool warm-up. A process ends with
them; an embedded `fx acp` that ended on EOF freed its `Threaded` under them,
and the open's later `Select` cancel walked the joined workers' dead stacks
(SIGSEGV in `Io.Threaded.Group.waitForCancelWithSignaling`, seen on the iPad in
`testEmbeddedACPInIOSApp`). The patch counts those threads; the invocation's
`Threaded` is now heap-allocated and freed at the end only when none is left
after 2 s, otherwise it stays allocated for them (one leaked worker pool).

The diagnostic `berrry_fx_interrupt_probe` exercises that production scope and
its redelivery teardown path. The host test records six signal dispositions,
observes them while the scope is active and after teardown, requests cancellation
from a separate pthread, and alternates cancelled and uncancelled scopes. This
checks the signal/cancellation boundary, not model streaming or a complete ask
run. Those remain required before shipping the agent.

The first probe failed because the new exports were absent: `git apply` had
silently skipped the `diff --git` patch inside an archive beneath the enclosing
checkout. The Fx build probe now initializes an isolated Git repository before
applying patches, and framework packaging requires the run/cancel/probe exports.
Applying all four Fx patches to a fresh pinned archive verified the new source
is present. The temporary source directory is retained for build diagnostics.

Both corrected framework builds completed and passed the new export gate
(`build/ios-fx-headless-fixed-{simulator,device}.log`). However, the full signal
invariant is **not passing**: `build/ios-fx-headless-final.xcresult` passed the
four existing Fx tests but failed the new test's signal-preservation assertion
on all four scope iterations. Expected cancellation statuses (130/0/130/0) did
pass. A diagnostic rerun in `build/ios-fx-headless-signals.xcresult` identified
SIGPIPE: Zig 0.16's `std.Io.Threaded.init` installs its own process-wide handler
before the headless scope, independently of Fx's SIGINT handling. The backend
also installs SIGIO and uses `pthread_kill(..., SIGIO)` to interrupt blocked
syscalls. Simply disabling handler installation would make cancellation unsafe.
The failing regression is intentionally retained as an outstanding integration
gate; Fx remains test-only. An event-driven Darwin I/O backend (Zig's Dispatch
or Kqueue implementation) is a candidate to investigate, including its thread-
local directory behavior and compatibility with the existing process adapters.
This turn did not verify a complete model/tool loop or real-device execution.

Inspection of the pinned Zig backends ruled out a drop-in switch: Dispatch's
network vtable returns unavailable, while Kqueue's cancellation and task-group
functions still contain TODO panics. Neither currently preserves the required
agent networking/concurrency behavior without additional implementation.

`hosts/ios/CommandIO.{h,c}` provides a host-side stream adapter for the embedded
Fx backend. `berrry_io_read/write` return POSIX errors and byte counts, poll stream
readiness every 25 ms, and consult a caller cancellation callback. Writes use
per-send MSG_NOSIGNAL for sockets and Darwin's per-descriptor F_SETNOSIGPIPE
protection for other streams. Calls temporarily enable
O_NONBLOCK and restore it plus the descriptor's original SIGPIPE setting. The
caller must exclusively own operations on the fd and any duplicates sharing its
open-file status for the duration of a call. These functions must therefore be
integrated with explicit ownership/serialization. Regular-file kernel I/O remains cooperatively, not forcibly, cancellable.

The initial socket-fill fixture blocked in `sendto` despite MSG_DONTWAIT;
`build/ios-command-io-sample.txt` located the blocked setup call. The fixture and
adapter now use actual descriptor nonblocking mode. Another check demonstrated
that Darwin adds an internal bit to F_GETFL after even an ordinary pipe write;
tests compare public flags instead of treating that kernel bookkeeping as a
restoration failure. All 34 native tests passed in
`build/ios-command-io-final.xcresult`, including cancellation of blocked socket
reads/writes, pipe payload/EOF, broken-pipe EPIPE without a signal, restored flags,
seven unchanged app signal dispositions, and invalid/pre-cancelled operations.
The signed iPad app built in `build/ios-command-io-device.log`. This initial
host-adapter result did not cover the Fx backend; the subsequent integration
result below supersedes its signal-isolation failure.

`zig-ios-embedded-io.patch` now adapts an isolated copy of Zig 0.16's threaded
backend for iOS library builds. Initialization skips global signal handlers;
cancellation never sends SIGIO into the host. File stream reads/writes resolve
`berrry_io_read/write` from the app, mapping host errors and short transfers back
to Zig I/O semantics. Their cancellation callback consults the current Zig task.
Berrry exports these callbacks explicitly. Descriptor ownership remains subject
to the CommandIO contract above; this is not yet a general safe arbitrary-Fx-path
claim. Network stream reads/writes now also use the host callbacks, including
SO_RCVTIMEO/SO_SNDTIMEO deadlines measured with a monotonic clock. Network EOF
returns zero bytes, while file-stream EOF maps to EndOfStream. Unadapted blocking
operations, especially network connect and DNS, still need cancellable adapters
before general agent use.

`prepare-fx-zig-library.py` copies the standard library into each ignored build
source directory, checks the pinned upstream Threaded.zig SHA-256, then patches
that copy. Remaining toolchain resources are linked read-only into that tree.
The installed Zig source hash was verified unchanged after building.

All five Fx simulator probes passed in `build/ios-fx-native-io-tests.xcresult`,
including the previously failing scope test, now extended to seven signals
including SIGIO. Cancellation states alternate 130/0/130/0 through a separate
requesting pthread without changing app signal dispositions. ACP startup,
process dispatch, foreground admission, output metering and cancellation probes
also pass with the adapted stream backend. This supersedes the prior failing
signal result for this candidate; model streaming and a complete agent/tool loop
remain unverified, and the Fx framework is still test-only.
The final combined simulator run passed all 40 tests (34 native, one expanded
shell probe, five Fx probes) in `build/ios-fx-native-io-combined.xcresult`.
Both framework builds completed; the signed combined iPad test build passed
in `build/ios-fx-native-io-device-tests-build.log`. Its run specification is
`build/ios-native-io-device/Build/Products/BerrryRuntime_iphoneos18.2-arm64.xctestrun`.
The older physical-device test process was polled live and still has not passed
preflight. The fresh product has not been executed on the iPad.

The subsequent network-vtable integration passes all 41 combined simulator
checks (34 native, one shell, six Fx) in
`build/ios-fx-network-nosignal.xcresult`. The new probe uses real Zig futures and
`netRead`/`netWrite`, covering stalled read/write cancellation, socket payloads,
EOF, disconnected writes, TCP receive timeout and reuse after timeout. Seven
application signal dispositions and public descriptor flags stay unchanged.

The first attempts exposed two Darwin details. Ordinary socket writes add an
internal F_GETFL bookkeeping bit, so restoration checks compare public flags
and the SIGPIPE setting separately. More significantly, F_SETNOSIGPIPE can
return EINVAL after peer disconnection. Socket writes now use MSG_NOSIGNAL;
other stream writes retain descriptor-level protection. A standalone host
reproduction completed 1,000 closed-peer read/write cycles with EOF/EPIPE after
the fix. Prior failed results are retained in `ios-fx-network-combined.xcresult`
and `ios-fx-network-final.xcresult` under `build/`.

Both Fx framework builds succeeded, and the updated signed combined iPad test
build passed in `build/ios-fx-network-nosignal-device-build.log`, using the
`build/ios-native-io-device` run specification above. This is build evidence,
not a physical-device runtime pass: the older device test process remains live
at Xcode preflight. Connect/DNS cancellation, full model streaming/tool execution,
and general agent integration remain incomplete; Fx is still test-only.

IP connection setup now uses `berrry_io_connect`: temporarily set O_NONBLOCK,
start connect once, poll readiness/cancellation, and inspect SO_ERROR before
reporting success. It restores public descriptor flags on return. The caller
must close the socket on any error, including timeout/cancellation, because a
kernel handshake may still be pending; the Zig path does this via errdefer.
The embedded IP-connect vtable accepts duration/deadline timeouts instead of
hitting the upstream POSIX timeout panic. Standalone Zig behavior is unchanged.

All 42 combined simulator checks passed in
`build/ios-fx-connect-runtime.xcresult` (35 native, one shell, six Fx). A full
local TCP listen queue provides a stalled handshake for host-adapter timeout
and cancellation tests. The Fx probe exercises the production Zig IP-connect
vtable against loopback: success, refusal, and an already-expired timeout.
Both simulator/device Fx framework builds and the signed combined iPad test
build succeeded (`build/ios-fx-connect-device-tests-build.log`, run specification
under `build/ios-native-io-device` as above). The older physical-device test
process remains live at preflight; these new binaries have not run on the iPad.
This does not yet test cancellation of a connecting Zig future, external
routing, or IPv6. DNS and Unix-domain connect still use unadapted blocking
paths; the complete model/tool loop and physical-device execution remain
unverified.

The first complete `fx ask` loopback-gateway test exposed two additional runtime
requirements. Dispatch worker stacks (544 KiB in the crash report) overflowed
inside full Fx request setup. Native Fx invocation must use a dedicated thread
with an 8 MiB stack; this is now explicit in `fx-embedded.h` and exercised by the
probe. The initial crash is retained in `build/ios-fx-agent-loop.xcresult` and
`~/Library/Logs/DiagnosticReports/Berrry-2026-10-16-093210.ips`.

After increasing the stack, HTTP connection setup stalled while cancelling its
30-second timeout task. A process sample in
`build/ios-fx-agent-loop-sample.txt` showed the remaining timer in nanosleep.
The embedded Zig backend now computes a clock-specific deadline and sleeps in
at most 25 ms intervals, checking task cancellation each time. This preserves
signal isolation while letting the HTTP race cancel its timer. The read-file
agent loop then passed in 0.112 seconds in
`build/ios-fx-agent-loop-sleep.xcresult`, followed by 43 combined tests in
`build/ios-fx-agent-loop-combined.xcresult`.

The final expanded loop exercises `fx ask --no-save` against a test-only HTTP
gateway hosted inside the same iOS app. The fixture requests read_file, asserts
its unique file contents arrive in the next model request, requests run_command
with a native printf invocation, and asserts its composed output arrives in the
third request before returning final text. Both commands use actual production
Fx dispatch; the native invocation uses Berrry's configured process/pipeline
callbacks. Seven signal dispositions are preserved across the whole invocation.
An initial extension failed because the fixture omitted the required pipeline
callback; it was corrected without changing command permission policy.

All 43 combined simulator tests pass in
`build/ios-fx-agent-native-final.xcresult` (35 native, one shell, seven Fx).
The agent loop itself takes 0.162 seconds. Both framework builds and the updated
signed iPad test build succeeded (`build/ios-fx-agent-native-device-build.log`).
The old physical-device preflight process is still live; the new build has not
run there. This establishes a local HTTP model/file/native-tool loop, not a live
provider/TLS/DNS result. DNS cancellation, approved shell execution, broader
agent tools, cancellation of a full ask, and shipping command/agent integration
remain incomplete. The Fx framework is still confined to the test target.

Full-ask cancellation now has a loopback regression that stalls before HTTP
headers and again after a partial SSE answer. The fixture requests cancellation
from another thread and requires connection closure within two seconds, then
runs a normal file/native-command agent loop against the same loaded library.
The first run closed both connections promptly and recovered, but exposed a
status propagation bug: cli_ask returned 130 while cli_surface reduced all
nonzero results to generic failure 1. The embedded borrowed-stream entry now
preserves the exact ask status with per-thread result storage reset at each
invocation. A subsequent non-ask --version call checks that cancellation status
does not leak across invocations. Standalone CLI status behavior is unchanged.
The initial failing evidence is `build/ios-fx-ask-cancel.xcresult`.

The corrected cancellation/recovery check passes in
`build/ios-fx-ask-cancel-final.xcresult`, with all 44 combined simulator tests
(35 native, one shell, eight Fx). Both stalled response stages now return 130,
close promptly, preserve the seven observed signal dispositions, and permit
subsequent non-ask and full agent invocations. This covers cancellation after
request startup; cancellation before the headless scope is installed still
needs a job-lifetime latch before production integration.

A fresh physical-device check at 09:44 mounted the developer image successfully
and found Berrry running (PID 872), recorded in
`build/ios-current-device-pid.log`. The old Xcode process was still stuck on its
08:08 preflight message. It was explicitly cancelled so a current test product
can be attempted; the old "locked" report is not current evidence of device
state.

The current signed combined test build passes in
`build/ios-fx-ask-cancel-device-build.log`. A new physical-iPad run using that
product is pending in `build/ios-fx-ask-cancel-ipad.xcresult` / `.log`; its fresh
09:45 preflight again reports "device is locked" despite the successful
image mount. No physical-runtime pass is claimed. Keep that live run rather
than restarting solely because observation times out.

Startup cancellation is now covered by `berrry_fx_run_cancellable`, an additive
borrowed-stream ABI. The host owns a sticky per-job flag, passes a nonblocking
predicate/context, and calls cancel_ask only while that same job owns the active
Fx invocation. The entry resets cancellation before checking the predicate;
headless scope installation no longer clears requests received during startup.
Queued-job cancellation must only set that queued job's flag, not cancel a
different active invocation. The original borrowed-stream entry remains
available and retains cancellation arriving after invocation startup.

All 45 combined simulator tests pass in
`build/ios-fx-startup-cancel-runtime.xcresult` (35 native, one shell, nine Fx).
The new test covers already-cancelled entry and a separate pthread cancelling
after entry reset but before scope installation. Both return 130 without a
gateway connection or output, preserve signal handlers, and allow a later
non-ask command and complete file/native-command agent loop. The earlier
startup-latch gap is resolved at the ABI; connecting it to production Berrry
job ownership remains work, along with DNS, broader tools and shipped Fx use.

Both startup-cancellation framework builds and the signed device test build
pass (`build/ios-fx-startup-cancel-device-build.log`). The new run specification
is `build/ios-startup-cancel-device/Build/Products/BerrryRuntime_iphoneos18.2-arm64.xctestrun`.
A separate build directory preserves the older bundle owned by the still-live
physical test pending at preflight. The new product has not executed on iPad.

`BerrryCommandJob.startEmbeddedArguments` now supplies the agent scheduling
path. It reuses job argv/environment/cwd validation, streams, completion and
latched cancellation, but runs agents on a separate serialized queue with an
8 MiB thread per invocation. It does not occupy the ios_system command queue,
so a model-requested child command can execute while its parent waits. Agent
runners borrow the worker descriptors and read the copied job environment;
thread-local cwd is restored before the thread ends. Native commands continue
to share the existing serialized ios_system session.

The optional cancellation hook is attached only while that job owns the agent
runtime and detached under the same lock used by cancel. Queued cancellation
never calls another invocation's hook, and late cancellation cannot reach the
next owner. Runners must still check the job's sticky flag at entry; Fx uses
its new run_cancellable ABI for that race.

The full Fx gateway fixture now runs through this production job API, including
file reads, real native printf output returned to the model, and cancellation
before headers or during SSE. All 47 combined simulator tests pass in
`build/ios-fx-job-runtime.xcresult` (37 native, one shell, nine Fx). Additional
native tests verify the 8 MiB stack, child-command progress, cwd/environment,
queued cancellation, late-cancel ownership, and reuse. This establishes the
job integration path; Fx loading/registration and terminal dispatch are not yet
shipped, and live DNS/TLS/provider behavior remains unverified.

The signed device test build also passes (`build/ios-fx-job-device-build.log`),
with its run specification under `build/ios-embedded-job-device/Build/Products/`.
The older physical-iPad run was polled live and remains at its 09:45 preflight;
its bundle was preserved in a separate build directory. No new physical-device
runtime result is claimed.

`hosts/ios/CommandFx.{h,m}` now owns Fx loading and job setup, previously duplicated
inside the gateway test. `BerrryStartFxCommand` accepts exact argv, cwd, complete
environment and the bundle owning FxEmbedded.framework. It checks the embedded
ABI, keeps the framework loaded, configures process/pipeline callbacks only on
the serialized agent queue, and bridges job cancellation to the cancellable
Fx entry. Per-invocation cancellation binding prevents a queued job from
signalling the currently running Fx invocation.

The backend accepts ask, acp, --help and --version; unadapted interactive entry
modes return ENOTSUP. Missing packaged Fx returns ENOENT with an explicit error.
The regular app does not yet bundle/register Fx, so this is the reusable native
backend rather than a claim that terminal dispatch or live provider use ships.
The gateway fixture now calls this API directly; the custom test-side loader,
argv/environment conversion and process-hook setup have been removed from that
flow. All 47 combined tests pass in `build/ios-fx-backend-runtime.xcresult`.

The backend's signed device build passes in
`build/ios-fx-backend-device-build.log`, with a separate test product under
`build/ios-fx-backend-device/Build/Products/`. The older physical test remains
live at preflight; its run/bundle were left intact. No physical-device pass is
claimed for this backend yet.

HTTPS trust now uses iOS system policy through `CommandTLS.{h,m}` and the
pinned `zig-ios-platform-trust.patch`. Zig 0.16's CA rescan is a no-op for iOS;
Apple's root-certificate export API is unavailable there. For embedded iOS TLS
connections using the normal CA-bundle policy, the patch submits the complete
server DER chain and hostname to Security.framework. SecPolicyCreateSSL and
SecTrustEvaluateWithError must succeed before accepting the leaf. No custom
anchors are installed, network certificate fetching is disabled, and Zig still
checks the leaf hostname, handshake signatures and peer possession of its key.
Missing host bridge or failed platform trust fails closed. Other build targets
and explicit non-bundle TLS policies are unchanged. The preparation script
checks the original TLS source SHA-256 as well as Threaded.zig before patching.

The regular suite passes 49 tests with one external probe intentionally skipped
in `build/ios-fx-platform-trust-runtime.xcresult`. New tests reject a generated
untrusted self-signed server certificate, malformed DER, empty chains and
missing/NUL-containing hostname identity. The self-signed DER fixture is test
material only; its generated private key is not packaged or tracked.

The opt-in production `fx ask` HTTPS probe also passes in
`build/ios-fx-live-https.xcresult` (0.368 seconds). It runs from an empty temporary
workspace with a deliberately invalid API key, no inherited credentials and
keychain access disabled. The real gateway returns HTTP 401, confirming native
DNS resolution, TLS trust/handshake and HTTP transport in the simulator without
an authenticated model invocation. It does not prove DNS cancellation, a live
model/tool turn, or physical-device trust-store behavior.

To opt in, build the BerrryFx scheme for testing, copy its xctestrun alongside
the original, set the FxProbeTests EnvironmentVariables entry
`BERRRY_LIVE_GATEWAY_TEST=1`, then run test-without-building with
`-only-testing:FxProbeTests/FxProbeTests/testLiveGatewayHTTPSRejectsPlaceholderCredential`.
The generated example is
`build/ios/Build/Products/BerrryFxLive_iphonesimulator18.2-arm64.xctestrun`.
Never substitute a real user credential into this rejection test.

Both Fx frameworks and the signed combined device test build pass with the
trust bridge (`build/ios-fx-platform-trust-device-build.log`), using the separate
`build/ios-platform-trust-device/Build/Products/` run specification. The existing
physical-iPad test handle remains live at its earlier preflight; no device pass
is inferred from the simulator HTTPS result.

DNS lookup now uses `CommandDNS.{h,c}` through the embedded Threaded patch.
CFHost resolution is scheduled asynchronously on the calling worker's run loop
in a private mode; cancellation is checked between runs of at most 25 ms.
Before returning, the bridge detaches its stack context, cancels resolution,
unschedules the host, and releases it. No detached getaddrinfo worker or app-wide
signal is used. IPv4/IPv6 filtering and the requested port are preserved;
receiver errors propagate and Zig queue cancellation is retained. The bridge
returns addresses only: it does not manufacture canonical-name output. Unix-domain
connect cancellation is still unadapted.

The native resolver tests pass in `build/ios-dns-native.xcresult` (42 tests,
zero failures). They cover localhost IPv4/IPv6 and ports, cancellation before
start and immediately after scheduling, forty cancel/cleanup cycles followed
by successful resolution, rejected arguments, and receiver-error propagation.
These are not a proof of cancellation during a physically stalled DNS server;
the scheduling/cleanup boundary is tested deterministically.

The combined simulator suite passes 52 tests with one opt-in test skipped in
`build/ios-dns-runtime.xcresult`. Running that external test explicitly also
passes in `build/ios-fx-dns-live-https.xcresult`: the actual Fx command resolves
the gateway through the new bridge, completes trusted HTTPS, and receives the
expected HTTP 401 with the deliberately invalid key (0.268 seconds). No real
model credential or model invocation is used.
The device Fx framework and signed combined test build also succeed with DNS
bridging (`build/ios-fx-dns-device-framework.log`,
`build/ios-dns-device-build.log`). These are build checks; the physical-device
test remains waiting at its existing Xcode preflight.

Unix-domain connections now use the same cancellable, nonblocking host bridge
as IP connections. The Zig patch preserves Unix path/permission error mappings
and closes a failed or cancelled socket through its existing error cleanup.
Native tests cover cancellation before connecting and immediately after success,
flag restoration, peer EOF after caller cleanup, and missing-path errors. The
new Zig-vtable probe connects twice to an app-local socket and checks missing
paths before/after unlink. This supersedes the earlier Unix-connect gap notes;
it does not claim all remaining filesystem operations are interruptible.

The combined simulator suite passes 59 tests with one external probe skipped
in `build/ios-unix-runtime.xcresult`. The host-only I/O suite also passes in
`build/ios-unix-host.xcresult`. Both Fx frameworks build successfully. A fresh
physical-iPad status check mounts its developer disk image and finds Berrry
running (PID 912, `build/ios-unix-current-device.log`), but the existing Xcode
test process still reports locked-device preflight; that is not device test
execution evidence.

The signed build with Unix-connect support succeeds in
`build/ios-unix-device-build.log`. Direct `ios-deploy` installation to the target
Air 5 (`$IPAD_UDID`) then reports InstallComplete for the current
app in `build/ios-unix-ipad-launch.log`. Launch is rejected by debugserver because
the device was not or could not be unlocked; no physical runtime pass is claimed.
The older Xcode preflight process (PID 40363) was explicitly interrupted after
this successful installation so it cannot later reinstall its obsolete test
bundle. This is a deliberate replacement of installed artifacts, not treating
an observation timeout as process completion.

The shell integration investigation now has a reproducible build probe:
`bash tools/ios/probe-dash-native.sh iphonesimulator` (or `iphoneos`). It
archives pinned `holzschu/dash_iOS` commit
`3da49bb7ac15458ea4f554b589dde5197816f6ba` into a fresh ignored build directory,
regenerates its build system with Autoconf/Automake, disables job control and
libedit, and links against our existing command framework. Autoconf and
Automake must be installed on the build machine. This is a candidate shell,
not a normal app dependency or an enabled terminal command. The probe packages
`dash.framework` for the optional `BerrryDash` test scheme only.

The simulator build succeeded (`build/ios-dash-simulator-probe.log`), with
Mach-O platform `IOSSIMULATOR`, arm64, minimum iOS 16.0. Source and imported
symbol inspection found real integration work still required. The device
build also succeeded (`build/ios-dash-device-probe.log`), with Mach-O platform
`IOS`, arm64, minimum iOS 16.0; these initial artifacts were not executed.
Upstream `cd.c` calls
process-wide `chdir`, `trap.c` installs signal handlers, and the `umask`
builtin changes process-wide state. The binary also imports `fork`; its
remaining call paths need auditing, even with `JOBS=0`. The iOS branch of
`evalbackcmd` evaluates command substitution before returning the pipe's read
end, which needs large-output/deadlock and stream-lifetime tests. Shell state
reset, cancellation of builtin loops, and concurrent/nested shell instances
also need runtime validation. Do not expose this unmodified shell to agent
execution or infer shell parity from a successful cross build.

The probe now applies `dash-ios-directory.patch` with the shared
`tools/ios/dash/berrry_dash_directory.h` adapter. It opens the requested
directory and calls our patched `ios_fchdir`, updating both the thread's cwd
and the command session inherited by nested commands. Failed opens preserve
the previous directory and errno. The source archive is initialized as its
own Git repository before applying patches; otherwise Git can discover the
enclosing checkout and silently skip the patch. Both patched cross builds
passed (`build/ios-dash-directory-{simulator,device}.log`), including a symbol
gate rejecting a libc `chdir` import and requiring `ios_fchdir`.

Two simulator tests passed in `build/ios-dash-directory-nested-tests.xcresult`.
They exercise the exact adapter within a command job, check relative paths,
missing directories and regular files, confirm a nested native `cat` reads
from the changed directory, and verify the main thread, an unrelated worker,
and the following job retain their own directories. This validates the
directory adapter, not execution of the complete shell.

The subsequent `dash-ios-signals.patch` disables host signal setup/ignore
operations in the iOS build, removes process-directed SIGINT raising from
the interrupt error path, and rejects non-EXIT `trap` requests with a nonzero
status and an explicit diagnostic. EXIT traps remain shell-local. Both cross
builds passed (`build/ios-dash-signals-{simulator,device}.log`); an import gate
rejects `signal`, `sigaction`, or `raise` in the candidate binary.

`BerrryDash` now embeds the candidate framework only in `DashProbeTests` and
loads its entry point into a registered test command. Its actual-shell
simulator test passed (`build/ios-dash-signals-runtime.xcresult`): a script
sets an EXIT trap, observes status 1 for an INT trap, changes directory, runs
`pwd`, and exits 7 while emitting the EXIT trap output. The test compares
host handler pointers, flags and masks for INT, QUIT, TERM, PIPE, HUP and CHLD
before and after, and verifies the host cwd is unchanged. This is one shell
invocation; it does not yet prove repeated/nested shell state isolation,
pipeline and substitution correctness, cancellation, umask isolation or
physical-device execution. These remain required before enabling agent shell
execution.

Repeated-shell validation exposed a hang when the test retained a `dlopen`
handle and invoked `main` again: dash's static variable table is not designed
to be initialized twice in the same loaded image. `DashProbeTests` now
registers the framework path and entry directly through `addCommandList`,
letting ios_system load and release it per invocation. Four serial runs pass
with that lifecycle (`build/ios-dash-repeat-loader.xcresult`); do not retain
the framework or cache its entry point across jobs. This evidence applies to
serial simulator jobs, not simultaneous or nested shells or device unloading.

The additional `dash-ios-environment.patch` changes generated initialization
to read `environmentVariables(ios_currentPid())` and copy each imported value
into shell-owned storage. It no longer imports libc's host `environ` on iOS.
Both cross builds passed (`build/ios-dash-environment-{simulator,device}.log`).
The expanded actual-shell test passed in
`build/ios-dash-repeat-environment.xcresult`: the initial job receives its
explicit token and excludes a host-only sentinel; three following jobs receive
their new token and have no leaked variables, exports, aliases, options or
EXIT traps. The signal-handler and cwd assertions still pass. Unloading resets
image globals but does not by itself prove heap or descriptor cleanup; those
resource lifetimes, nested shells, cancellation, umask and pipeline/substitution
semantics remain integration requirements.

`dash-ios-cancellation.patch` now resolves the exported
`berrry_command_cancelled` hook and checks it on entry to `evaltree`. This
covers builtin-only loops and function evaluation without native process
signals. Cancellation raises the shell's exit exception with status 130;
subsequent evaluation of an EXIT trap is also interrupted, so a trap cannot
restart an infinite loop. Normal exits still execute EXIT traps. Without the
required host hook, evaluation exits 126 instead of silently running without
cancellation support. This does not interrupt long parsing/expansion work or
native commands that have no cancellation hook.

Both candidate cross builds passed
(`build/ios-dash-cancellation-{simulator,device}.log`). The actual-shell test
passed in `build/ios-dash-cancellation-tests.xcresult`, retaining the earlier
signal/cwd/environment/repeated-run assertions and additionally cancelling a
live `while :; do :; done` loop and a shell function containing that loop.
Both runs first emit a readiness marker, remain active until cancellation,
then finish with status 130 despite having an infinite-loop EXIT trap. A final
shell invocation prints `recovered` and exits zero. This is simulator evidence;
device execution and cancellation of pipelines/substitutions remain open.

Streaming tests then reproduced a deadlock with
`v=$(cat large.txt)` for a 131,072-byte file
(`build/ios-dash-stream-baseline.xcresult`). Native `cat | wc` and builtin
`printf | wc` pipelines and a small substitution had already completed; the
large substitution filled the capture pipe while evaluation waited for the
writer, before expansion could read it.

`dash-ios-substitution.patch` replaces the iOS synchronous capture pipe with
an anonymous `tmpfile`, flushes and rewinds it, and transfers a duplicated
read descriptor to expansion. A local exception handler restores stdout and
the enclosing handler and closes the capture before propagating shell errors
or cancellation. This removes the pipe-capacity dependency without introducing
real child processes. Both cross builds passed
(`build/ios-dash-substitution-{simulator,device}.log`).

The expanded actual-shell test passed in
`build/ios-dash-substitution-large-builtin.xcresult`, covering the previous
checks plus native and builtin pipelines, small substitution, trailing-newline
trimming, 128 KiB native and builtin substitution output, nested substitution,
and cancellation of an infinite loop inside substitution followed by recovery.
This fixes capture transport, not full subshell semantics: variables, cwd,
options, traps and explicit `exit` inside substitution still need isolation and
validation. Temporary-file quotas, heap/descriptor lifetime checks, larger and
compound pipelines, pipeline cancellation and device execution also remain open.

`dash-ios-heredoc.patch` now replaces the iOS here-document pipe/fork writer
with an anonymous temporary input file. It expands unquoted documents using
dash's existing expander, writes and rewinds the content, and transfers a
duplicated descriptor to redirection while closing its own stream. Empty and
large documents use the same path. A build gate checks that `redir.o` no longer
references `forkshell`, `fork` or `vfork`; this does not claim that all remaining
fork-dependent shell constructs have been ported.

Both cross builds passed (`build/ios-dash-heredoc-{simulator,device}.log`).
The full current probe test passed in `build/ios-dash-heredoc-tests.xcresult`,
including a literal quoted delimiter, variable and command expansion for an
unquoted delimiter, `<<-` tab stripping, an empty document, a 128 KiB body
counted by native `wc`, and two sequential native `cat` commands with separate
here-documents. Existing stream, cancellation, repeated-run and host-isolation
checks also passed. Temporary-storage limits and complete shell state/resource
isolation remain required before enabling the shell outside this test bundle.

The descriptor stress probe first exposed an embedded-command lookup gap:
dash searched PATH for executable files and could not find a test command
registered only in ios_system. `dash-ios-registry.patch` now recognizes
`ios_executable(name)` after checking shell functions and builtins, before
filesystem PATH search. Existing file-path execution still follows upstream
logic and needs a separate compatibility review. With registry lookup fixed,
40 iterations of substitution plus here-document input and output redirection
grew open descriptors from 107 to 187
(`build/ios-dash-descriptor-registry.xcresult`).

`dash-ios-redirection-cleanup.patch` fixes that leak: upstream saved duplicates
of the original descriptors but excluded their cleanup on iOS. The patch
continues to avoid restoring host stdio with dup2, while closing the saved
duplicates at the end of their scope. Both cross builds passed
(`build/ios-dash-redirection-cleanup-{simulator,device}.log`). The full probe
passed in `build/ios-dash-descriptor-fixed.xcresult`; the 40-iteration check
allows at most four extra descriptors for unrelated UIKit/XCTest activity,
instead of accepting growth proportional to iterations.

The stream cases now use a nonexistent PATH directory and include a JS command
with the literal argument `literal | $HOME`. Native pipelines, substitutions,
here-documents and JS dispatch all pass through registry lookup. This does not
prove general WASM-from-shell behavior, complete fd cleanup under exceptions,
heap cleanup, or full process/subshell semantics; those remain open.

Shell-to-command environment tests found that `export` and command-local
assignments were absent from JS children
(`build/ios-dash-child-env-baseline.xcresult`). The shell kept those variables
internally but called `ios_execv`, which reused the initial job environment.
`dash-ios-child-environment.patch` changes ordinary external-command launch to
`ios_execve(..., environment())`, passing dash's current exported variables.
The existing shell local-variable scope continues to undo temporary assignments
after the command completes.

Both cross builds passed (`build/ios-dash-child-env-{simulator,device}.log`).
The complete current probe passed in
`build/ios-dash-child-env-native-js.xcresult`, including native `printenv` and
JS commands observing an exported value, a temporary override, the original
value again, and removal after `unset`, with no filesystem executables on PATH.
The earlier shell behavior and descriptor stress checks remain passing. This
does not yet validate concurrent per-stage pipeline environments, WASM child
environment behavior, or the separate `exec` builtin's replacement semantics.

The next pipeline-environment regression initially **failed**:
`build/ios-dash-pipeline-env-baseline.xcresult`. Its upstream stage runs native
`printenv` with `BERRRY_CHILD=left`; its downstream native fixture consumes
stdin to EOF before reading `ios_getenv("BERRRY_CHILD")`, so the check cannot
pass merely because the downstream stage read its environment early. The
downstream stage is assigned `BERRRY_CHILD=right`, but output was `left:left`
instead of `left:right`. The assertion remains in `DashProbeTests`; the fix and
subsequent verification are described below.

Source inspection identifies the mechanism: `libc_replacement.c` uses a
process-global `current_pid` and environment arrays indexed by it, while dash's
`evalpipe` calls `ios_fork` once for the whole pipeline and installs each stage's
environment through `ios_execve`. Later stages overwrite storage visible to
already-running commands. The next runtime change must give each stage owned
environment storage and preserve nested dispatch, mutation, cleanup, and live
terminal-size behavior. Serializing pipeline stages would deadlock bounded
pipes and is not an acceptable substitute for independent environments.

The combined ios_system argv/runtime patch now gives explicit `ios_execve`
launches owned environment snapshots. The calling thread temporarily installs
the supplied environment for dispatch; each command thread receives a deep
copy, uses it for environment reads, mutation and enumeration, and frees its
current allocation at completion. Nested commands inherit a snapshot. The
project-owned `tools/ios/runtime/berrry_scoped_environment.h` implements the
storage, and the framework build copies it into the pinned source tree.
Snapshot lookup does not depend on the mutable global pseudo-PID. Allocation
failure prevents execution with status 126. Ordinary root commands retain the
existing session environment path; live terminal size still comes from the
existing job callback rather than frozen COLUMNS/LINES strings.

`BerrryRuntime` combines the native, dash and Fx test bundles for verification.
All 30 simulator tests passed in `build/ios-runtime-scoped-env-final.xcresult`:
25 native runtime tests, the expanded actual-shell probe, and four Fx probes.
The shell checks now include the originally failing delayed-read pipeline,
three stages with separate values, a downstream stage mutating its environment,
and a scoped JS command dispatching native `printenv`. Existing live-size,
cancellation, mixed-runtime pipeline, descriptor stress and Fx metering checks
also passed. Device frameworks built successfully
(`build/ios-scoped-env-final-device.log`). Reapplying all four command-framework
patches to the pinned source reproduced all 22 modified files exactly.
This establishes the checked explicit-launch environment behavior, not complete
shell/subshell isolation, all legacy pseudo-process semantics, heap lifetime
proof, or physical-device runtime execution.

The shell probe now bundles project-owned WASI fixtures, including
`NativeTests/Fixtures/environment.wat` (regenerate its binary with `wat2wasm`).
It exercises `environ_sizes_get`, `environ_get` and `fd_write` rather than a
mock host API. `build/ios-dash-wasm-shell.xcresult` passed the full expanded
shell probe: WASM receives a command-local environment value, JS → WASM →
native `cat` preserves text, and native `cat` → WASM → JS transfers 128 KiB
through shell-created pipes with a nonexistent filesystem PATH. The previous
environment, cancellation, descriptor and shell checks also pass. This is
simulator integration evidence for all three execution backends, not proof
of every WASI feature or complete Unix shell behavior.

The current combined signed device test build succeeded
(`build/ios-runtime-current-device-build.log`). A targeted read-only device
check found Berrry running as PID 858 on the intended iPad and mounted the
developer disk image (`build/ios-current-ipad-check.log`). The subsequent
`BerrryRuntime` test run reached Xcode preflight but is waiting for
“Unlock iPad to Continue” (`build/ios-runtime-current-ipad.log`); no device
test execution is established by the build or PID check. Check that live run
before starting another test invocation.

Further substitution tests found an output-length-dependent status bug:
`v=$(printf text; false)` returned zero, whereas empty output and output exactly
one read buffer long returned one
(`build/ios-dash-substitution-status-baseline.xcresult`). The expansion reader
closed its descriptor after a short read, then only assigned `back_exitstatus`
when that descriptor was still open. `dash-ios-substitution-read.patch` now
records status regardless of descriptor state. It also removes the iOS
zero-timeout `select` path and its dynamically allocated fd-set buffer: captures
are completed seekable files and should simply be read to EOF.

Both shell builds passed
(`build/ios-dash-substitution-status-{simulator,device}.log`). The full expanded
shell probe passed in `build/ios-dash-substitution-status-fixed.xcresult`,
including empty, short and 128-byte failing substitutions plus conditional
branching on their status. This fixes result propagation, not variable/cwd/trap
isolation or explicit `exit` semantics inside substitutions. The device run
above remains a separate pending verification of its previously signed build;
this newer candidate has simulator evidence only.

`dash-ios-substitution-variables.patch` adds a variable/option journal around
command substitution. It allocates the complete journal before changing any
variable flags, protects parent values using dash's existing local-variable
restoration machinery, removes variables created by the substitution, and
restores original values, export/readonly flags and shell options on return
or exception. Nested function/command scopes are unwound before restoring the
snapshot. Snapshot scopes are explicitly marked so they do not accidentally
make `local` valid outside a shell function.

Both shell cross builds passed (`build/ios-dash-subvars-final-{simulator,device}.log`).
The full expanded probe passed in `build/ios-dash-subvars-final.xcresult`, adding
parent-variable assignment/unset checks, newly created readonly variables,
export/readonly flag restoration, nested substitutions, shell-option restoration,
interaction with function-local variables, and rejection of `local` outside a
function. Existing cancellation-inside-substitution and subsequent recovery
checks also pass. This is variable/option isolation only: cwd, aliases, function
definitions, positional parameters, traps, explicit `exit` and parenthesized
subshell behavior still need their own state isolation and tests. The shell
remains confined to its optional test bundle.

`dash-ios-substitution-directory.patch` now saves an open descriptor for the
current directory and copies dash's logical/physical path caches before
evaluating a substitution. Restoration calls the session-aware `ios_fchdir`,
closes the saved descriptor, restores the caches and invalidates command-path
cache entries. The variable journal then restores PWD/OLDPWD with their original
flags. Normal restoration failure aborts evaluation with a diagnostic rather
than continuing in the child directory; exception paths also attempt restoration
and release the snapshot before propagating the exception.

Both shell cross builds passed (`build/ios-dash-subdir-{simulator,device}.log`).
The full probe passed in `build/ios-dash-subdir-tests.xcresult`, adding parent
PWD/OLDPWD preservation, nested directory changes, relative native file access
after substitution, and logical versus physical `pwd` behavior through a
symlink. The descriptor stress test still passes with directory snapshots in
each substitution. This extends substitution isolation to cwd; aliases, function
definitions, positional parameters, traps, explicit exit semantics and
parenthesized subshell execution remain unfinished. Physical-iPad execution
has not been established for this newer candidate.

`dash-ios-substitution-exit.patch` isolates EXIT traps and exit/error handling
inside substitution. The parent's EXIT trap is detached during child evaluation;
the child may register and run its own trap, then the parent's trap and control
state are restored. Explicit `exit` and shell errors become the substitution's
status rather than exiting the parent. A child EXIT trap sees the triggering
status in `$?`; an explicit exit from that trap can override it. Cancellation
still propagates status 130 and suppresses trap evaluation, preserving the
existing bounded-stop behavior for infinite loops.

Both cross builds passed (`build/ios-dash-subexit-final-{simulator,device}.log`).
The full probe passed in `build/ios-dash-subexit-final.xcresult`, including
`$(exit 7)` with subsequent parent output, distinct parent/child EXIT traps,
non-inheritance of the parent's trap, a trap changing status 7 to 9, `$?` inside
the child trap, nested traps with separate statuses, and parent continuation
after a child shell error. Prior cancellation, variable/directory restoration,
mixed-runtime and descriptor checks still pass. Alias/function-definition and
positional-parameter isolation, parenthesized/background subshell semantics,
resource limits and physical-device verification remain unfinished.

`dash-ios-substitution-parameters.patch` now copies positional arguments before
child evaluation while preserving the original argument array and getopts
cursor in the parent. Copies are fully allocated before installing them; the
child's final argument array is freed on return/unwind, then the original
`shellparam` is restored after variable callbacks so OPTIND restoration cannot
erase the parent's position within a bundled option such as `-ab`.

Both shell cross builds passed (`build/ios-dash-subparams-{simulator,device}.log`).
The full probe passed in `build/ios-dash-subparams-tests.xcresult`, adding
`set --`/`shift` isolation, nested positional-argument changes, preservation of
the getopts cursor between `a` and `b` in `-ab`, and argument restoration after
an explicit child exit. Previous cancellation/unwind, trap, cwd, variable and
mixed-runtime checks remain passing. Alias/function-definition isolation,
parenthesized/background subshell behavior and the other outstanding runtime
requirements are still open; the candidate remains test-only.

`dash-ios-substitution-aliases.patch` now detaches the parent's alias table
and installs an independently allocated copy during command substitution.
Existing parent parser references remain valid. Child parser frames are unwound
before their aliases are freed, including after explicit exit or shell errors;
allocation failure leaves the parent table untouched. Nested substitutions each
own their alias scope.

The regression first reproduced leaked alias replacement/removal/creation,
nested changes, and changes surviving child exit in
`build/ios-dash-alias-before.xcresult`. Both platform builds then passed
(`build/ios-dash-alias-{simulator,device}.log`), and the full expanded shell probe
passed in `build/ios-dash-alias-after.xcresult`, including exit/error through
alias-expanded `eval`. Prior mixed native/JS/WASM pipelines, cancellation,
state restoration and descriptor checks remain passing. Function-definition
isolation, parenthesized/background subshell semantics, resource isolation,
and physical-device validation remain outstanding; dash is still test-only.
The earlier physical-device test process was polled live during this work;
Xcode still reports that the destination must be unlocked before launch. That
pending run uses an older signed product and cannot validate this alias patch.

`dash-ios-substitution-functions.patch` now gives substitutions an independent
command table, retaining immutable function bodies through dash's existing
reference counts. Definitions, removals and command-cache changes remain local
to the child. Restoration follows cwd/PATH variable callbacks so those callbacks
cannot invalidate the parent's saved cache. The original command-table lookup
pointer and builtin PATH position are restored too.

The before-patch probe reproduced function redefinition/removal/creation leaks,
nested changes, and deletion of a still-running parent function
(`build/ios-dash-functions-before.xcresult`). Both platform builds passed in
`build/ios-dash-functions-{simulator,device}.log`. The full expanded shell probe
passed in `build/ios-dash-functions-final.xcresult`, covering those regressions,
child function exit, EXIT traps calling child definitions, and restoration after
a readonly-variable error. Existing mixed-runtime, cancellation, alias/variable/
argument/directory and descriptor checks pass. An intermediate run failed only
because the new diagnostic expectation used `readonly` instead of dash's
`is read only`; the final test uses the actual diagnostic. Parenthesized and
background subshell behavior, resource isolation, agent integration and physical
iPad validation remain unfinished. The shell candidate remains test-only.

`dash-ios-subshell.patch` extracts the in-process child scope into a shared
helper used by command substitution and foreground parenthesized groups.
Groups now isolate variables/options, arguments, functions, aliases, directory,
EXIT traps and control state, and return child status without exiting the parent.
Group redirections activate thread streams for the entire group, including
nested commands and EXIT traps. Cleanup unwinds redirection descriptors and
closes unique owned streams while preserving parent streams. Command substitution
continues using a temporary capture file; ordinary groups stream directly.

Before the patch, tests reproduced `(exit 7)` exiting the parent, leaked nested
arguments/functions/traps, and only the first grouped command being redirected;
the heredoc group also caused the old probe to exit unexpectedly
(`build/ios-dash-subshell-before.xcresult`). Both platform cross builds passed
in `build/ios-dash-subshell-{simulator,device}.log`. The expanded shell probe
passed in `build/ios-dash-subshell-after.xcresult`, including nested group output
redirection, heredoc input, explicit child exit, separate parent/child traps,
cwd restoration, conditional/errexit behavior and group-loop cancellation.
Background jobs, grouped pipeline stages, broader descriptor/process-resource
semantics and full agent integration still need work. The candidate remains
test-only, and the pending physical-device run uses an older signed build.
The final combined suite passed all 30 tests (25 native, one expanded shell
probe, four Fx probes) in `build/ios-runtime-subshell-final.xcresult`. Its
40-iteration descriptor check now includes nested redirected groups as well as
command substitution and heredocs.

`BerrryCommandJob.startPipeline` accepts up to 64 arrays of exact arguments.
Only validated command names enter ios_system's pipe parser; argument bytes
are supplied separately with expansion disabled. All stages launch within the
same job, share stderr, and connect stdout to the next stage's stdin. The
structured launcher joins every stage, including intermediate stages that
upstream detached, and returns the last stage's status. A fast downstream
nonzero exit is kept separate from launch failure so upstream stages still run.
Missing registered commands are rejected before any stage launches. This is
not a general shell parser or support for process groups; native CPU loops
still require cooperative cancellation hooks.
All 21 native simulator tests passed in `build/ios-pipeline-streams.xcresult`,
including a 1 MiB native `cat` → WASM → JS pipeline with literal shell
metacharacters/empty arguments, active JS cancellation and subsequent recovery,
joining a delayed middle stage, final-stage `ios_exit(7)` despite other stage
statuses, and missing-command rejection. The device command frameworks built
in `build/ios-pipeline-streams-device-framework.log`; the patches reproduce the
current sources from their pinned upstream revision. Physical-iPad execution is
unverified.

`berrry_process_start_pipeline` now exposes the same operation through the C
process bridge: callers supply stage counts/argv, complete envp, and an absolute
cwd, and receive one handle plus owned blocking stdin/stdout/stderr descriptors.
All stage arrays and strings are copied before return; ordinary cancel/wait
calls apply to the whole job. The optional `berrry_fx_set_pipeline_start`
callback connects Fx's `embedded_process.spawnPipeline` to this entry without
changing the original process callback ABI. All stages currently share one
environment; callers must not collapse differing per-stage environments into
one when adapting Fx's foreground executor. The read-only foreground executor
checks that stage profiles match before submitting the combined job.

`berrry_process_start_metered_pipeline` adds a thread-safe admission callback
for intermediate bytes. Optional relays preserve accounting for both stdio and
raw descriptor writers, including WASM. Returning zero cancels the whole job;
polling relay I/O also responds to explicit cancellation. Every relay is joined
before job completion, so callback context remains borrowed until wait returns.
Fx installs this API through `berrry_fx_set_metered_pipeline_start` and uses its
existing output-budget and cancellation machinery for foreground pipelines.

All 24 native tests passed in `build/ios-pipeline-meter-final.xcresult`, covering
exact counts across two intermediate links, rejection at the byte limit, early
consumer exit, and explicit cancellation while relays wait for input. All four
Fx tests passed in `build/ios-fx-metered-executor.xcresult`, including real
planner/executor pipelines (`printf hello | wc -c`, `ls | wc -l`), rejection
when the metering callback is absent, and a three-stage fixture that accepts
65,536 total bytes but rejects 65,537, counting intermediate and final output.
Pipeline timeout, active cancellation, and subsequent recovery also passed.
The device command frameworks built in
`build/ios-pipeline-meter-device-framework.log`. This is simulator executor
coverage; model-driven execution and physical-iPad verification remain open.
The device Fx library also built with the metered callback export
(`build/ios-fx-metered-device-framework.log`, Mach-O platform `IOS`).

The C bridge passed all 22 native simulator tests in
`build/ios-pipeline-c-bridge-final.xcresult`, including 1 MiB output, copied
argv/environment after caller mutation, active pipeline cancellation, and
reaping. All three Fx probes passed in
`build/ios-fx-pipeline-bridge-final.xcresult`: the Zig adapter ran a JS → WASM →
native pipeline with literal/empty arguments and shared environment, collected
large output, propagated a final-stage error, and cancelled/reaped a job before
successfully running another. Its cancellation probe may cancel a queued job;
active-loop cancellation is covered by the C bridge test. These remain adapter
probes, not model-driven foreground tool execution.
The device Fx framework built successfully with the new pipeline exports
(`build/ios-fx-pipeline-device-framework.log`, Mach-O platform `IOS`). No
physical-device runtime result is claimed.

All four Fx simulator tests passed in `build/ios-fx-foreground.xcresult`,
including the real planner/executor path. Besides native utility execution,
controlled native fixtures verify sanitized environment, accepting exactly
65,536 output bytes and rejecting 65,537, timeout and active cancellation, and
successful native execution afterward. Mutation and redirection
remain outside the direct route. This is real executor coverage through
a diagnostic entry, not a model-generated tool call or a shipped agent UI.
The device Fx library also built and exports the executor probe
(`build/ios-fx-foreground-device-framework.log`, Mach-O platform `IOS`);
physical-iPad execution remains unverified.

Native `printf` is now built from the pinned BSD source into `shell.framework`
and registered in the command bundle. Its mutable formatting state is
thread-local; numeric scratch storage is freed after each invocation. It uses
the job's LC_ALL/LANG and LC_CTYPE/LC_NUMERIC settings through a thread locale,
restoring that locale on return without changing the app's global locale.
Unsupported locale names return an error. Tests cover numeric formatting,
reused formats, positional arguments, `--`, `%b`/`\\c`, binary NUL output,
empty strings, invalid formats, and multiple printf stages. All 23 native tests
passed in `build/ios-native-printf.xcresult`; all four Fx tests passed in
`build/ios-fx-printf.xcresult`, including printf through the real admission and
execution path with literal shell metacharacters. Device command frameworks
built in `build/ios-printf-device-framework.log`; device execution is unverified.

Both existing Fx simulator probes also passed against these command frameworks
(`build/ios-fx-pipeline-regression.xcresult`), covering ACP startup and ordinary
spawn/wait/cancel dispatch; they do not yet invoke the structured pipeline API.

`FxProbeTests/testZigProcessDispatchUsesBerrryJobs` passed in the iOS simulator:
the same Zig `std.process.run` API used by Fx dispatched native `echo`, JS with
inherited job environment, and WASM with EOF input through Berrry. Zig's kill
path cancelled/reaped jobs and a subsequent command succeeded. This test uses
an exported diagnostic entry in the experimental library, not an agent prompt,
and does not prove model-driven tool execution or cancellation after a CPU
loop has started. Both Fx simulator tests passed in
`build/ios-fx-process-adapter.xcresult`. The adapter source is
`tools/ios/fx/embedded_process.zig`, copied into the pinned source during probe
builds. Configure callbacks only between serialized invocations, with no
outstanding children.
The corresponding ARM64 device library also linked successfully; this is
compile evidence only, not a physical-iPad execution result.

Command cwd isolation now uses `pthread_chdir_np` / `pthread_fchdir_np` in the
job worker and ios_system directory operations. Each command thread explicitly
enters its session directory, and cleanup clears thread-local cwd before a
worker can be reused. BSD traversal callers also request `FTS_THREAD_FCHDIR`.
These are Darwin SPI for this sideloaded build, not an App Store compatibility
claim. The SDK exports the symbols; Apple's
[XNU implementation](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c)
shows that `pthread_fchdir_np(-1)` clears thread-local directory state.

Seventeen native simulator tests passed, including a blocked command changing
directory and reading a relative file while UI/observer threads retain their
cwd, subsequent-job directory selection, and `find`, recursive `cp`, and `rm`
over a 128-directory fixture. Both Fx simulator tests still passed afterward.
The device command frameworks also built successfully. Evidence:
`build/ios-fts-cwd.xcresult`, `build/ios-fx-thread-cwd.xcresult`, and
`build/ios-thread-cwd-device-framework.log`. Physical-iPad execution and other
shared state, including upstream bookkeeping, remain to audit.

The command runtime no longer installs crash/SIGPIPE handlers, resets SIGWINCH
on cleanup, or delivers SIGINT/SIGWINCH during cancellation, pager cleanup, or
resize. Adapted `signal` and mutating `sigaction` calls reject with `ENOTSUP`;
read-only `sigaction` queries work. `canSetSignal()` disables guarded native
tool handlers. Jobs use cooperative cancellation and live size queries instead.
This does not isolate native crashes or provide Unix signal semantics, and
unguarded signal-dependent tools still need adaptation.

All 18 native simulator tests passed after these changes, including handler
preservation during a blocked command, after cancellation, and after native
`sort`; existing resize, pipeline, JS, and WASM tests also passed. Both Fx
simulator probes passed, and the device command frameworks built. Evidence:
`build/ios-command-signals-final.xcresult`,
`build/ios-fx-signals-final.xcresult`, and
`build/ios-signal-device-framework.log`. The three command patches also reproduce
the built sources when applied to the pinned upstream revision. Physical-device
execution of these changes is still unverified.

Native framework build: `bash tools/ios/build-command-frameworks.sh
iphonesimulator` (or `iphoneos`) fetches pinned `ios_system` and its Wasm3
submodule, then builds the `ios_system`, `files`, `shell`, and `text` frameworks
for arm64. The SDK's `TargetConditionals.h` is force-included to repair an
upstream missing include in `less`. Products go under
`build/ios-system-products/Debug-<sdk>`. The normal iOS build embeds these four
frameworks and filters the command dictionary to their available commands.
The app links libSystem before ios_system so that ordinary widget engine I/O
does not bind to the command library's thread-local libc replacements.

`js [-e source | file.js] [args...]` is registered as an in-process command.
Each invocation owns a fresh QuickJS runtime with `args`, `env`, `terminalSize()`, `exec`, `print`, and
`readStdin`, `readStdinChunk`, `writeStdout`, and `writeStderr`; it does not share the widget VM or provide Node/Bun APIs. Current
limits are 64 MiB VM memory, 512 KiB JS stack, 16 MiB buffered stdin, and a
30-second bytecode execution deadline. Blocking stdin is not covered by that
deadline, but job cancellation closes it. `readStdinChunk(size = 16384)` returns
an ArrayBuffer or null at EOF. Size must be an integer from 1 to 1048576;
the read returns up to that many available bytes. `writeStdout(buffer)` and
`writeStderr(buffer)` accept ArrayBuffers, flush the chosen stream, and return
the number of bytes written. They preserve NUL and non-UTF-8 bytes and throw on
I/O errors. Stream reads and binary stdout writes use the cancellable host
adapter. Shared pipeline stderr retains stdio and wakes through the job's
socket shutdown, avoiding changes to native stages' shared descriptor flags.
Jobs retain control descriptors for both output sockets so cancellation can
shut down the writing endpoints too: on Darwin, closing only the peer's read
side can leave a large stdio write blocked. Worker completion closes these
controls to preserve output EOF; shutdown and cleanup share a lock.
Stream wait time is excluded from the execution watchdog. These APIs work in both isolated JS jobs and native/JS/WASM
pipelines without the whole-input reader's 16 MiB limit. A binary copy filter
is `let b; while ((b = readStdinChunk()) !== null) writeStdout(b)`.

All 35 command-job simulator tests pass in
`build/ios-js-stream-verified.xcresult`. Coverage includes a 17 MiB binary
transfer through `cat | js | wasm3 | cat` and isolated JS, binary stderr,
invalid argument handling, short chunks before EOF, blocked stdin/stdout/stderr
cancellation, and a successful next command. The unsigned device build passes
in `build/ios-js-stream-device.log`; physical-device execution of this change
is not yet verified.

Simulator hosted tests execute `echo | cat`, then `echo | js | cat`, and verify
captured output, JS exception status, and unknown-command status. This proves
native/JS stream interoperability inside the iOS app, not terminal/agent parity.
The same hosted test now executes `echo | js | wasm3 copy.wasm | cat`. The
small WASI fixture exercises real stdin/stdout imports; its WAT source is in
`hosts/ios/NativeTests/Fixtures`, alongside the compiled test resource. Regenerate
with `wat2wasm copy.wat -o copy.wasm` when changing it. A valid module without
`_start` returns an error and a subsequent command still works. A tracked
`ios_system` patch checks that entry point instead of calling an uninitialized
function pointer. This establishes WASM execution in the simulator, not Fx
host-API support or performance on the iPad. The next gates are richer job
options, native cancellation coverage, and agent/runtime compatibility.

`BerrryCommandJob` now runs commands off the UI thread through one serialized
queue, with nonblocking byte streams, partial-write/backpressure handling,
explicit stdin EOF, separate stdout/stderr, working directory, and exit status.
It reuses one upstream session (closing sessions leaks upstream allocations)
and uses thread-local command directories without changing the app's process
cwd. Tests transfer 1 MiB through a
live native `cat`, interrupt a running infinite JS loop, unblock JS waiting on
stdin, check stderr/error status, and successfully execute the next job.
Cancellation closes input and output streams and interrupts the JS and WASM
VMs. A local Wasm3 patch polls the job hook at function calls and loop backedges,
including loops that never call a host function. Native CPU-only loops still
need cooperative execution hooks. Jobs accept either a shell command string
or an exact argument array through `startArguments:directory:environment:error:`.
Argument-array execution addresses registered command names (for example `js`
or `wasm3`, with a filename as the next argument), not arbitrary executables.
A pinned-source patch bypasses shell parsing and expansion for those argument
bytes. Tests cover empty arguments, mixed quotes, newlines, Unicode, control
characters, `$HOME`, glob characters, and pipe/redirection text.
An explicit environment dictionary supplies the complete job environment;
nil inherits the app environment. Native tools and JS receive that same map,
and the previous worker environment is restored after completion. Each terminal
tab preserves its own final map, including `export` and `unsetenv` changes.
Terminal dimensions are supplied before launch and updated through
`resizeColumns:rows:`. The renderer forwards `env.termResize` to the active
terminal/job. JS reads current dimensions with `terminalSize()`; adapted
native commands get live `COLUMNS`/`LINES`/`ROWS` through `ios_getenv` and the
current-session size query. Environment maps carry the initial dimensions.
Hosted tests resize running native and JS commands and verify both observe
the new dimensions. This does not yet emulate `TIOCGWINSZ` on sockets or
deliver SIGWINCH; programs depending on those require further adapters.
JS commands can call `exec(argv, inputText)` to synchronously run a local
registered command and receive `{status, stdout, stderr, truncated}`. This
uses a joined child session on the current command worker rather than queueing
behind the parent. Native, JS, and WASM commands share this route, including
JS grandchildren. Child calls inherit the environment and current directory;
changes inside the child are restored before returning to its parent. The
root job's cancellation and size hooks remain available to descendants.
Returned stdout/stderr are UTF-8 text, limited to 1 MiB each with `truncated`
set when needed; stdin is limited to 16 MiB. Capture currently uses temporary
files, so that returned-text limit is not a disk-usage limit. Streaming child
handles remain to be implemented. Explicit child cwd/environment options are
available through the third argument described below.
JS `exec(argv, inputText, options)` now accepts `{cwd, env}`. Omitted options
inherit the current directory/environment. `cwd` can be absolute or relative to
the caller; an invalid/inaccessible directory returns status 2 with captured
stderr and does not run the command. `env` is a complete replacement of inherited
variables, including `{}` for no inherited user variables. To override selected
values, pass `{env: {...env, NAME: "value"}}`. Directory/environment changes are
scoped to the child and inherited by its descendants; the parent is restored
on success and failure. This is still synchronous captured execution.

The JS bridge validates options and string values (including rejecting embedded
NUL, invalid environment names and throwing getters) before dispatch. The
new `ios_run_argv_nested_options` API owns a scoped copy of the child environment;
the original API delegates with inherited settings. All 27 native-runtime tests
passed in `build/ios-child-options-tests.xcresult`, including relative file reads,
absolute child cwd, replacement/empty environments, grandchild inheritance,
parent restoration, failed-directory non-execution and invalid-option recovery.
Both runtime framework builds succeeded, and a fresh pinned checkout reproduced
the patched runtime source/header exactly.
The combined suite passed all 32 tests (27 native, one expanded shell probe,
four Fx probes) in `build/ios-child-options-combined.xcresult`; the signed iPad
app also built successfully (`build/ios-child-options-device-app.log`). Device
execution remains unverified: the earlier test process is still live at Xcode
preflight, waiting for the destination to become ready. Its older signed product
does not include these child options.

JS also exposes `execPipeline(stages, inputText, options)`, where `stages` is
an array of 1..64 exact argument arrays, each with 1..1024 string arguments.
For example, `execPipeline([["cat"], ["wasm3", "copy.wasm"], ["cat"]], "input")`
runs all stages concurrently with real pipes between them. The return shape
matches `exec`: `{status, stdout, stderr, truncated}`. Status comes from the last
stage; stderr is shared. Options apply one cwd/environment to all stages. Nested
JS stages can themselves launch commands or structured pipelines. This does
not add shell syntax or make shell AST groups independently executable.

The shared JS parser validates all stage arguments before dispatch, and the
runtime resolves all command names before launching any stage. The nested
runtime API uses the existing joined pipeline implementation inside an isolated
child session. `exec` delegates to the same path with one stage. Capture remains
synchronous, with 16 MiB input and 1 MiB per returned output stream; these are
not limits on temporary capture file size or total intermediate bytes.

All 29 native tests passed in `build/ios-js-pipeline-tests.xcresult`, including
256 KiB through native/WASM/JS stages, child/grandchild pipeline execution,
exact empty/metacharacter/Unicode arguments, last-stage failure, option isolation,
and validation/missing-command rejection before a preceding `touch` can run.
Both runtime framework builds succeeded, and fresh pinned patch application
matched the edited runtime source/header exactly.
The final combined suite passed all 35 tests in
`build/ios-js-pipeline-final.xcresult` (30 native, one expanded shell probe,
four Fx probes), adding nested-pipeline cancellation, downstream EOF/reaping,
subsequent recovery and capture truncation checks. The signed iPad app built
successfully in `build/ios-js-pipeline-device-app.log`. The earlier device test
process remains live at preflight; this newer build is not device-validated.

Tests cover captured native/JS/WASM execution, shell pipelines, grandchildren,
parent-state restoration, nested JS cancellation, and output truncation.
The full suite passed 15 tests after nested execution was added; the signed
iPad build also succeeded. Agent runtime compatibility remains separate work.
All nine hosted native tests passed after the argv/environment changes, and
the signed physical-device build succeeded. Device runtime validation remains
pending the unlock/launch step described below.
The cancellation regression runs unconditional and conditional WASM loops,
waits for each to enter execution, cancels them, and verifies a subsequent
native command succeeds. All eight hosted native tests passed after this change.

`BerrryTerminalSession` connects those jobs to the existing terminal screen
parser with a nonblocking socket pair. UIKit's display tick pumps I/O; the
terminal remains responsive while commands run. The launcher now requires
`terminal` rather than `pty` for the plain Terminal tile. iOS advertises
`terminal` and `localCommands`, while leaving `pty` false and agent launchers
hidden. The shared widget skips Android bootstrap for this runtime.
The terminal supports command entry, backspace, pipes, `cd` across commands,
stdin EOF, and cooperative Ctrl-C. Hosted tests cover a native/JS pipeline,
directory changes, cancellation, and recovery; a simulator UI test taps the
launcher and Berrry keyboard to run `echo hi`, with the actual output checked
in the captured screenshot. This is not yet a full interactive Unix shell:
raw-mode negotiation, resize signals, broader cancellation,
and full-screen agent programs remain incomplete. (Update 2026-10-17: Fx's
full-screen UI now runs; see "Fx full-screen UI".)

The full simulator suite passed all 10 tests after terminal integration. The
signed app installed on the USB-connected iPad Air 5; its launch was rejected
by iOS with an unlock error, so physical-device terminal behavior remains
unverified. A subsequent control-key fix bypasses the bounded input queue so
Ctrl-C can interrupt JS even when typeahead fills that queue. Its flooded-input
test and Foundation host smoke passed, and the updated signed build was also
installed on the iPad. Launch still awaits an unlocked device.

The terminal input editor now supports per-session history (100 entries, adjacent
duplicates suppressed), Up/Down or Ctrl-P/N recall with restoration of an unfinished
draft, Left/Right, Home/End, forward Delete/Ctrl-D, Backspace, Ctrl-A/E and Ctrl-U/K.
UTF-8 bytes are assembled before insertion; cursor movement and deletion use
composed-character boundaries. A horizontal viewport uses the canvas terminal's
codepoint widths so long lines can be edited without stale wrapped fragments.
Redraws are batched per pump tick. Running-command input still goes directly to
the job, and Ctrl-C clears pending input/escape state. History is session-local
and is not persisted. This is command-line editing, not raw-mode terminal support.

All 31 native tests passed in `build/ios-terminal-edit-fixed.xcresult`, including
history order, draft restoration, middle insertion/deletion, Home/End variants,
Ctrl-A/E/U/K, emoji and combining-character deletion, narrow-width editing,
and cancellation/recovery. The terminal tests now distinguish redraws from a
completed prompt by waiting for CRLF plus the prompt.
The final targeted run passed both terminal transport tests and the on-screen
keyboard UI smoke in `build/ios-terminal-edit-ui.xcresult`, including Ctrl-C
while an escape sequence is incomplete. The exported screenshot in
`build/ios-terminal-edit-attachments/` was inspected: command text, `hi` output
and the subsequent prompt/cursor render correctly without leftover redraw text.
The signed iPad build passed in `build/ios-terminal-edit-device.log`; physical
iPad execution remains pending the live, older Xcode test preflight.

## JS engine benchmark (JSC vs QuickJS, no JIT)

`hosts/ios/JSBench/` runs the same workloads (cold boot of `_stdlib.js` plus 8
real modules, a 2000-host-call render, 218KB JSON, a compute mix) in system
JavaScriptCore and in the QuickJS the app embeds. Run it with
`bash tools/ios/js-bench-ios.sh device <udid>`, `... sim <udid>`, or
`bash tools/ios/js-bench-mac.sh`; grep the logs under `build/jsbench-ios/`
for `JSBENCH`.

iPad Air 5 (iOS 16.5.1), median ms: JSC runs interpreter-only there (no JIT
region). JSC and QuickJS -O2 are even on plain JS. JSC is about 2x faster on
JSON and 2.7x on cold boot (it compiles function bodies lazily). QuickJS is
about 4x cheaper per host call and uses about half the memory (6 vs 13-14MB
peak). QuickJS at -O0 was 2.4-5.4x slower than at -O2, so `project.yml`
builds `Runtime.m` and the QuickJS sources at -O2 even in Debug.

iPad reference (median ms; peak = footprint high-water over process start):

```text
workload              JSC (interp)  QJS -O2  QJS -Os
cold_boot                     4.55    12.16    12.69
render_2000_calls             0.46     0.12     0.13
json_200kb_roundtrip          1.78     3.49     3.72
compute_mix                  18.08    17.17    18.59
jit_probe_loop2M             70.12    53.97    57.52
peak over start MB            13.0      6.0      5.9
```

### Android (architecture step 6)

`bash tools/android/js-bench-android.sh [serial] [runs]` builds the same
`jsbench.c` + `mac_main.c` for aarch64 (NDK 28, API 28), linking the
`third_party/jsc` `libjsc.so` the APK shipped at the time (fetched by
`scripts/setup-jsc.sh`; the app no longer ships JSC) and QuickJS at -O2 and -Os. It
pushes the CLI, `libjsc.so`, `libc++_shared.so` and the fixtures to
`/data/local/tmp/jsbench` (no APK, nothing under `com.vibe.os` or `/sdcard`)
and runs each config `runs` times (default 5), one process each: `jsc-jit`
(as the app gets it), `jsc-nodfg` (`JSC_useDFGJIT=false`), `jsc-nojit`
(`JSC_useJIT=false`), `qjs-O2`, `qjs-Os`. On Linux `jsbench.c` reads memory
from `/proc/self/status` (VmRSS, VmHWM as the peak) and counts anonymous
executable mappings from `/proc/self/maps` as the JIT pool.
`tools/android/js-bench-summary.mjs` prints the median over runs of each run's
median. Raw lines: `build/jsbench-android/<serial>.log`.

Nothing A142 (`$A142_SERIAL`), 5 runs per config, 2026-10-20:

```
median ms                 jsc-jit  jsc-nodfg  jsc-nojit     qjs-O2     qjs-Os
cold_boot                   18.35      18.20      19.00      18.78      19.72
render_2000_calls            2.35       2.34       2.51       0.20       0.20
json_200kb_roundtrip         9.55       9.42      12.19       7.02       7.42
compute_mix                 32.32      32.14     118.27      30.24      31.49
jit_probe_loop2M           201.06     202.69     272.02      81.25      86.07
peak VmHWM KB               34644      32908      21476      16092      15848
peak over start KB          29236      27496      15944      10524      10384
anon exec map KB               92         92          0          0          0
```

The JIT barely engages here: 92 KB of executable memory, and turning DFG
off changes nothing, so jsc-jit is the baseline JIT at best. QuickJS -O2
ties or beats it on every workload. Host calls, which is the render path,
are about 12x cheaper, and it uses about a third of the memory (10.5 MB
over start vs 29 MB). For step 6 that favors moving Android onto
QuickJS. The cost is porting hosts/android/jni to a host of engine/; speed and RAM
are not reasons to keep JSC. (Done: Android runs QuickJS and the JSC stack
was deleted in October 2026.)

### Claude Code on JSC vs QuickJS (real workload, Mac)

The micro-benchmark above is micro only. `tools/claude-bench/` runs the real
Claude Code bundle on both Claude hosts, on one Mac: JavaScriptCore
(`hosts/ios/ClaudeHost` through the macOS harness `tools/ios/claude-host-mac.m`)
and QuickJS (`engine/claude_host`, the `claude-qjs` that bare metal runs). Both
hosts use the same staged JS layer and the same 2.1.310 bundle: `cli.js`
for JSC, the same bundle as `cli.qbc` bytecode for QuickJS. The QuickJS host
loads just-bash from `jb.cjs.qbc`; JSC parses `jb.cjs`.

```sh
CLI_JS=build/claude-ios/2.1.310/cli.js sh tools/claude-bench/run.sh [WORKDIR] --runs 5 \
  --configs jsc-jit,jsc-nodfg,jsc-nojit,qjs-qbc,qjs-src \
  --session-configs jsc-jit,jsc-nodfg,jsc-nojit,qjs-qbc
```

- `run.sh` builds both hosts at -O2, stages the host (`stage-host.sh`) and
  compiles the bytecode. It then runs `bench.py` against `mock-api.mjs`, a
  local mock Messages API. The key is fake (`sk-ant-bench-not-a-real-key`)
  and every run gets a fresh temp `HOME`, seeded with onboarding done, trust
  granted, `permissions.allow: ["Bash"]` and `hasSeenAutoDefaultNudge`.
  Configs run interleaved, one process per run.
- `PATH` is an empty directory, so on both hosts the only shell is just-bash
  (the JSC harness would otherwise `posix_spawn` real `git`).
- Mac JSC JITs only when the binary has `com.apple.security.cs.allow-jit`
  under the hardened runtime. A plain ad-hoc build runs at interpreter speed
  whether `JSC_useJIT` is set or not, so `run.sh` codesigns the harness.
  Check: a 3e7-iteration loop takes 0.44 s with the JIT and 4.1 s with
  `JSC_useJIT=false`. `jsc-nojit` (`JSC_useJIT=false`) is the iOS
  situation, `jsc-nodfg` is `JSC_useDFGJIT=false`.

Metrics:

- load: `claude --version --timing` until "cli.js top level done".
- tui: spawn to the `❯` prompt under a 120x40 pty.
- round trip: Enter on `BENCHPING` until the mock's `BENCH_PONG` is on screen.
- Bash tool: the mock answers `BENCHBASH` with a `tool_use` Bash `ls | wc -l`.
  The time is from that reply's end to the `tool_result` request arriving
  (mock clock). The output, 7, was right in every run.
- RSS: `wait4` `ru_maxrss`.
- CPU: `ps` TIME of the live process, per step.

The Mac was heavily loaded during the run (load average 30-340, 4.4 GB of
swap in use), so wall times are noisy. The CPU columns are the stable signal.

M1, macOS 14.8.5, 2026-12-08, best / median of 5 (ms, MB):

```text
                         jsc-jit      jsc-nodfg    jsc-nojit    qjs (qbc)
load: eval bundle      1489/1942    1142/2296    1164/2133     426/510
load: CPU              1298/1677    1089/1812    1123/1771     371/450
load: peak RSS          239/335      253/334      275/316      198/201
to prompt (tui)        1908/3599    1944/4068    2065/3232     751/972
  CPU to prompt        2000/3220    1890/3180    2000/2790     640/790
prompt round trip       347/1003     445/893      462/615      288/388
  CPU                   460/800      450/680      470/620      240/320
Bash tool_use->result   203/385      308/491      296/384      172/256
  CPU of the tool turn  520/810      490/710      440/550      300/410
session CPU total      3895/6047    3608/5890    4072/5447    1593/1936
session peak RSS        474/559      443/489      447/490      239/273
```

QuickJS parsing the JS source instead of bytecode (`qjs-src`, the same
bundle as `cli.chunks`) takes 57.1/82.9 s to load (49.7/58.4 s CPU, 272 MB),
about 130x the bytecode load. Bytecode is what makes QuickJS fast here: the
QuickJS parser is about 50x slower than JSC's on this 57 MB bundle.
Compiling `cli.qbc` takes about 65 s of CPU on the M1, once per Claude Code
version.

Reading it:

- The JIT does nothing for this workload. jsc-jit, jsc-nodfg and jsc-nojit
  are within noise of each other: Claude Code's CPU goes to parsing and
  running the bundle's cold top-level code, where only the interpreter runs.
  The Mac's no-JIT column should therefore match the iPad, where JSC has no
  JIT.
- QuickJS with bytecode uses about 3x less CPU to load and to reach the
  prompt. It uses about 2x less per turn (round trip and Bash tool), 2.5x
  less over the whole session, and about half the peak RSS (239-273 vs
  443-559 MB).

Moving iOS to the QuickJS host (one C binding layer instead of
`ClaudeHost.m` plus `engine/claude_host`) looks like a win on speed and on
memory. The risks:

- iOS would need `cli.qbc` per Claude Code version, compiled on the Mac
  (`prepare-claude-ios.sh` plus `--compile`) or on the device (expect minutes).
  The bytecode is tied to the QuickJS version and is 69 MB, against 57 MB of JS.
- QuickJS fills its gaps (Intl, `Error.captureStackTrace`) in `qjs-prelude.js`.
  JSC brings those natively.
- The QuickJS host has no child processes (`spawn` is ENOSYS) and no
  listening sockets. iOS would have to add its command registry and the
  OAuth loopback to `ClaudePlatform`.
- On iOS, NSURLSession HTTPS would become `claude_http.c` plus a TLS
  backend in the platform.
- These are Mac numbers. Before switching, confirm them on the iPad:
  QuickJS on A-series and JSC's interpreter on iOS 16.

#### 2.1.310 vs 2.1.337 (the pin, 2026-12-08)

2.1.337 is the last Claude Code release with JS (2.1.339+ are Bun AOT
builds). Same harness, same Mac, 3 runs each, best/median (ms, MB). The
2.1.310 bundle here is re-flattened in format 2, like the 2.1.337 one.
The Mac was loaded harder than above (load average 65-205, another agent's
QEMU runs plus compiles), so wall times are noisy; compare the CPU rows.

```text
                       jsc-jit             jsc-nojit           qjs (qbc)
                       2.1.310  2.1.337    2.1.310  2.1.337    2.1.310  2.1.337
load: CPU             1316/1849 2617/2622  1468/1808 2690/2809  469/567  714/729
load: wall            1758/2575 4403/5034  1526/3064 4336/5358  508/805  946/972
load: peak RSS         215/223   294/299    201/202   272/278   174/201  269/272
to prompt (tui)       2248/3657 11571/12430 2475/3975 6656/8254 904/1606 1441/1745
  CPU to prompt       2420/3240 4360/4610  2520/3300 4200/4370  800/1100 1120/1140
prompt round trip      480/671  2998/3366   558/994  1542/1752  438/586  344/350
Bash tool_use->result  390/492  2229/2297   437/711  1538/1792  342/597  769/1056
session CPU total     4874/6342 8211/8368  5326/6774 8028/8036 2299/2727 2621/2647
session peak RSS       524/656   644/735    406/491   522/568   194/265  329/329
```

Sizes: flattened `cli.js` 56.8 MB (2.1.310) -> 81.9 MB (2.1.337, +44%);
`cli.qbc` 69.2 -> 98.0 MB (+42%); compiling it on the M1 takes 3.6 -> 5.2 s
wall, 296 -> 306 MB RSS.

2.1.337 needs two host changes, both in this branch:

- Its Bash tool uses `AsyncDisposableStack` (12 `__using(...)` sites, the
  transpiled form of `await using`), which neither QuickJS 2026-06-04 nor
  JSC has: the tool failed with `'AsyncDisposableStack' is not defined` /
  `Can't find variable: AsyncDisposableStack`. `es-compat.js` now adds
  guarded `SuppressedError`, `DisposableStack` and `AsyncDisposableStack`;
  with them the tool turn answered 7 in 9 of 9 runs on all three configs.
- It reads `CLAUDE_CODE_EXECPATH` through a small function
  (`function X(){let e={};return e[K]=process.execPath,e}`, `K` holding the
  name), which the old execPath rewrite missed, so the grep/find snapshot
  shadowing came back. `flatten-claude-bundle.mjs` rewrites that form too
  (1 site); `echo abcGREPOK | grep -o GREPOK` in the Bash tool prints GREPOK
  on qjs and jsc-nojit.

iPad run of 2.1.337: pending (no device on USB on 2026-12-08).
