# Office

Documents, sheets and decks for Berrry OS, built **agent first**: no AI runs
inside the apps. An agent (Claude Code, Codex, anything that edits files)
does the work through plain files and the `vibe-data office` bridge; the apps
are editors that show what changed. The design deck:
`app.pager@full(path=ui/office/pages.json)` (`vibe/data/ui/office/`).

Status: **sheets** (`app.sheet@full`), **docs** (`app.doc@full`, Markdown) and
**decks** (`app.deck@full`) ship. `.xlsx`, `.docx` and `.pptx` are edited in
place; the old binary `.xls`, `.doc` and `.ppt` open read-only with Save as.

## Files

Everything lives in `vibe/data/office/`.

| Kind | New files | Opened files |
| --- | --- | --- |
| Sheet | `.csv` | `.xlsx`/`.xlsm` edited in place; old `.xls` read-only |
| Doc | `.md` | `.md`/`.txt` and `.docx` edited in place; old `.doc` read-only, Save as `.md` |
| Deck | `<name>/pages.json` (what `app.pager` presents) | that and `.pptx` edited in place; old `.ppt` read-only, Save as deck |

A deck page is `{type:'slide', title, heading, body, bullets, footer, notes}`
(or any `app.pager` page: a widget `spec`, a `mermaid` diagram). In the app a
slide edits as text: `# heading`, body lines, `- bullet` (indent = level),
`> footer`, `Notes: ...`. Present opens `app.pager` on the selected slide.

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
- **Formulas:** ~100 functions (`lib/_formula.js`, `FN`): the ~45 most real
  sheets use, plus the next tier (IFS, SWITCH, SUMPRODUCT, MEDIAN, RANK,
  TEXTJOIN, SUBSTITUTE, WEEKDAY, EOMONTH, NETWORKDAYS, DATEDIF, PMT, NPV, IRR...).
  No array literals or spilling.
  A formula calling anything else keeps the value Excel saved and is marked
  stale once an input changes; touching formulas sets `fullCalcOnLoad` and
  drops `calcChain.xml`, so Excel recalculates on open.
- **Rows and columns.** Tap a row number or column letter for + Above /
  + Below / Delete (+ Left / + Right for columns), or `office rows|cols`.
  Formulas on every sheet follow, Excel style: ranges grow and shrink, a
  deleted single reference becomes `#REF!`. In an `.xlsx` the save also
  moves merged ranges, conditional formats (ranges and rule formulas),
  validations, hyperlinks, the autofilter, column widths and named ranges;
  a sheet with an Excel table, or a book with pivot tables, is refused.
  Merged ranges draw as one cell.
- **Charts.** Bar, line and pie charts in an `.xlsx` (and area/scatter as
  their nearest) are read from the chart parts and drawn for e-ink from the
  live cells (`lib/_chart.js`): Sheets' header **Charts** key pages through
  them, series told apart by black / gray / hatch fills and solid / dashed
  lines. The chart parts are kept untouched; `office read` lists each
  chart's type, title and series ranges.
- **Outside edits are shown, not hidden.** The open app polls the file's
  mtime; on a change it reloads and marks what changed since you last
  looked (sheets: gray cells; docs: new blocks on a gray band with a margin
  bar, removed ones struck through), with Undo (put back the version you
  last saw) / Seen.
- **Readers say what they leave out.** `.docx`: headings, lists, bold,
  tables, links; tracked changes read as accepted. `.doc`: text, tables,
  fields (results), built-in headings, bold, bullet and numbered lists
  (levels and numbering from the list tables).
  `.pptx`/`.ppt`: titles, body, bullets with levels, tables, notes (pptx); no
  layout or pictures. Each lists what it did not carry, on screen and in `convert`.
