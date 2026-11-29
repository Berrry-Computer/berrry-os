# Office

Documents, sheets and decks for Berrry OS, built **agent first**: no AI runs
inside the apps. An agent (Claude Code, Codex, anything that edits files)
does the work through plain files and the `vibe-data office` bridge; the apps
are editors that show what changed. The design deck:
`app.pager@full(path=ui/office/pages.json)` (`vibe/data/ui/office/`).

Status: **sheets** (`app.sheet@full`) and **docs** (`app.doc@full`, Markdown)
ship. `.docx` and decks are designed, not built.

## Files

Everything lives in `vibe/data/office/`.

| Kind | New files | Opened files |
| --- | --- | --- |
| Sheet | `.csv` | `.xlsx`/`.xlsm` edited in place; old `.xls` read-only |
| Doc | `.md` | `.md`/`.txt`; `.docx` (planned), `.doc` read-only (planned) |
| Deck | `<name>/pages.json` for `app.pager` (planned) | `.pptx` (planned) |

New files use the simple format. An Office format (`.xlsx`, `.docx`,
`.pptx`) is created only when someone asks for it by name.

CSV: a cell that starts with `=` is a formula. `$1,200`, `25%` and
`2026-11-28` are read as numbers with that format and written back the same
way.

## Rules

- **The file you got is the file you send back.** `.xlsx` saves are
  spliced: only the edited `<c>`/`<row>` ranges of the touched sheet parts
  change, every other ZIP entry keeps its bytes. Charts, macros, pivots and
  styles ride along untouched.
- **Old binary files are never written.** An `.xls` opens read-only; Save as
  (or `office convert`) writes an `.xlsx` beside it. What the copy cannot
  carry (charts, VBA, formulas we could not decode) is listed, never dropped
  silently.
- **Formulas:** the ~40 functions real sheets use (`lib/_formula.js`, `FN`).
  A formula calling anything else keeps the value Excel saved and is marked
  stale once an input changes; touching formulas sets `fullCalcOnLoad` and
  drops `calcChain.xml`, so Excel recalculates on open.
- **Outside edits are shown, not hidden.** The open app polls the file's
  mtime; on a change it reloads and marks what changed since you last
  looked (sheets: gray cells; docs: new blocks on a gray band with a margin
  bar, removed ones struck through), with Undo (put back the version you
  last saw) / Seen.
- **Docs are edited by block.** A tap opens one block's Markdown source (a
  paragraph, list item, heading, table); Save replaces exactly those lines,
  so the rest of the file, an agent's formatting included, is untouched.

## Agent interface

Edit the files directly, or:

```bash
node scripts/vibe-data office list
node scripts/vibe-data office state                    # open file, selected cell, is it being edited
node scripts/vibe-data office read --path office/trip.xlsx [--sheet Notes] [--range A1:D10]
node scripts/vibe-data office set --path office/trip.xlsx --cell C5 --value '=SUM(C2:C4)' --by claude
node scripts/vibe-data office recalc --path office/trip.xlsx   # shown values as rows
node scripts/vibe-data office convert --path office/old.xls     # -> office/old.xlsx
node scripts/vibe-data office open --path office/trip.xlsx --cell D6 --by claude
node scripts/vibe-data office read --path office/plan.md        # blocks with line ranges
node scripts/vibe-data office open --path office/plan.md --line 12 --by claude
```

Docs are plain Markdown: edit the file with your own tools, then `office open`
to show it. `state` tells which lines are on screen and which block is being
edited.

`set` is the safe way to edit an `.xlsx` without an XML toolchain: it goes
through the same splice-save as the app. `--by` names the agent in the app's
"changed" strip. To show the result, end the reply with a `berrry modal` box
for `app.sheet@full` (or `app.doc@full`) with `? path=office/<file>`.

## Code

| File | What |
| --- | --- |
| `lib/_sheet.js` | the model every format loads into; open/save/saveAs, typed input, recalc |
| `lib/_formula.js` | parser, evaluator, v1 functions, A1 + date helpers |
| `lib/_numfmt.js` | Excel number formats (display and `TEXT()`) |
| `lib/_xlsx.js` | `.xlsx` read, splice-save, create |
| `lib/_xls.js` + `lib/_cfb.js` | BIFF8 `.xls` reader on an OLE2 container reader |
| `lib/_xml.js`, `lib/_csv.js` | offset-keeping XML tokenizer; RFC 4180 CSV |
| `lib/_fflate.js` | vendored fflate (ZIP), see NOTICE.md |
| `lib/_md.js` | Markdown blocks with line ranges, inline runs, block diff |
| `apps/productivity/sheet@full/`, `apps/productivity/doc@full/` | the apps |
| `data/providers/office/` | the bridge provider |

No large dependencies: no LibreOffice, no SheetJS. Everything is pure JS on
the shared engine, so it runs on the Kindle and iOS hosts too.
