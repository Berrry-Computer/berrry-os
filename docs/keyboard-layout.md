# Minimal Phone Keyboard Layout (aw9523b-key)

Physical QWERTY keyboard with Alt-layer secondary characters printed on keys.

## Layout (Primary / Alt)

### Row 1
| Q | W | E | R | T | Y | U | I | O | P |
|---|---|---|---|---|---|---|---|---|---|
| q/& | w/1 | e/2 | r/3 | t/_ | y/- | u/+ | i/! | o/# | p/$ |

### Row 2
| A | S | D | F | G | H | J | K | L | ⌫ |
|---|---|---|---|---|---|---|---|---|---|
| a/@ | s/4 | d/5 | f/6 | g/= | h/: | j/; | k/' | l/" | backspace |

### Row 3
| ALT | Z | X | C | V | B | N | M | . | ↵ |
|---|---|---|---|---|---|---|---|---|---|
| modifier | z/7 | x/8 | c/9 | v/* | b/% | n/? | m/, | . | enter |

### Row 4
| ⇧ | 0/😀 | SPACE | SYM |
|---|---|---|---|
| shift | 0/emoji | space | symbol panel |

## Alt-Layer Summary (letter → character)

```
Q→& W→1 E→2 R→3 T→_ Y→- U→+ I→! O→# P→$
A→@ S→4 D→5 F→6 G→= H→: J→; K→' L→"
Z→7 X→8 C→9 V→* B→% N→? M→,
```

## Digits Quick Reference
| Digit | Key (Alt+) |
|-------|-----------|
| 0 | dedicated key (row 4) |
| 1 | W |
| 2 | E |
| 3 | R |
| 4 | S |
| 5 | D |
| 6 | F |
| 7 | Z |
| 8 | X |
| 9 | C |

## System Files
- Key layout: `/system/usr/keylayout/aw9523b-key.kl`
- Character map: `/system/usr/keychars/aw9523b-key.kcm`
- Input device config: `/system/usr/idc/aw9523b-key.idc`
- Device: `aw9523b-key` (bus i2c-6, addr 0x5b)

## Notes
- `.` has a dedicated key (row 3, right side)
- `0` has a dedicated key (row 4, second from left)
- ALT is on row 3, left side (scancodes 57/58 → ALT_LEFT/ALT_RIGHT)
- Printed `SYM` key is not currently reaching the app as Android `KEY_SYM` in observed device logs
- `aw9523b-key.kl` contains `key 63 SYM`, but `getevent -lp` for `aw9523b-key` does not report a SYM-capable key
- Recent app input traces for attempted `Sym+C` / `Sym+V` showed plain `c` / `v` with `sym=0`, so app-level shortcuts must not assume the printed `SYM` key works as a modifier yet
- No dedicated `/` key — use Alt+H (`:`) as closest available
- MIC key (scancode 667) produces `.` with shift or alt
- C input layer resolves Alt+key characters via `alt_char_for_keycode()` in `app/jni/input.c`