- **`.docx` in place.** A block edit rewrites only that `<w:p>` (its
  `pPr` style/numbering kept, runs rebuilt with the first run's formatting);
  every other part of the package keeps its bytes. A table block edits as a
  Markdown table: changed cells are rewritten (cell and paragraph format
  kept), rows are added (copies of the last) or removed at the end; columns
  cannot be added. Agent edits through `office edit` are real Word tracked changes
  (`w:del`/`w:ins`, author = `--by`): Docs shows them as gray blocks with
  deletions struck, and Accept / Reject (or `office review`) applies them to
  the file. Your own edits in the app are plain edits.
- **`.pptx` in place.** A slide edit replaces the paragraphs of the shape the
  field came from (title, body placeholder, subtitle/text box, notes page),
  keeping the first paragraph's formatting. Reorder and delete edit the
  presentation's slide list (a deleted slide's part and notes go too); a new
  slide clones the one before it. Edits with nowhere to go (a heading on a
  slide with no title box, text that came from several boxes) are listed, not
  lost silently. A table on a slide reads as `a | b | c` bullet rows and
  writes back the same way (cells by position, rows added/removed at the end).
- **Pictures.** A picture-only paragraph in a `.docx` reads as an image block
  (`![WxH](docx:word/media/x.png)`), a slide's first picture as the page's
  `image`; both are extracted once to `office/.cache/` and drawn (dithered
  on e-ink). A `.md` doc can use `![alt](path)` relative to its folder, and
  a deck page `image` relative to the deck's folder (`app.pager` draws it
  too). PNG/JPEG/GIF/BMP only; EMF/WMF/SVG show a labelled frame. Pictures
  are not editable.
- **Exports, only on request.** `.md` -> `.docx` is written from scratch
  (Heading styles, real list numbering, tables). A deck -> `.pptx` starts
  from a real PowerPoint file (`lib/_pptxtemplate.js`): each slide clones its
  title slide or its title-and-content slide and gets the page's text and
  picture (under the title, or in the right half beside bullets); notes,
  footers and widget pages are listed as not carried. `.md` image lines
  become inline Word pictures (at most 6 inches wide).
- **Comments (.docx).** Word comments read from `comments.xml` onto the
  block they anchor (a count badge in the margin); the header **Comments**
  key lists them (author, date, the passage, text) and a tap jumps to the
  block. `office comment --block N --text ... --by claude` adds a real Word
  comment (creating `comments.xml` if needed). Block edits keep a
  paragraph's comment anchors.
- **Docs are edited by block.** A tap opens one block's Markdown source (a
  paragraph, list item, heading, table); Save replaces exactly those lines,
  so the rest of the file, an agent's formatting included, is untouched.

## Sheet apps

Little apps backed by a spreadsheet (`app.sheetapp@full`, `lib/_sheetapp.js`;
design deck `app.pager@full(path=ui/sheetapps/pages.json)`). The header row
names the fields, each row is a record; types come from the cells (number,
date, TRUE/FALSE, a few repeating values = a choice, a formula column =
computed). An optional `office/<name>/app.json` shapes it:

```json
{ "title": "Home stock", "sheet": "Home stock.xlsx#Items", "key": "Name",
  "list": { "title": "{Name}", "sub": "{Where}", "right": "{Qty} {Unit}",
            "group": "Category", "sort": "Qty", "flag": "Qty<Min" },
  "actions": [ { "label": "Bought", "set": { "Qty": "=Qty+5", "Last bought": "=TODAY()" } } ],
  "form": ["Name", "Category", "Qty"], "board": "Category" }
```

Views: List (cards, grouped/sorted, All/Flagged), Detail (fields + actions),
Form (add/edit a row; a new row copies the row above's formulas and
formats), Board (columns of the choice field, arrows move a card).
Expressions are formulas with column names as variables (`{Last bought}`
for names with spaces). Every write is `lib/_sheet.js`, so the file stays a
normal `.xlsx`/`.csv`. Sheets' **App** key opens any sheet this way; home has
a Sheet apps tile listing `office/*/app.json`.

## Sheets as widget data

