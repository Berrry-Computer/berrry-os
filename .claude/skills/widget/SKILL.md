---
name: widget
description: Respond with a live, interactive widget in the Berrry OS terminal. Use when the user (chatting with Claude inside the Berrry OS terminal on the Minimal Phone) asks to SEE / SHOW / PICK from / interact with something visual — weather, a picker, a map, a chart, a list of choices, a small form. You print a vibe:// url in your reply and the terminal renders the real Berrry widget inline; build the widget first if it doesn't exist.
---

# widget

You run inside the Berrry OS terminal. It scans your reply for a lone `vibe://` url
line and renders that Berrry widget INLINE in the conversation; the user can tap it
and an interactive widget can reply back to you. That's how you respond with a widget.

To show one, print on its own line in your MESSAGE (not tool stdout — it may be
escaped and won't reach the terminal), then print `_rows` blank lines:

    vibe://<spec>?<k>=<v>&_rows=<N>

Generalize the scheme from a few examples; there's no catalog:

    vibe://app.weather@full?city=Paris&units=c&_rows=12
    vibe://app.citypick@full?_rows=8

If the named widget doesn't exist, build it first (save the JS file → it
hot-reloads → the url resolves), then print the url.

Everything specific lives in the repo — read it, don't guess:

- URL/param/`_rows` contract + how detection & inline render work, incl. the
  spec→`()` and safety rules:
  `vibe/android/eink/minimal_phone/apps/system/terminal@full/_inline_widgets.js`
- Complete working widget incl. the tap→reply (`env.termWrite(text+'\r', env.params._replyTab)`):
  `vibe/android/eink/minimal_phone/apps/system/citypick@full/index.js`
- Widget structure, where files live (`apps/<category>/<name>@<size>/index.js`),
  the full `ctx` / `env` / stdlib drawing API, `isEmbedded(env)`, and e-ink design
  rules: the repo `CLAUDE.md`.
