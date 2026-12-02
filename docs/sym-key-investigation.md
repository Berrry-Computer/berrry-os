# SYM Key Investigation — Why It Doesn't Reach NativeActivity

**Status:** Closed. SYM cannot be received by an unprivileged NativeActivity on the Minimal Phone (MP01) without an `InputMethodService` or `AccessibilityService` companion. Verified end-to-end on device `mp1V1254` (Android 14, kernel 5.10.233).

## TL;DR

`AKEYCODE_SYM` is delivered to **IMEs** and **Accessibility Services**, but not to regular apps (NativeActivity included). Two earlier theories — "firmware resolves SYM+V to KEY_PASTE" and "scancode 249 has no keylayout entry" — were both wrong. The keylayout is fine; the kernel emits the right scancode; Android InputReader maps it correctly. The block is in the dispatch policy: hardware key events go to the bound IME first, and `KEYCODE_SYM` is dropped from the regular-app dispatch path. Confirmed by reading the working `lersi/minimal_phone_keyboard` IME source.

For the Vibe terminal use case, the practical fix is to **ship a companion Accessibility Service** that intercepts SYM-chords and forwards them to the NativeActivity over a local socket. This is the same approach Key Mapper uses on this device.

## Hardware & OS context

- Device: Minimal Phone MP01, fingerprint `mp1V1254`, Android 14 user/release-keys
- Kernel: 5.10.233-android12-9, built Feb 20 2025
- /system image: Jan 4 2026 (older than the regression timeline we initially blamed)
- Keyboard: `aw9523b-key`, exposed at `/dev/input/event2` as `crw-rw---- root:input` with SELinux `input_device` context
- Vibe app: `com.vibe.os` uid 10187, groups `1077 3003 9997 20187 50187` — **not in group `input` (1004)**, no `su` available

## What the printed SYM key actually does at each layer

### Layer 1: Kernel evdev (/dev/input/event2)

Captured directly with `getevent -lt /dev/input/event2`:

```
SYM alone:    EV_KEY 00f9 DOWN, EV_KEY 00f9 UP            ← Linux scancode 249
SYM+V:        EV_KEY 00f9 DOWN, EV_KEY KEY_V DOWN,
              EV_KEY KEY_V UP, EV_KEY 00f9 UP             ← REAL CHORD (not firmware-resolved)
plain V:      EV_KEY KEY_V DOWN, EV_KEY KEY_V UP
```

Two facts from this:

1. The kernel emits Linux keycode 249 (`0x00f9`) for the SYM key. There's no special name because 249 is outside the standard `KEY_*` macro range, but it's a real and distinct event.
2. The aw9523b firmware does **not** resolve SYM+V into `KEY_PASTE` — both keys arrive as independent events. So earlier hypotheses about "firmware-resolved SYM layer" are wrong.

### Layer 2: Android keylayout (.kl)

```
$ adb shell dumpsys input | grep -A3 'aw9523b-key'
  KeyLayoutFile:      /system/usr/keylayout/Generic.kl    ← NOT aw9523b-key.kl
  KeyCharacterMapFile:/system/usr/keychars/Generic.kcm
  ConfigurationFile:  /system/usr/idc/aw9523b-key.idc
```

Despite `aw9523b-key.idc` declaring `keyboard.layout = aw9523b-key`, Android selects `Generic.kl` for this device. And `Generic.kl` line 253 contains:

```
key 249   SYM
```

So **the mapping exists**: scancode 249 → `AKEYCODE_SYM` (constant 63). The "missing keylayout entry" theory was wrong. The earlier device-specific `aw9523b-key.kl` does have stale mapping `key 63 SYM` (from a different keyboard era), but Android isn't using that file.

### Layer 3: Android InputReader / KeyboardInputMapper

Pressing SYM should:
- Update `KeyDowns` for the device
- Set the meta state via `KeyboardInputMapper::getMetaStateForKeyCode()`
- Pass an `AKEYCODE_SYM` event to the dispatcher

But:

- `dumpsys input` snapshots show `KeyDowns: 0 keys currently down` regardless of what's held (this turned out to be a snapshot timing artefact — it misses Shift too — so it's not diagnostic).
- The subsequent V event has `meta=0x0`. **`AMETA_SYM_ON` is never set.** This is because `KeyboardInputMapper::getMetaStateForKeyCode()` in AOSP only handles `SHIFT/ALT/CTRL/META/CAPS/NUM/SCROLL/FUNCTION`. `KEYCODE_SYM` is not in that list — the constant `AMETA_SYM_ON` exists in `KeyEvent.java` for backwards compatibility, but no key in modern Android sets it.