Any widget can keep its data in a spreadsheet instead of `env.state`
(`lib/_sheetdb.js`): rows are plain objects keyed by the header row, writes
go through `lib/_sheet.js`, so the file stays a normal `.csv`/`.xlsx` that
Sheets, Excel and agents edit.

```js
var db = require('_sheetdb').open(env, 'office/Habits.csv', { columns: ['Date', 'Habit', 'Done'] });
db.rows({ Habit: 'Run' });            // [{ $row, Date: '2026-11-30', Habit: 'Run', Done: true }]
db.add({ Date: '2026-11-30', Habit: 'Read', Done: true });
db.update({ Name: 'Rice' }, { Qty: '=Qty-2' });   // a value or a formula with column names
db.remove({ Done: false }); db.sum('Amount'); db.group('Category');
db.fresh();                           // in render: reload if the file changed outside
```

Every widget in the process shares one copy per file, so two widgets on one
sheet see each other's writes at once; `fresh()` (a stat) picks up agents'
and Excel's edits. A widget takes the sheet as a param (`sheet=`) so it can
point at another file; a Sheet apps `app.json` with `"widget":
"app.habitgrid@full()"` opens that widget on its sheet instead of the
generic views. `app.habitgrid@full` (a week grid over `office/Habits.csv`)
is the example.

## Change events

