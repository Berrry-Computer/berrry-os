# Widget Review TLDR

## Cross-Cutting Issues (affect many widgets)

```
 BUGS                          UX                           E-INK
 ────                          ──                           ─────
 • Timer drift: many widgets   • Touch targets too small    • Cursor blink causes
   use s.elapsed++ instead       (<44px) for e-ink touch      ghosting (notes, weather,
   of Date.now() delta           layer (alarm, calc, todo)    todos, clock)

 • Scroll unbounded: several   • No text truncation for     • Gray colors (#AAA, #CCC)
   widgets let scrollY go       long strings - text runs      look muddy on some panels
   negative or past content      off-screen (todos, notes,    use solid black + borders
   (alarm, stopwatch, todos)     weather city names)
                                                            • 1-second timers cause
 • hitZone arg order wrong     • Missing haptic feedback      excessive refresh flashing
   in calculator (buttons        on tap actions (launcher,    (sysinfo, stopwatch, clock)
   don't work via touch)         chess, games)

 • State not persisted:        • No confirmation on
   battleship AI forgets         destructive actions
   targeting mode on reload      (notes delete, alarm del)
```

## Per-Widget Verdicts

```
WIDGET                  VERDICT   KEY ISSUE
──────────────────────  ────────  ──────────────────────────────────────
app.alarm               ⚠ FIX    scroll unbounded, label never rendered
app.calendar            ✓ OK     swipe nav would help, no multi-day
app.contacts            ✓ OK     no call/message action, needs jump-bar
app.converter           ✓ OK     arrow cycling slow for many categories
app.dictionary          ✓ OK     no favorites, definitions not clickable
app.files               ✓ OK     read-only, needs rename/delete/edit
app.flashlight          ✓ OK     no brightness override or strobe
app.habits              ✓ OK     no monthly heatmap or reminders
app.keydebug            ✓ OK     no log export or event filter
app.morse               ✓ OK     no audio playback or LED flash
app.music               ✓ OK     no volume slider, hardcoded tracklist
app.reader              ✓ OK     no persistent bookmarks
app.settings            ✓ OK     needs sub-menus as settings grow
app.stopwatch           🐛 BUG   elapsed += 1000 drifts on interaction
app.sysinfo             ✓ OK     missing RAM/storage/network info
app.weather             ⚠ FIX    hardcoded °F, cursor blink ghosting
app.battleship          🐛 BUG   grids overflow 800px, AI state lost
app.chess               ⚠ FIX    "thinking" msg never shown (sync block)
app.designsystem        ✓ OK     needs TOC and live code snippets
app.roguelike           ⚠ FIX    many "undefined" values in HUD
app.techdemo            ✓ OK     button overlap risk, no touch d-pad
app.typingrpg           🐛 BUG   no env.timer() = enemies never attack
app.wordchain           🐛 BUG   chain[len-1] overwrite loses start word
input.notes.editor      🐛 BUG   no word wrap(!), timestamp on every render
input.todos.checklist   ⚠ FIX    no delete mechanism, text overflow
interactive.calculator  🐛 BUG   hitZone args swapped = touch broken
interactive.timer.pomo  🐛 BUG   timer stops after 1s, no break phase
display.clock           ⚠ FIX    minute desync (timer from load time)
display.date            ⚠ FIX    arrays recreated every render, overflow
display.battery         ✓ OK     no charging indicator, no low warning
display.home.launcher   ⚠ FIX    hardcoded app list, backspace = page up
```

## Priority Fixes (highest impact)

```
 P0 — BROKEN FUNCTIONALITY
 ┌─────────────────────────────────────────────────────────────────┐
 │ 1. calculator: swap hitZone args (touch completely broken)     │
 │ 2. pomodoro: add env.timer(1000) in render loop (timer dies)   │
 │ 3. typingrpg: add env.timer() (enemies frozen)                │
 │ 4. notes: add word wrap (text disappears off-screen)           │
 │ 5. wordchain: fix chain push logic (start word lost)           │
 │ 6. battleship: fit both grids in 800px height                  │
 └─────────────────────────────────────────────────────────────────┘

 P1 — CORRECTNESS
 ┌─────────────────────────────────────────────────────────────────┐
 │ 7. stopwatch: use Date.now() delta instead of elapsed++        │
 │ 8. clock: sync timer to top of minute (60s - now%60s)          │
 │ 9. chess: defer bestMove() via env.timer(50) for thinking msg  │
 │ 10. weather: add metric/imperial toggle                        │
 │ 11. roguelike: fix undefined HUD values                        │
 │ 12. todos: add delete mechanism                                │
 └─────────────────────────────────────────────────────────────────┘

 P2 — POLISH
 ┌─────────────────────────────────────────────────────────────────┐
 │ 13. Increase touch targets to 44px+ across all widgets         │
 │ 14. Add text truncation helpers to _stdlib.js                  │
 │ 15. Replace cursor blink with static underline (e-ink friendly)│
 │ 16. Add haptic feedback on tap actions (launcher, games)       │
 │ 17. Bound all scrollY values (clamp to 0..maxScroll)           │
 │ 18. Launcher: dynamic app list from filesystem                 │
 └─────────────────────────────────────────────────────────────────┘
```
