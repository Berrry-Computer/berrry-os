# Berry OS as a Full Phone — "iPhone 1, but AI era"

What's missing to make Berry OS a daily-driver phone, framed against two
baselines: the **iPhone-1 floor** (the 2007 "is this actually a phone?"
feature set) and the **AI-era differentiator** (what "but AI" should mean).

TL;DR: breadth is basically done — 45 apps cover nearly the whole iPhone-1
grid, and most are backed by real device data, not mockups. The gaps are
(1) phone *plumbing* under the apps and (2) the AI being a guest app instead
of the OS itself.

---

## Part 1 — The iPhone-1 Floor (phone plumbing)

These are the "it's a real phone" primitives. App UIs largely exist; the
system-level plumbing underneath is the hole.

| Gap | State today | What's missing |
| --- | --- | --- |
| Notifications | none | unified notification center + lock-screen alerts + a push/event bus. **Biggest hole** — there's no system surface where events land. |
| Lock screen / security | none | PIN / biometric / secure lock, per-app permission recall surfaced to the user |
| Telephony depth | dialer hands off via `tel:`; call log is real | in-app call UI, in-call controls, visual voicemail, MMS/RCS (SMS text works) |
| Connectivity | wifi app (real, jni) | bluetooth, cellular-data toggle, airplane mode, hotspot, NFC |
| Sync / backup | `env.state` + `env.fs` local only | cloud for contacts/calendar/photos, device backup + restore |
| Get new apps | hardcoded `s.apps` array in home launcher | an install/update path (store, OTA, or — AI-era — generate on device) |
| Email turnkey | works, but needs a **self-hosted proxy** (`serverUrl`) | a default mail path so it works out of the box (IMAP/JMAP or hosted relay) |

The single highest-leverage piece is a **notification + intent layer**: a
system bus where events land *and* the agent can read/act on them. That is
what turns "a grid of widgets + a chatbot app" into "an AI phone."

---

## Part 2 — The AI-Era Differentiator

This is the part that justifies "but AI era," and it's the least built.
Today the agent (`app.agent` / `app.claude`) is **icon #46 on the grid**.

| Gap | State today | What "AI phone" needs |
| --- | --- | --- |
| AI as launcher | home is a static tile grid | speak/type intent → it acts; the assistant is the primary UI, not an app you open |
| Voice loop | `recorder` + `audio` + `sound` exist | STT + TTS + wake word — no spoken assistant path |
| On-device model | cloud agents only (Claude/Codex via bridge) | a local model for offline + privacy-sensitive tasks |
| AI inside each app | siloed in terminal/agent | "draft this email", "summarize this reader doc", "fix my calendar" *inline* in the app |
| Proactive agent | `services/alarms`, cron exist | morning brief, watch inbox, act on a schedule — background agency |
| Cross-app memory | per-widget `env.state` | one context the phone remembers across apps |
| On-demand app generation | hot reload exists | agent writes/edits a widget on request — you are **one wire away** from this |

### What already exists, unwired
The substrate is mostly there; nothing fronts it with the AI:
- `services/alarms` + cron — scheduling for a proactive agent
- `claude_bridge` — the agent can already call every device provider
- hot reload (inotify) — the mechanism for live app generation
- `audio` + `recorder` providers — raw I/O for a voice loop
- `env.cacheShared` — a cross-widget channel an assistant could coordinate on

---

## Part 3 — App Audit (real vs. partial vs. stub)

Method: scanned all 45 app dirs for live data signals — `env.http`,
`env.jni` / permissions, device providers, PTY, WebView, `env.fs`, plus a read of
every ambiguous one. "Real" = backed by genuine device data or network, not a
hardcoded mockup.

### Real & device-backed (38)

| App | Backing |
| --- | --- |
| communication/contacts | jni contacts provider |
| communication/phone | real call log provider + `tel:` dispatch |
| communication/sms | reads `content://sms`, sends via `SmsManager` |
| internet/weather | http (open-meteo) + IP geolocation |
| internet/map | http tiles + jni + fs cache |
| internet/mapsearch | http (Nominatim) |
| internet/browser | Android WebView overlay |
| media/camera | Camera2 via jni |
| media/gallery | scans real photo dirs via `env.fs.readDirStat` |
| media/music | `MusicScanner` jni + AudioTrack playback |
| media/recorder | `MediaRecorder` jni |
| media/chords, media/reader* | audio synth / local text books |
| productivity/calendar | calendar provider + jni |
| productivity/eventedit | calendar provider |
| productivity/notes | `env.fs` (`notes/{id}.txt`) |
| productivity/todo, habits | persisted `env.state` |
| time/clock, alarm, stopwatch | real time + alarms service |
| system/terminal | PTY |
| system/agent, claude | claude_bridge → cloud agent |
| system/wifi | wifi jni |
| system/sound | audio jni |
| system/settings, sysinfo | real system info |
| tools/flashlight | camera-torch jni |
| tools/tuner | mic/audio jni |
| tools/files | `env.fs` browser |
| tools/converter, dictionary, dotgraph | functional (dictionary lookup in `view.dictionary@full`) |
| games/* (adventure, board, card, puzzle, strategy) | full games, persisted state |
| fun/* (matchbingo, matchgroup, matchvibe) | real, some http |

\* reader currently lists local sample `.txt` books; no EPUB parser yet.

### Partial / needs setup (2)

| App | Why |
| --- | --- |
| communication/email | works, but requires a **self-hosted email proxy** (`serverUrl`); not turnkey |
| media/reader | reads local sample text files only — no real EPUB/format support |

### Infra / dev — not user apps (5)

`system/ask`, `system/pick`, `system/modal_host`, `system/citypick` (demo),
`dev/ime_test` — these are the inline-widget / picker plumbing and a dev test,
not grid apps.

---

## Suggested build order

1. **Notification + intent bus** (service + a notification-center app). Unlocks
   both the phone floor *and* gives the agent something to watch/act on.
2. **AI launcher** — natural-language entry on the home screen that routes
   intents to apps/providers via `claude_bridge`.
3. **Voice loop** — STT/TTS/wake word over the existing audio + recorder.
4. **On-demand app generation** — wire the agent's hot-reload write path so it
   can author a widget on request.
5. **Lock screen + sync/backup** — the remaining hard-floor phone primitives.
