# Inline Widgets in the Terminal

Render real Vibe widgets **inline over the terminal's own screen rows** so a
program running in the PTY — a shell script, or an agent like Claude Code /
Codex — can pop up an interactive widget and read the user's answer back.

This is **plain screen text, not an escape sequence**: the terminal
(`apps/system/terminal@full`) scans its live screen buffer (`env.termGetLines()`)
every frame and renders any widget markers it finds. Parse + render live in
`apps/system/terminal@full/_inline_widgets.js`; `dev/inlinetest@full`
(`app.inlinetest@full`) drives that exact code against a synthetic screen for
offscreen review.

## The three forms

Canonical examples (from `dev/inlinetest@full`, the source of truth):

**1. Box DSL (inline, self-reserving).** The drawn lines *are* the reserved
rows, so height can't desync from the input. Tag the spec with `@`, one param
per line with `?`. Keep every line short (~25 cols) so nothing wraps.

```
+- berrry ------------+
| @ app.ask@full      |
| ? q=Pick%20a%20city |
| ? a=Paris           |
| ? b=Tokyo           |
| ? c=NYC             |
+---------------------+
```

**2. Modal box.** Add the `modal` verb to the top marker. Draws as a small
tappable `>> open <name>` chip; tapping pushes the widget **fullscreen** onto
the real nav stack via `app.modal_host@full()` (the terminal is suspended
underneath, so gestures can't double-land). Use for widgets too big to sit
inline.

```
+- berrry modal ------+
| @ app.buttonsheet@full |
+---------------------+
```

Use this form for local recommendation results (`app.food@full`,
`app.schedule@full`, `app.map@full`) after refreshing their `vibe/data/summary`
files. The single-line `_rows=full` URL works mechanically, but agents should
prefer the modal box because it is visible as a fallback, carries params
readably, and avoids losing long query strings to terminal wrapping.

**3. Single-line URL.** No pipes. For the inline form, print blank rows below
it — the widget fills exactly that run of contiguous blank rows and stops at the
first non-blank line. Add `_rows=full` to route to the fullscreen modal chip
instead (no reservation needed). `vibe://` is an accepted alias.

```
vibe://app.citypick@full
<blank>
<blank>
<blank>
```

## Param + width rules

- **URL-encode values.** Spaces → `%20` (`q=Pick%20a%20city`). A raw-space value
  makes the row too wide/ragged; it wraps and the scanner misses it.
- **≤79 cols per line.** The terminal is 80 wide; a longer `berrry://…` line
  wraps and the scanner parses only the truncated first row (losing trailing
  params like `_rows`, later choices). Split a long box value across several
  short `| … |` continuation rows (a non-tag `| … |` row appends to the previous
  value, space-joined).
- **Underscore keys are presentation-only** (`_rows`, `_focused`); everything
  else becomes the child's `params`. `_rows=full` is a *mode flag*, not a height.
- Spec charset `[a-z0-9.@+_-]`, no `/` or `..`.

## Reply stream (widget -> program)

The child receives `env.params._embedId` and calls
`emitEmbedResult(env, {type:'submit', value: answer})`. The terminal embedder
then calls `takeEmbedResult(env, embedId)` after rendering the child and hands
the result to `writeEmbedReply(env, result, tab)` (`lib/_stdlib.js`), the one
path every terminal embedder (inline widgets, `modal_host`) uses: it strips
control characters (anything below 0x20 including `\r`/`\n`, DEL, C1) from the
answer and writes it with a single trailing `\r`, so a reply is always exactly
one line of input. If Claude printed the
marker, the answer arrives as its next user turn; a shell script reads it with
`read -r REPLY` right after the `echo`.

Modal children publish header state via `cacheShared('_modalHdr', {title,
action})`, reply via `emitEmbedResult`, and let `app.modal_host@full()` adapt
the result to PTY input and close the modal. `app.pick@full` is the canonical
modal child.

## Rendering it — the part that trips agents up

The scanner needs the marker as **raw characters at the start of a screen row**
(leading whitespace is trimmed; a non-space prefix is not). How the text reaches
the screen matters:

The scanner only matches a marker at **true column 0**, unmangled. From a Claude
Code turn that is the hard part — verified by trial on-device:

| Path | Result |
| --- | --- |
| Prose, box rows with a **blank line between each row** | ✅ **renders** (verified). Each spaced line is its own paragraph → col 0, no reflow. The parser skips the blank rows as filler. |
| Prose, box rows on **consecutive** lines | ❌ markdown reflows/joins them → "broken ascii art" |
| Box inside a ```` ``` ```` **code fence** | ❌ the code-block gutter prefixes each row → `^\+`/`^\|` fails |
| Shell `echo`/`printf` (tool-result output) | ❌ Claude Code prefixes tool-result rows with a gutter (`⎿ `) → not col 0 |

**The rule: emit the box in prose with a blank line between every row.** Like
this (each line a standalone paragraph):

    +- berrry modal ------+

    | @ app.schedule@full |

    +---------------------+

Don't make the box the reply's first line: Claude Code prefixes that line with
a `⏺` bullet. `trim()` strips `•`/`●`/`⏺` now, but a parser that predates this
change still misses the top marker. Lead with a line of prose. The on-device
terminal is only about 42 columns wide, so keep box rows under 40.

Why it parses despite the gaps: `parseWidgetBox` treats an empty inner line as
filler and `continue`s, so blank rows between the real rows are skipped — top
marker, `@`-spec, any `?`-params, and the bottom rule just need to appear in
order. Keep the borders aligned (equal width) so it doesn't look broken.
Markdown does NOT make it a table (a GFM table needs a `|---|` delimiter row,
which a box lacks). The pipe-free single-line `berrry://spec?…&_rows=full`, on
its own paragraph line, is the other reliable form.

**CAUTION:** because the scanner reads the *live* screen, never emit a bare
`berrry://…` / `vibe://…` line or a `+- berrry -+` box in text you only mean to
*show* (docs, explanations) — it will render as a real widget. Wrap such
examples in a shell command or indent/prefix them so the trimmed row doesn't
start with the marker (this doc's fenced examples are safe: they're display-only
and the reader isn't on-device).

## Generic widgets to reach for

- `app.ask@full` — question + up to 6 choices (`a`..`f`), `multi=1`, `free=0`,
  `placeholder`. Tapping a choice replies immediately.
- `app.pick@full` — design-choice picker: swipeable option *widgets* (`o1`..`o8`
  specs, `l1`..`l8` labels), tap Pick to reply. Use as a `berrry modal` box.
- `app.citypick@full` — minimal single-line demo.

## Source files

- `apps/system/terminal@full/_inline_widgets.js` — parse (`scanWidgets`,
  `parseWidgetBox`, `parseWidgetUrl`) + render (`renderInlineWidgets`,
  `renderModalChips`).
- `apps/system/terminal@full/index.js` — integration (screen scan, modal handoff
  into `cacheShared('_modalData')` + `navigate('app.modal_host@full()')`).
- `apps/system/modal_host@full/index.js` — fullscreen modal chrome + child embed.
- `dev/inlinetest@full/index.js` — offscreen testbed exercising all three forms.
