# Instance keys: identity vs. props

Status: **proposal** (September 2026). Nothing here is implemented yet.
Background model: `docs/apps-and-documents.md` ("Params are identity").

## Problem

Today the instance key is `(spec, hash(all param values))`. Any value that
changes per frame or per keystroke mints a new instance: a JS reload, a cold
`init`, and a new `state/{spec}/{hash}.json` that is never cleaned up.
On Android's old JSC runtime instances were only reclaimed when all 32 slots
filled (`MAX_WIDGETS`, LRU in `jsc_bridge.c`), and that LRU could evict the
terminal or a service; the shared QuickJS engine every host now runs has no
table limit, so they are not reclaimed at all.

The incident that surfaced this: the home launcher passed the agent query to
the embedded `app.claude@full()` as `params.q`. Every key created an instance
(~130ms: reload + a 91-file title rescan) and a state file. There were 668 of
them before the fix (`e1f10cdd`, query now goes through `cacheShared`).

State dirs still holding value-keyed instances at the time of writing:

```
view.mermaid@full()        152
app.schedule@full()        114
app.pager@full()            79
view.markdown@full()        41
view.browser_wireframe      35
app.ask@full()              35
```

## Why not key by param names only

Tempting: `(spec, sorted param names)`. It breaks two things.

**1. Widgets that load their document in `init`.** `init` would run once, so
the second document opens as the first, and edits land in the first
document's state file. Widgets that read `env.params` in `init`:

```
apps/media/reader (a book)    widgets/view/notes_editor
widgets/view/sms_convo        widgets/view/contact
widgets/view/file             widgets/view/gallery_image
apps/internet/schedule        apps/tools/files
controls/interactive/timer_pomodoro
```

**2. Siblings with the same param names collide** into one instance and one
state:

- `app.pager`: every mermaid page renders `view.mermaid@full()` with
  `{page}`, so scroll and state would bleed between pages.
- `app.ask`: two questions on screen share `draft` and `sel`.
- Terminal inline widgets: two boxes of the same app share one instance.
- `app.modal_host` stacks.

What would already work: the bridge refreshes `env.params` on every render
(`override_params`), so props-only widgets (mermaid, markdown, table) would
still show the right content.

## Proposal: explicit key, params are props

Identity is `(spec, key)`, like a React `key`. Everything else in `params`
is a prop: updated in place each render, never a new instance.

```js
// caller-supplied key
env.render('view.notes_editor@full()', { key: 'note:' + id, params: { noteId: id, mode: m } });

// or widget-declared: key = hash of just these params
module.exports = { keyParams: ['noteId'], ... };
```

- Neither `key` nor `keyParams` = singleton.
- A widget whose props changed gets `onParams(prev, env)` (optional) to
  reload what `init` loaded. Widgets without it keep today's contract only if
  they declare `keyParams`.
- `env.close(spec, {key})` / `env.close(spec, params)` resolve the same way.
- State path stays `state/{spec}/{keyHash}.json`.

## Migration

1. **Warn.** Undeclared widgets keep the full value hash (no behaviour
   change). The bridge logs `value-keyed instances: <spec> N/min` past a
   threshold, so leaks like the agent query show up in logcat.
2. **Declare.** Add `keyParams` to the document widgets listed above. On
   first load the state loader falls back to the old full-value hash file,
   then renames it, so no saved state is lost.
3. **Pass keys from hosts.** `app.pager` (page index), terminal inline
   widgets (box row + tab), `app.modal_host` (stack depth).
4. **Flip the default** to name-only / singleton; the warning becomes an
   error for widgets that still rely on value keys.

## Related cleanup

Independent of keying, worth doing:

- Destroy param instances not rendered for ~5 minutes (save state first),
  instead of waiting for the 32-slot LRU.
- On boot, prune `state/{spec}/` files older than ~30 days.

## Where it lands

One engine: the QuickJS engine (`engine/`) runs on Kindle, iOS and Android
(Android's JavaScriptCore runtime was deleted in October 2026). The key rule,
`keyParams`, and `onParams` land once in `engine/` and the kernel
(`lib/_runtime.js`); anything a host cannot support is gated behind a
capability (`docs/porting.md`).