This invalidates the original `9f13171` strategy (`state->sym = (meta & AMETA_SYM_ON) != 0`) — that bit has been zero on every Android key event for years. The "SYM used to work in March" memory is almost certainly a misremember; the b1b26f4 commit shipped paste-via-SYM but the `sym && key === 'v'` branch was never actually fired. Pasting probably went through the `clipboard.txt` file fallback in the same commit.

### Layer 4: InputDispatcher / app delivery

This is the **decisive test**:

```
adb shell input keyevent 50    # KEYCODE_V
→ VibeInput: key down raw: keycode=50 scancode=0 meta=0x0      ← reaches our app

adb shell input keyevent 63    # KEYCODE_SYM
→ (no log output anywhere, neither in VibeInput nor system_server)
```

`adb shell input keyevent` injects events through `InputManagerService.injectInputEvent`, which bypasses /dev/input entirely. So this test isolates the dispatch policy from the kernel/keylayout layer. **V reaches the app, SYM does not.** The block lives in `system_server`, specifically in the dispatch policy that decides which keys reach which window types.

### Layer 5: IMEs and Accessibility Services

Hardware key events on Android are dispatched to the bound IME (via `InputMethodService.onKeyDown()`) **before** they reach the focused window's normal input pipeline. The IME can either handle the event (return `true`) or pass it through (call `super`). `KEYCODE_SYM` is **not** filtered out of this path.

