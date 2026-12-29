# FORTHSTATION 16

`app.forthstation@full` (Games) is a BerrrForth fantasy console after
forthstation-forth-powered-fantasy.berrry.app: a 16-bit Forth VM driving a
256x224 screen with 2 tile layers, 128 sprites, a 12-button pad and 8 sound
channels. Carts are Forth source: they define `init` (run once) and
`update` (run every vblank, 60/s).

| File | What |
| --- | --- |
| `os/lib/_forth.js` | the machine: VM, video, input, carts on disk, `SPEC`, PNG shots |
| `os/lib/_forth_carts.js` | built-in carts (hello, snake, tiles, tones) |
| `os/apps/games/arcade/forthstation@full/` | screen, pad, REPL, code, cart shelf, AI split |
| `os/providers/forth/` | `vibe-data forth ...` |

There is one machine per process. The app and the provider share it, so a
line an agent evals shows up in the app's REPL and on its screen. The app
steps frames only while it is on screen; without it, `step` advances the
cart. A JS hot reload makes a new machine, booted from the last flashed cart
(`data/forth/current.json`), so REPL-only definitions are lost.

## Driving it from an agent

```sh
node scripts/vibe-data forth spec                      # the vocabulary
node scripts/vibe-data forth status                    # cart, frame, stack, error, pad, live
node scripts/vibe-data forth eval --code ': sq dup * ; 7 sq .'
node scripts/vibe-data forth flash --cart snake
node scripts/vibe-data forth flash --code-file game.4th --name game --save 1
node scripts/vibe-data forth step --n 60 --keys right,a
node scripts/vibe-data forth pad --key start            # --action down|up|release
node scripts/vibe-data forth shot --scale 2             # path relative to the data dir
node scripts/vibe-data forth source | log | carts | words | save --name x | pause | resume | reset
```

The VM stops runaway code. `update` gets 100k ops per frame (`turbo` gives
4x for one frame); past that the cart halts with an error on screen. A REPL
line or a flash gets 5M ops.

`--<key>-file PATH` (any provider) makes vibe-data read a local file and send its
text as `<key>`; the shell inside the iOS app has no `$(cat ...)`.

Inside the iOS app there are no loopback sockets, so `vibe-data` uses the
trigger files in `Documents/data` (it detects this from `XPC_SERVICE_NAME`).
Each call takes about 4 s.

## The AI split

The AI tab button splits the screen: the game on the left (top on a portrait
screen), and the terminal (`app.terminal@full`, embedded) on the other side.
Every cart has its own session (`state.agents[cart]`). The first Start for
a cart hands off a new session for the default agent
(`AGENTS.defaultProvider`) with a prompt that names the cart and explains
`vibe-data forth`. After that the AI button brings that session back (it
switches to the session's live tab, or resumes it), and New replaces it.
A cart without a session of its own picks up the newest resumable one (the
agent that made a cart usually ran in another cart's session); New gives it
a dedicated one. Codex mints its own thread id: ForthStation takes it from the
rollout Codex writes at start ($CODEX_HOME/sessions/Y/M/D/rollout-<local
time>-<id>.jsonl, the closest one after the hand-off).

The sessions are in env.state, so they outlive the app: after a restart, the
split (if it was open) resumes the cart's session on its first frame, once
per process.
Loading another cart while the split is open switches the pane to that
cart's session. A cart without one shows "No AI session for <cart>" and a
Start button: the app never starts an agent by itself, so an agent flashing
carts from the shell does not spawn more agents.

Typing: the embedded terminal registers a zone over its output
(`term_body`, under its link and inline-widget zones), so a tap there gives
it the keyboard focus. On a touch-only host the tap also opens the soft
keyboard. A focused pane gets a black frame. Hardware keys go to whichever
side was tapped last: the pane, or the game (its pad, keys and REPL field).

## The faceplate

There is no app header: the brand strip is the title bar, with Back as a
cassette key (`back_btn`) and the RUN/HALT lamps, right under the status bar.

The UI is drawn as hardware, in the radio's idiom (`app.music` Dial,
`dial.js`): a thick rounded black plate with screws, a mono brand strip with
RUN/HALT lamps, the screen in a black bezel that has the cart and score printed
on it, a raised d-pad and round A/B/X/Y caps in recessed wells, L/R shoulder
keys, rubber SELECT/START pills, a speaker grille, cassette keys for the tabs,
and cartridges (notched shell, grip ridges, a label sticker with the cart's
first comment line) on the Carts shelf. The AI pane is a second plate with a
LINK lamp and the terminal behind black glass. Black on white only.

## Hardware notes (our choices where the web page is silent)

- Layers back to front: the bitmap (`cls pset rect text num`), BG0, BG1,
  sprites. Pixel value 0 in tiles and sprites is transparent.
- Palette: 0-15 are PICO-8, 16-231 a 6x6x6 cube, 232-255 grays. Sprite and
  tile flags pick a bank of 16 (`bank<<4` for sprites, `bank<<8` in map
  entries).
- `spr16` draws tiles t..t+3 as a 2x2 block. `sin`/`cos` take 1/256 turns and
  return -127..127.
- Sound: `tone` plays a short note and `sfx` plays one of 8 presets, synthesized
  to PCM through `lib/_tone.js`. Nothing is sustained.
- Hardware keys only send presses, so a pressed key reads as held for 8 frames.
  The on-screen pad reads every finger each frame (`env.touches`).
