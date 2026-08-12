# Input-contract audits

AST queries backing step 4 of `docs/input-event-system.md` — the change from
`onInput` returning "repaint me" to returning "handled". Text search cannot do
this: the same `return false` is correct or wrong depending on whether it sits
inside `onInput`, and the risky sites are defined by their position in the
tree, not their spelling.

```sh
ast-grep scan -r tools/ast-grep/rules/return-false.yml vibe/android/eink/minimal_phone
```

| rule | what it finds | why it matters |
| --- | --- | --- |
| `oninput-returns.yml` | every `return` lexically inside `onInput` | the raw surface (195) |
| `return-false.yml` | `return false` inside `onInput` | today "nothing changed", under bubbling "not mine" — the sites that must be read individually (26 in 17 files) |
| `return-changed.yml` | `return <expr>.changed` | returns whether a value moved, not whether the event was consumed (14) |
| `delegate.yml` | `onInput` returning a call | the surface is not lexical: handlers delegate, so these callees inherit the audit (63) |

## What the audit found

The surface is smaller than a per-file count suggests, because it funnels
through three stdlib choke points:

```
  63 delegating returns
     42  eachInputEvent(...)        <- folds callback returns
      6  self._handleInput / _listInput / _searchInput / _weatherInput
      4  paperciv: mapInput / techInput / cityInput / helpInput
      2  handleBack

  14 `return X.changed`
     all from scrollListInput / pageListInput
```

`scrollListInput` already returns `{scrollY, changed}` and `pageListInput` the
same shape, so both can gain a `handled` field without touching a caller.
`handled` is "a scroll gesture was recognised" (a live swipe, or an
arrow/page key) — which is true even when the position did not move, and that
gap is the bug: at the end of a list a swipe returns `changed: false`, and
under bubbling that reads as "not mine" and the parent handles it again.

So step 4 is roughly:

```
  3 stdlib functions   add `handled` alongside `changed`
 14 call sites         .changed -> .handled
 26 return false       read individually; most are guard clauses that
                       genuinely mean "not mine" and are already correct
  1 eachInputEvent     decide how it folds handled vs repaint
```

not the 45-file semantic rewrite the file count implies.