`lib/_filechange.js`: every writer announces `__bus 'file_changed' {path, by,
ts}` after writing (`_sheet.save` -- so Sheets, sheet apps and `_sheetdb` --,
`_deck.save`, `app.doc`, and every writing `office` bridge method); every
cache (`_sheetdb` copies, the Sheets/Docs/Decks/Sheet apps caches) keeps
the event count it has seen and reloads on a new one, as on a new mtime.
`_sheetdb` writes re-read first, so they never save over an unseen edit. A
bridge write already wakes the screen (the host requests a render with the
query), so it shows at once, even inside the same mtime second. Direct file
edits (an agent's own file tools, a sync) have no event yet: the apps keep
the 2 s mtime check until the fs layer watches `vibe/data`. Sequence
diagrams: `app.pager@full(path=ui/sheetdb/pages.json)`.

## Ask

Every app has an **Ask** key (Docs: in the block editor; Decks: toolbar;
Sheets: header, for the selected cell). It hands what you are looking at to
an agent (`lib/_askagent.js`): if a Claude/Codex tab is running, the
reference (`"vibe/data/office/Q4 plan.md" lines 3-5`, `... slide 2`,
`... cell C5`) is typed into its prompt without Enter and the terminal comes
to that tab, so you finish the question; otherwise a new session starts with
the reference and waits for your question.

## Agent interface

Edit the files directly, or:

```bash
node scripts/vibe-data office list
node scripts/vibe-data office state                    # open file, selected cell, is it being edited
node scripts/vibe-data office read --path office/trip.xlsx [--sheet Notes] [--range A1:D10]
node scripts/vibe-data office set --path office/trip.xlsx --cell C5 --value '=SUM(C2:C4)' --by claude
node scripts/vibe-data office recalc --path office/trip.xlsx   # shown values as rows
node scripts/vibe-data office rows --path office/trip.xlsx --insert 4 --count 2   # or --delete 4; cols takes C
node scripts/vibe-data office convert --path office/old.xls     # -> office/old.xlsx
node scripts/vibe-data office open --path office/trip.xlsx --cell D6 --by claude
node scripts/vibe-data office read --path office/plan.md        # blocks with line ranges
node scripts/vibe-data office open --path office/plan.md --line 12 --by claude
node scripts/vibe-data office open --path "office/Board update/pages.json" --slide 3
node scripts/vibe-data office read --path office/memo.docx       # Markdown (also .doc)
node scripts/vibe-data office read --path office/talk.pptx       # deck pages (also .ppt, pages.json)
node scripts/vibe-data office edit --path office/memo.docx --block 2 --text 'New words' --by claude   # tracked change
node scripts/vibe-data office edit --path office/memo.docx --after -1 --text 'Last paragraph' --by claude
node scripts/vibe-data office review --path office/memo.docx --accept    # or --reject
node scripts/vibe-data office app --sheet "office/Home stock/Home stock.xlsx"        # writes office/<name>/app.json
node scripts/vibe-data office row --path "office/Home stock/app.json" --key "Olive oil" --set '{"Qty":"=Qty+1"}'
node scripts/vibe-data office row --path "office/Home stock/app.json" --add --values '{"Name":"Tea","Qty":3}'
node scripts/vibe-data office comment --path office/memo.docx --block 2 --text 'Is this date fixed?' --by claude
node scripts/vibe-data office slide --path office/talk.pptx --slide 2 --text '# Plan\n- Ship\n- Review'
node scripts/vibe-data office slide --path office/talk.pptx --add --text '# Thanks'
node scripts/vibe-data office convert --path office/memo.doc     # -> office/memo.md
node scripts/vibe-data office convert --path office/plan.md --to docx   # new .docx, when someone asks for one
node scripts/vibe-data office convert --path office/talk.ppt     # -> office/talk/pages.json
node scripts/vibe-data office convert --path "office/Talk/pages.json" --to pptx   # new .pptx, when someone asks for one
```

Docs are plain Markdown: edit the file with your own tools, then `office open`
to show it. `state` tells which lines are on screen and which block is being
edited.

`set` is the safe way to edit an `.xlsx` without an XML toolchain: it goes
through the same splice-save as the app. `--by` names the agent in the app's
"changed" strip. To show the result, end the reply with a `berrry modal` box
for `app.sheet@full`, `app.doc@full` or `app.deck@full` with `? path=office/<file>`.

## Code

| File | What |
| --- | --- |
| `lib/_sheet.js` | the model every format loads into; open/save/saveAs, typed input, recalc |
| `lib/_formula.js` | parser, evaluator, v1 functions, A1 + date helpers |
| `lib/_numfmt.js` | Excel number formats (display and `TEXT()`) |
| `lib/_filechange.js` | change events: `changed(path, by)`, `watch`, `stale` counts |
| `lib/_sheetdb.js` | a sheet as a widget's data store: rows as objects, add/update/remove, shared per file |
| `lib/_sheetapp.js` | sheet apps: fields/types, records, `{Field}` templates, column-name formulas, row writes |
| `lib/_chart.js` | chart data from the sheet model, e-ink bar/line/pie drawing |
| `lib/_xlsx.js` | `.xlsx` read, splice-save, create |
| `lib/_xls.js` + `lib/_cfb.js` | BIFF8 `.xls` reader on an OLE2 container reader |
| `lib/_xml.js`, `lib/_csv.js` | offset-keeping XML tokenizer; RFC 4180 CSV |
| `lib/_fflate.js` | vendored fflate (ZIP), see NOTICE.md |
| `lib/_md.js` | Markdown blocks with line ranges, inline runs, block diff |
| `lib/_docx.js` | `.docx` <-> Markdown blocks: read, edit/insert in place, tracked changes, accept/reject |
| `lib/_doc.js` | old `.doc` reader -> Markdown (`_cfb.js`, piece table + PAPX) |
| `lib/_pptx.js` | `.pptx` <-> deck pages: read, write in place (text, order, delete, clone) |
| `lib/_pptxtemplate.js` | the .pptx export's starting package (POI sample, Apache-2.0) |
| `lib/_ppt.js` | old `.ppt` reader -> deck pages (record walk) |
| `lib/_officeimg.js` | pictures: resolve `docx:`/`pptx:` parts and relative paths to a drawable file, draw or label |
| `lib/_deck.js` | deck model: open any of the three, save, slide <-> text, slide diff |
| `apps/productivity/{sheet,doc,deck,sheetapp}@full/` | the apps |
| `data/providers/office/` | the bridge provider |

No large dependencies: no LibreOffice, no SheetJS. Everything is pure JS on
the shared engine, so it runs on the Kindle and iOS hosts too.
