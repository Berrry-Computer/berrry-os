# Agent Instructions

Read `CLAUDE.md` first. It is the main project instruction file and the source of truth for repository conventions, workflows, and current design notes.

## Building Berrry OS apps

When the user asks to build an app in this repository, they mean a **Berrry OS QuickJS canvas widget** — **never** a standalone web app, Node/Python server, or SQLite database app. Personal apps go under `os/apps/user/<name>@full/index.js`; apps that ship with Berrry OS go in their category under `os/apps/`. Read `.agents/skills/berrry-app/SKILL.md` before writing a new app.

## Local recommendations and live music

User preference: present local recommendations in the existing full-screen widget, with a short prose answer and a terminal modal launcher. For live music, use the existing venue-fetch / build-schedule-day workflow in `data/source-registry/README.md`: fill venue data, inspect REGRESSED results, check aggregator leads, then build with `--write`. Fix missing or incorrect venue registry entries/handlers and rebuild; do not hand-patch schedule summaries. Use `app.schedule@full` with `combo=` (not `slug=`). Follow `docs/data-organization.md` for location, local date, captures, provenance, and verification. This preference applies to brief queries such as "live music today" too.

## Running inside Berrry on an iPad or iPhone

If `pwd` is under `/private/var/mobile/Containers/` you are an agent running inside the Berrry iOS app, in its checkout `Documents/berry-os`. iOS has no child processes: every command runs in-process, and most of CLAUDE.md's device workflow (adb, make, the testbed, `vibe-data`) does not apply.

- The app loads widgets from this checkout and reloads them the moment a file under `os/` changes, so the user sees your edit right away. Ask them to look; you cannot screenshot the screen.
- Available: `ls cat head tail wc cut grep egrep sed awk sort uniq tr diff find xargs tee cp mv rm mkdir touch stat du date env printf`, `rg`, `git` (libgit2's `lg2`: status, diff, log, add, commit, pull; no `diff --check`, no hooks), `js`, plus `curl`, `jaq` (a jq), `sd` and `hexyl` after `pkg install <name>`.
- Missing: `node`, `python`, `bash` features (sh here is a small parser: `;`, newlines, `&&`, `||`, `|` and simple redirections; no `$(...)`, globs, `~` at the start of a word or subshells, so pass paths literally).
- Syntax-check a widget with `js --check path/to/index.js` (QuickJS, the engine the app runs; nothing is executed). `js -e 'print(1+1)'` and `js file.js` run JavaScript.
- The checkout's deploy key is read-only: commit locally if useful, but `git push` fails. Say what changed so the user can bring it to a computer.