Verified by reading [`lersi/minimal_phone_keyboard/InputMethodService.kt:207`](https://github.com/lersi/minimal_phone_keyboard/blob/main/hosts/android/src/main/java/io/github/lersi/minimal_phone_keyboard/InputMethodService.kt):

```kotlin
override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
    when (event.keyCode) {
        KeyEvent.KEYCODE_ALT_LEFT, KeyEvent.KEYCODE_ALT_RIGHT -> alt.onKeyDown()
        KeyEvent.KEYCODE_SHIFT_LEFT, KeyEvent.KEYCODE_SHIFT_RIGHT -> shift.onKeyDown()
        KeyEvent.KEYCODE_SYM -> sym.onKeyDown()         // ← HERE
    }
    ...
}
```

This IME is in active use on Minimal Phones in production. SYM works there. So the keycode is real, the kernel-to-Android pipeline is intact, and the block is exclusively in the regular-app dispatch path.

`AccessibilityService.onKeyEvent()` has a similar privileged path — Key Mapper (which the Minimal Phone wiki recommends for SYM remapping) uses it.

## What we ruled out

| Hypothesis | Verdict | How |
|---|---|---|
| Firmware resolves SYM+V → KEY_PASTE | ❌ | Direct evdev capture shows two independent events |
| `aw9523b-key.kl` is missing `key 249 SYM` | ❌ Misleading | True, but Android isn't using that file — `Generic.kl` has the mapping |
| Codex's "command modifier latch" via scancode 249 | ❌ | Scancode 249 events never reach `vibe_handle_input` (verified by `input keyevent 63` test) |
| `9f13171`'s `meta & AMETA_SYM_ON` path | ❌ Was always dead | `KeyboardInputMapper::getMetaStateForKeyCode` doesn't handle SYM in any AOSP version |
| Bypass via `/dev/input/event2` direct read from app | ❌ | uid 10187 not in group `input`, SELinux `untrusted_app` → `input_device` denied, no `su` |
| Bypass via `adb shell` pipe + helper | ⚠️ Possible but impractical | Helper would need to run persistently as `shell` (uid 2000); only works while adb is connected |
| Patch `/system/usr/keylayout/aw9523b-key.kl` | ❌ Not the bug; also `/system` is read-only on user/release-keys build, no remount |
| Bootloader unlock + Magisk + edit `/system` | ⚠️ Would work | Permanent device modification; out of scope |

## Why the timeline confused us

Looking at git history, the SYM-handling code path is **byte-identical** between commits `9f13171` (Mar 11, allegedly worked) and `70ca1ed` (Apr 7, "broken"). The kernel and /system are both older than both commits (Feb 20 2025 and Jan 4 2026 respectively) and unchanged. There's no regression to find — the path simply never worked the way it was written. The "back in March" memory is most likely the `clipboard.txt` file fallback being mistaken for a SYM+V chord working.

## Proven workaround paths

### Option A: Companion Accessibility Service (recommended for Vibe)

Ship a small Java/Kotlin Accessibility Service in the same APK as the NativeActivity. Manifest:

```xml
<service
    android:name=".SymKeyAccessibilityService"
    android:permission="android.permission.BIND_ACCESSIBILITY_SERVICE">
    <intent-filter>
        <action android:name="android.accessibilityservice.AccessibilityService"/>
    </intent-filter>
    <meta-data
        android:name="android.accessibilityservice.accessibility_service"
        android:resource="@xml/sym_accessibility_service"/>
</service>
```

`res/xml/sym_accessibility_service.xml`:

```xml
<accessibility-service
    xmlns:android="http://schemas.android.com/apk/res/android"
    android:canRequestFilterKeyEvents="true"
    android:accessibilityEventTypes="typeAllMask"
    android:accessibilityFeedbackType="feedbackGeneric"
    android:accessibilityFlags="flagDefault" />
```

Service code:

```kotlin
override fun onKeyEvent(event: KeyEvent): Boolean {
    if (event.keyCode == KeyEvent.KEYCODE_SYM) {
        symHeld = (event.action == KeyEvent.ACTION_DOWN)
        return true
    }
    if (symHeld && event.action == KeyEvent.ACTION_DOWN) {
        forwardChordToVibe(event.keyCode)
        return true   // consume so the app doesn't also see the bare letter
    }
    return false
}
```

The `forwardChordToVibe` writes to a Unix socket bound by the NativeActivity (or a fifo / shared file under `/data/data/com.vibe.os/`). The native main loop polls it alongside `ANativeActivity` events.

**Trade-offs:**
- User has to enable Accessibility for Vibe in Settings once. The permission UI is scary but unavoidable.
- Works regardless of focused window; works with NativeActivity (no EditText needed).
- Same model as Key Mapper — proven to work on this exact device.

### Option B: Companion IME

Build an `InputMethodService` similar to `lersi/minimal_phone_keyboard`, ship it in the same APK. The IME catches SYM via `onKeyDown` and forwards chords to the NativeActivity over a socket.

**Trade-offs vs Option A:**
- IMEs only get key events when an EditText (or InputConnection) has focus on screen. NativeActivity has no EditText, so the IME would have to be the active method AND the user would have to be in some text-input context. **Probably doesn't work for fullscreen widget mode** — needs verification before committing.
- User enables it as system IME in Settings (also annoying but more familiar than the Accessibility prompt).

### Option C: Use a different chord modifier (right shift / alt)

The `aw9523b-key.kl` distinguishes `key 42 SHIFT_LEFT` and `key 54 SHIFT_RIGHT`. Right Shift is delivered to apps cleanly (verified — `key="Shift" code=60 raw=54` in the keydebug). Per the Minimal Phone wiki, `tc64`'s setup uses `right shift + q/w/e/r/t` for `` ` ( ) { } ``, so right shift IS usable as a chord modifier.

Alt is also delivered cleanly (`code=57`, with `alt_latched` working today). The downside is Alt is overloaded for the digit/symbol layer (`W=1 E=2 ...`), so chord shortcuts must avoid letters with Alt-digit assignments. Free letters: `Q T Y U I O P A G H J K L V N M`.

Mapping suggestion that avoids all collisions:
- Paste = **Alt+P** (mnemonic, no digit collision)
- Copy  = **Alt+Y** ("yank", no digit collision)
- Cut   = **Alt+K** ("kill", no digit collision)

**Trade-offs:** Zero new permissions, zero new processes. Loses the printed-SYM affordance but gains immediate functionality with no architectural changes.

## Resolution (shipped in 20a05c7)

We picked a variant of Option C: **right-shift is latched as Ctrl** in the native input layer (`input.c`), exposed as `env.input.ctrl`, and folded into the terminal app's existing chord predicate (`mod = sym || command || ctrl`). The full set of `tc64`-style remappings is preserved without touching keylayouts or shipping a service:

- RShift+C/D/Z/L/A/E/R/U/W/N/P/K → `termCtrl(letter)` (^C, ^D, ^Z, ...)
- RShift+V → clipboard paste (`env.termPaste` with bracketed-paste support)
- RShift+1..4 → tab switch / new tab
- RShift+Space → Tab key
- Left-shift continues to capitalize; right-shift no longer does, and chord letters are suppressed from the per-frame text buffer so they don't double up.

Why right-shift instead of Alt-P/Y/K (the original Option C suggestion): muscle memory. `Ctrl+C` / `Ctrl+D` / `Ctrl+V` are universal terminal reflexes; remapping them to Alt-letters would have required relearning. Right-shift was already free (the wiki shows `tc64` using it the same way for brackets), `AMETA_SHIFT_RIGHT_ON` distinguishes it from left-shift cleanly, and the latch pattern mirrors the existing Alt latch so users can tap-then-press instead of holding.

The dead SYM code (`state->command`, `state->command_latched`, `scancode == 249` branch, `state->raw_key_code`) is **still in `input.c`** as of this commit. It's harmless (the latch never arms because the SYM event never reaches us) and `state->command` is still wired into the terminal app's `mod` predicate as a no-op fallback. Leave it for now — if the kernel/dispatch path ever changes, it self-heals; if we ever ship Option A (Accessibility Service), the `command` field becomes the natural place to receive the forwarded SYM events from the service.

If you ever want the printed SYM keycap to actually do what it says, **Option A** (Accessibility Service) is still the right path. Don't bother with Option B — the IME-needs-EditText constraint is likely fatal for a fullscreen NativeActivity.

## Sources

- [Minimal Phone Wiki — Tips & Tricks (SYM remapping community workarounds)](https://theblcl.github.io/Minimal-Phone-Guide/tips_and_tricks/)
- [lersi/minimal_phone_keyboard — working IME that catches SYM](https://github.com/lersi/minimal_phone_keyboard)
- [Analyze AOSP input architecture (utzcoz)](https://utzcoz.github.io/2020/05/06/Analyze-AOSP-input-architecture.html)
- [Android `KeyEvent` API reference](https://developer.android.com/reference/android/view/KeyEvent)
- [PhoneWindowManager.java in AOSP](https://cs.android.com/android/platform/superproject/+/master:frameworks/base/services/core/java/com/android/server/policy/PhoneWindowManager.java)
- AOSP `KeyboardInputMapper.cpp::getMetaStateForKeyCode` (does not include `KEYCODE_SYM`)

## Appendix: how to verify any of this on the device

```bash
# 1. Confirm kernel emits scancode 249 for SYM
adb shell 'timeout 8 getevent -lt /dev/input/event2'
# (press SYM, SYM+V, plain V during the window)

# 2. Confirm Generic.kl maps it
adb shell grep -n '249' /system/usr/keylayout/Generic.kl

# 3. Confirm AKEYCODE_SYM is filtered from app dispatch
adb logcat -c
adb shell input keyevent 63    # KEYCODE_SYM
sleep 1
adb logcat -d -s VibeInput     # → empty

adb logcat -c
adb shell input keyevent 50    # KEYCODE_V
sleep 1
adb logcat -d -s VibeInput     # → "key down raw: keycode=50 ..."

# 4. Confirm meta state is not propagated for SYM
# (hardware press SYM+V on the keydebug app — V will arrive with meta=0x0,
#  no mod flag, identical to a bare V press)
```

## Gboard eats right-shift (November 2026)

With Gboard as the default IME, right-shift never reaches the app. The
kernel reports `KEY_RIGHTSHIFT` + `KEY_N` (`getevent`), but VibeInput only
sees N re-injected by the IME: `scancode=0 dev=-1 meta=0x41` (left shift). So
Ctrl chords die (RS+V doesn't paste), and RS+N "works" in Terminal only as
Shift+N -> `/`. Same RS+N from a `/system/bin/uinput` virtual keyboard:

    IME                                   app sees
    Gboard                                fake Shift+N        broken
    Gboard, show_ime_with_hard_keyboard=0 fake Shift+N        broken
    Minimal Keyboard (titanpocketkeyboard) RS=Ctrl, then N    works

Not fixable in the app: the original event never reaches our input queue,
so skipping `AInputQueue_preDispatchEvent` in a custom glue `process_input`
and `FLAG_ALT_FOCUSABLE_IM` on the window (window no longer the IME target)
both changed nothing. Fix: on the Minimal Phone keep the default IME on the
bundled keyboard:

    adb shell ime set com.example.minimalkeyboard/io.github.oin.titanpocketkeyboard.service.InputMethodService
